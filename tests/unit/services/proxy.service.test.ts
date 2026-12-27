import { describe, it, expect, afterEach, vi } from 'vitest'
import { ProxyResult, ProxyService, isStreamingResponse } from '../../../src/services/proxy.service.js'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

async function withDebugCapture<T>(callback: () => Promise<T>): Promise<T> {
  const previous = process.env.DEBUG_CAPTURE
  process.env.DEBUG_CAPTURE = 'true'
  try { return await callback() }
  finally { if (previous === undefined) delete process.env.DEBUG_CAPTURE; else process.env.DEBUG_CAPTURE = previous }
}

function enc(url: string, headers?: Record<string, string>, context?: Record<string, unknown>) {
  return encodeURIComponent(JSON.stringify({ url, headers, ...context }))
}

function makeWebStream() {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('x'))
      controller.close()
    }
  })
}

function mockFetchStream(
  body: ReadableStream<Uint8Array>,
  status = 200,
  headers: Record<string, string> = {},
  url = 'https://cdn.example.com/resource.bin'
) {
  return {
    status,
    ok: status < 400,
    body,
    url,
    bodyUsed: false,
    headers: {
      get: (k: string) => headers[k.toLowerCase()] ?? null
    }
  }
}

function bufResp(
  body: string,
  contentType: string,
  status = 200,
  extra: Record<string, string> = {}
) {
  const headersMap = new Map<string, string>()
  headersMap.set('content-type', contentType)

  for (const [k, v] of Object.entries(extra)) {
    headersMap.set(k.toLowerCase(), v)
  }

  return {
    status,
    ok: status < 400,
    url: 'https://cdn.example.com/resource.bin',
    headers: {
      get: (k: string) => headersMap.get(k.toLowerCase()) ?? null
    },
    arrayBuffer: async () => Uint8Array.from(Buffer.from(body)).buffer
  }
}

describe('ProxyService - decodeProxyData', () => {
  it('decodes valid encoded proxy data', () => {
    const data = enc('https://example.com/stream.m3u8')
    expect(data).toBeTruthy()
  })

  it('preserves percent-escaped signed query values in already-decoded JSON', () => {
    const url = 'https://cdn.example/seg?sig=a%2Fb%2Bc%3D&opaque=keep%252F'
    expect(ProxyService.decodeProxyData(JSON.stringify({ url })).url).toBe(url)
  })

  it('preserves percent-escaped signed query values in encoded JSON', () => {
    const url = 'https://cdn.example/seg?sig=a%2Fb%2Bc%3D&opaque=keep%252F'
    expect(ProxyService.decodeProxyData(enc(url)).url).toBe(url)
  })
})

describe('ProxyService - constructor patterns', () => {
  it('uses default stream patterns', () => {
    expect(() => new ProxyService()).not.toThrow()
  })

  it('accepts custom stream patterns', () => {
    expect(() => new ProxyService([/\.custom$/i])).not.toThrow()
  })
})

describe('isStreamingResponse', () => {
  it('detects streaming response', () => {
    const fake = {
      stream: {},
      contentType: 'video/mp4',
      statusCode: 200,
      headers: {}
    }
    expect(isStreamingResponse(fake as ProxyResult)).toBe(true)
  })

  it('detects buffered response', () => {
    const fake = {
      data: Buffer.from(''),
      contentType: 'application/json',
      statusCode: 200
    }
    expect(isStreamingResponse(fake as any)).toBe(false)
  })
})

describe('ProxyService streaming path', () => {
  it.each(['video.mp4', 'video.mkv', 'video.webm', 'video.avi', 'video.mov'])(
    'streams %s',
    async (file) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(mockFetchStream(makeWebStream()))
      )

      const result = await new ProxyService().proxyRequest(
        enc(`https://cdn.example.com/${file}`)
      )

      expect(isStreamingResponse(result)).toBe(true)
    }
  )

  it('forwards headers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        mockFetchStream(makeWebStream(), 206, {
          'content-length': '50000',
          etag: '"abc"'
        })
      )
    )

    const result = (await new ProxyService().proxyRequest(
      enc('https://cdn.example.com/v.mp4')
    )) as any

    expect(result.headers['Content-Length']).toBe('50000')
    expect(result.headers['ETag']).toBe('"abc"')
  })

  it('throws on 5xx', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(mockFetchStream(makeWebStream(), 502))
    )

    await expect(
      new ProxyService().proxyRequest(enc('https://cdn.example.com/v.mp4'))
    ).rejects.toThrow()
  })

  it('throws on empty body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        headers: { get: () => null },
        body: null
      })
    )

    await expect(
      new ProxyService().proxyRequest(enc('https://cdn.example.com/v.mp4'))
    ).rejects.toThrow()
  })

  it('handles fetch rejection', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('network failure'))
    )

    try {
      await new ProxyService().proxyRequest(enc('https://cdn.example.com/x'))
      expect.fail()
    } catch (e: any) {
      expect(e.code).toBe('INTERNAL_ERROR')
    }
  })

  it('streams custom patterns', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(mockFetchStream(makeWebStream()))
    )

    const result = await new ProxyService([/\.custom$/i]).proxyRequest(
      enc('https://cdn.example.com/file.custom')
    )

    expect(isStreamingResponse(result)).toBe(true)
  })
})

describe('buffered m3u8 rewriting', () => {
  it('rewrites absolute URLs', async () => {
    const manifest = [
      '#EXTM3U',
      'https://cdn.example.com/seg0.ts',
      'https://cdn.example.com/seg1.ts'
    ].join('\n')

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(bufResp(manifest, 'application/x-mpegURL'))
    )

    const result = (await new ProxyService().proxyRequest(
      enc('https://cdn.example.com/playlist.m3u8')
    )) as any

    expect(isStreamingResponse(result)).toBe(false)
    expect(result.data.toString()).toContain('seg0.ts')
  })

  it('rewrites relative URLs', async () => {
    const manifest = '#EXTM3U\nseg0.ts\nseg1.ts\n'

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(bufResp(manifest, 'application/x-mpegURL'))
    )

    const result = (await new ProxyService().proxyRequest(
      enc('https://cdn.example.com/index.m3u8')
    )) as any

    expect(result.data.toString()).toContain('seg0.ts')
  })

  it('rewrites EXT-X-KEY URI', async () => {
    const manifest =
      '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key.bin"\nseg0.ts\n'

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(bufResp(manifest, 'application/x-mpegURL'))
    )

    const result = (await new ProxyService().proxyRequest(
      enc('https://cdn.example.com/index.m3u8')
    )) as any

    expect(result.data.toString()).toContain('URI="/v1/proxy?data=')
  })
})

describe('proxy diagnostics observer', () => {
  it('returns an upstream 403 unchanged and identifies it as upstream in sanitized diagnostics', async () => {
    const events: Array<{ event: string; details: Record<string, any> }> = []
    const observer = { record: (record: any) => events.push({ event: record.event, details: record.details }) }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp('forbidden', 'text/plain', 403)))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await new ProxyService([], observer).proxyRequest(enc(
      'https://cdn.example/playlist?sig=do-not-log',
      { Referer: 'https://player.example/embed?token=secret', Origin: 'https://player.example', Cookie: 'secret-cookie' },
      { playbackSessionId: '55555555-5555-4555-8555-555555555555', resourceType: 'playlist', resourceRole: 'video rendition playlist', providerName: 'VixSrc', proxyRequestId: 'proxy-test-403' },
    )) as any
    const completed = events.find(item => item.event === 'request.completed')!.details
    const diagnostic = events.find(item => item.event === 'request.failed')!.details
    expect(result.statusCode).toBe(403)
    expect(completed.status).toBe(403)
    expect(completed.failureOrigin).toBe('upstream')
    expect(completed.requestHeaders).toMatchObject({ refererHost: 'player.example', originHost: 'player.example' })
    expect(diagnostic).toMatchObject({ code: 'UPSTREAM_403', requestId: 'proxy-test-403', provider: 'VixSrc', resource: 'video rendition playlist', upstreamStatus: 403, contentType: 'text/plain', failureOrigin: 'upstream' })
    expect(diagnostic.responsePreview).toBe('[text response; content omitted]')
    expect(log).toHaveBeenCalledOnce()
    expect(String(log.mock.calls[0][0])).toContain('UPSTREAM_403')
    expect(JSON.stringify(events)).not.toContain('do-not-log')
    expect(JSON.stringify(events)).not.toContain('secret-cookie')
    expect(JSON.stringify(events)).not.toContain('token=secret')
  })

  it.each([
    [403, 'application/json', '{"error":"denied","token":"must-not-log"}', 'UPSTREAM_403', false],
    [404, 'text/plain', 'missing resource', 'UPSTREAM_404', false],
    [503, 'application/json', '{"error":"temporary failure"}', 'UPSTREAM_5XX', true],
  ])('logs an evidence-based upstream HTTP diagnostic for status %s', async (status, contentType, body, code, shouldThrow) => {
    const events: any[] = []
    const observer = { record: (record: any) => events.push(record) }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp(body, contentType, status as number, { server: 'fixture' })))
    const invoke = () => new ProxyService([], observer).proxyRequest(enc('https://cdn.example/media.m3u8?token=do-not-log', {}, {
      playbackSessionId: '55555555-5555-4555-8555-555555555555', providerName: 'VixSrc', resourceType: 'playlist', resourceRole: 'video rendition playlist',
    }))
    if (shouldThrow) await expect(invoke()).rejects.toThrow()
    else await invoke()
    const diagnostic = events.find(event => event.event === 'request.failed')?.details
    expect(diagnostic.code).toBe(code)
    expect(diagnostic.provider).toBe('VixSrc')
    expect(diagnostic.failureOrigin).toBe('upstream')
    expect(diagnostic.upstreamStatus).toBe(status)
    expect(log).toHaveBeenCalledOnce()
    const output = String(log.mock.calls[0][0])
    expect(output).not.toContain('do-not-log')
    expect(output).not.toContain('must-not-log')
  })

  it.each([
    [new Error('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND cdn.example'), { code: 'ENOTFOUND' }) }), 'NETWORK_DNS_ERROR'],
    [new Error('fetch failed', { cause: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }) }), 'TLS_ERROR'],
    [new DOMException('upstream timeout', 'TimeoutError'), 'UPSTREAM_TIMEOUT'],
    [new TypeError('redirect limit exceeded'), 'REDIRECT_FAILURE'],
  ])('classifies transport failure without exposing request credentials', async (error, expectedCode) => {
    const events: any[] = []
    const observer = { record: (record: any) => events.push(record) }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(error))
    await expect(new ProxyService([], observer).proxyRequest(enc('https://cdn.example/chunk?token=do-not-log', {}, {
      playbackSessionId: '55555555-5555-4555-8555-555555555556', resourceType: 'media segment',
    }))).rejects.toThrow()
    expect(events.find(event => event.event === 'request.failed')?.details.code).toBe(expectedCode)
    expect(String(log.mock.calls[0][0])).not.toContain('do-not-log')
  })

  it('logs local proxy rejection separately from upstream errors', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await new ProxyService().reportLocalRejection('local-request-1', undefined, 'GET', 'Invalid proxy request data.', 403)
    const diagnostic = JSON.parse(String(log.mock.calls[0][0]).replace('[ProxyDiagnostic] ', ''))
    expect(diagnostic).toMatchObject({ code: 'LOCAL_403', requestId: 'local-request-1', failureOrigin: 'LOCAL_PROXY', upstreamStatus: null, localStatus: 403 })
  })

  it('captures a bounded sanitized HTML diagnostic and rejects document payloads for media segments', async () => {
    const events: any[] = []
    const observer = { record: (record: any) => events.push(record) }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const html = '<!doctype html><html><head><title>Cloudflare Access Denied</title><script>script-secret</script></head><body><input type="hidden" name="token" value="hidden-secret"><h1>Access denied</h1><p>Request blocked by policy.</p></body></html>'
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(html)); controller.close() } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockFetchStream(body, 200, { 'content-type': 'text/html' })))
    await expect(new ProxyService([], observer).proxyRequest(enc('https://cdn.example/fragment.bin', {}, {
      playbackSessionId: '55555555-5555-4555-8555-555555555557', resourceType: 'media segment', resourceRole: 'video segment',
    }))).rejects.toThrow('Upstream returned an HTML document for a media resource')
    await new Promise(resolve => setImmediate(resolve))
    const failure = events.find(event => event.event === 'request.failed')?.details
    expect(failure.code).toBe('RESPONSE_VALIDATION_FAILURE')
    expect(failure.diagnosis).toContain('HTML response')
    expect(failure.responseBytesObserved).toBe(Buffer.byteLength(html))
    expect(failure.responseBodyComplete).toBe(true)
    expect(failure.responsePreview).toContain('Cloudflare Access Denied')
    expect(failure.responsePreview).toContain('Request blocked by policy.')
    expect(failure.responsePreview).toContain('cloudflare_access')
    expect(failure.responsePreview).not.toContain('script-secret')
    expect(failure.responsePreview).not.toContain('hidden-secret')
    expect(failure.responsePreview).not.toContain('hidden')
  })

  it('does not misclassify binary HLS payloads as HTML when the upstream MIME type is text/html', async () => {
    const events: any[] = []
    const observer = { record: (record: any) => events.push(record) }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const encryptedPayload = Uint8Array.from({ length: 44000 }, (_, index) => (index * 37 + 11) & 0xff)
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encryptedPayload); controller.close() } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockFetchStream(body, 200, { 'content-type': 'text/html' })))
    const response = await new ProxyService([], observer).proxyRequest(enc('https://cdn.example/segment.html', {}, {
      playbackSessionId: '55555555-5555-4555-8555-555555555558', resourceType: 'media segment', resourceRole: 'video segment',
    })) as any
    const forwarded: Buffer[] = []
    for await (const chunk of response.stream) forwarded.push(Buffer.from(chunk))
    await new Promise(resolve => setImmediate(resolve))
    expect(Buffer.concat(forwarded)).toEqual(Buffer.from(encryptedPayload))
    expect(response.contentType).toBe('application/octet-stream')
    expect(events.some(event => event.event === 'request.failed' && event.details.code === 'RESPONSE_VALIDATION_FAILURE')).toBe(false)
    const mismatch = events.find(event => event.event === 'response.content_type_mismatch' && event.details.code === 'UPSTREAM_CONTENT_TYPE_MISMATCH')?.details
    expect(mismatch?.payloadClassification).toBe('opaque-binary')
    expect(mismatch?.responseBytesObserved).toBe(44000)
    expect(mismatch?.responsePreview).not.toContain(Buffer.from(encryptedPayload).toString('utf8'))
  })

  it('rewrites HLS video, audio, subtitle, key, and segment resources while preserving signed query escapes', async () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="audio/list.m3u8?sig=aud%2Fv1"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="English",URI="subs/list.vtt?sig=sub%2Fv1"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud",SUBTITLES="sub"',
      'video/list.m3u8?sig=vid%2Fv1',
    ].join('\n')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp(master, 'application/vnd.apple.mpegurl')))
    const result = await new ProxyService().proxyRequest(enc('https://cdn.example/root/master.data?token=parent', {}, { resourceType: 'playlist' })) as any
    const lines = result.data.toString().split('\n')
    const proxyPayloadFrom = (url: string) => ProxyService.decodeProxyData(new URL(url, 'https://proxy.local').searchParams.get('data')!)
    const audio = proxyPayloadFrom(lines.find((line: string) => line.includes('TYPE=AUDIO'))!.match(/URI="([^"]+)/)![1])
    const subtitle = proxyPayloadFrom(lines.find((line: string) => line.includes('TYPE=SUBTITLES'))!.match(/URI="([^"]+)/)![1])
    const video = proxyPayloadFrom(lines.at(-1)!)
    expect(audio).toMatchObject({ url: 'https://cdn.example/root/audio/list.m3u8?sig=aud%2Fv1&token=parent', resourceType: 'playlist' })
    expect(subtitle).toMatchObject({ url: 'https://cdn.example/root/subs/list.vtt?sig=sub%2Fv1&token=parent', resourceType: 'subtitle' })
    expect(video).toMatchObject({ url: 'https://cdn.example/root/video/list.m3u8?sig=vid%2Fv1&token=parent', resourceType: 'playlist' })

    const rendition = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="../keys/key.bin?sig=k%2F1"\n#EXTINF:5,\n../chunks/seg.bin?sig=s%2F1\n'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp(rendition, 'application/vnd.apple.mpegurl')))
    const renditionResult = await new ProxyService().proxyRequest(encodeURIComponent(JSON.stringify(video))) as any
    const renditionLines = renditionResult.data.toString().split('\n')
    const key = proxyPayloadFrom(renditionLines.find((line: string) => line.includes('#EXT-X-KEY'))!.match(/URI="([^"]+)/)![1])
    const segmentLine = renditionLines.find((line: string) => line.trim() && !line.startsWith('#'))!
    const segment = proxyPayloadFrom(segmentLine)
    expect(key).toMatchObject({ url: 'https://cdn.example/root/keys/key.bin?sig=k%2F1&token=parent', resourceType: 'key' })
    expect(segment).toMatchObject({ url: 'https://cdn.example/root/chunks/seg.bin?sig=s%2F1&token=parent', resourceType: 'media segment' })

    const segmentBytes = Buffer.from([0x47, 0x01, 0x02, 0x03])
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/keys/key.bin')) return bufResp('0123456789abcdef', 'application/octet-stream') as any
      if (url.includes('/chunks/seg.bin')) return mockFetchStream(new ReadableStream({ start(controller) { controller.enqueue(segmentBytes); controller.close() } }), 200, { 'content-type': 'video/mp2t' }, url) as any
      if (url.includes('/audio/list.m3u8')) return bufResp('#EXTM3U\n#EXTINF:5,\naudio.seg?sig=a%2Fseg\n', 'application/vnd.apple.mpegurl') as any
      if (url.includes('/subs/list.vtt')) return bufResp('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n', 'text/vtt') as any
      if (url.includes('/audio.seg')) return mockFetchStream(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([0x47, 5, 6])); controller.close() } }), 200, { 'content-type': 'audio/mp2t' }, url) as any
      throw new Error('Unexpected fixture request')
    }))
    const service = new ProxyService()
    const retrieve = (data: any) => service.proxyRequest(encodeURIComponent(JSON.stringify(data)))
    const keyResponse = await retrieve(key) as any
    expect(keyResponse.statusCode).toBe(200)
    expect(keyResponse.data.toString()).toBe('0123456789abcdef')
    const videoResponse = await retrieve(segment) as any
    expect(videoResponse.statusCode).toBe(200)
    const videoChunks: Buffer[] = []
    for await (const chunk of videoResponse.stream) videoChunks.push(Buffer.from(chunk))
    expect(Buffer.concat(videoChunks)).toEqual(segmentBytes)
    const audioResponse = await retrieve(audio) as any
    expect(audioResponse.statusCode).toBe(200)
    expect(audioResponse.data.toString()).toContain('#EXTM3U')
    const audioPlaylist = audioResponse.data.toString().split('\n').find((line: string) => line.trim() && !line.startsWith('#'))!
    const audioSegment = proxyPayloadFrom(audioPlaylist)
    const audioSegmentResponse = await retrieve(audioSegment) as any
    expect(audioSegmentResponse.statusCode).toBe(200)
    const audioChunks: Buffer[] = []
    for await (const chunk of audioSegmentResponse.stream) audioChunks.push(Buffer.from(chunk))
    expect(Buffer.concat(audioChunks)).toEqual(Buffer.from([0x47, 5, 6]))
    const subtitleResponse = await retrieve(subtitle) as any
    expect(subtitleResponse.statusCode).toBe(200)
    expect(subtitleResponse.data.toString()).toContain('WEBVTT')
  })

  it('captures redirects, range metadata, signatures, and request correlation without signed query values', async () => {
    const events: Array<{ event: string; details: Record<string, any> }> = []
    const observer = { record: (record: any) => events.push({ event: record.event, details: record.details }) }
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([0x47, 1, 2, 3, 4])); controller.close() } })
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get('range')).toBe('bytes=0-4')
      return mockFetchStream(stream, 206, { 'content-type': 'video/mp2t', 'content-length': '5', 'content-range': 'bytes 0-4/10', 'accept-ranges': 'bytes' }, 'https://edge.example/final/opaque?token=secret')
    }))
    const service = new ProxyService([/opaque/], observer)
    const result = await service.proxyRequest(enc('https://cdn.example/start/opaque?api_key=secret', { Range: 'bytes=0-4' }, { playbackSessionId: '11111111-1111-4111-8111-111111111111', parentRequestId: 'parent-1', resourceType: 'media segment' }))
    const response = result as any
    const chunks: Buffer[] = []
    for await (const chunk of response.stream) chunks.push(Buffer.from(chunk))
    const completed = events.find(item => item.event === 'request.completed')!.details
    expect(completed.status).toBe(206)
    expect(completed.contentRange).toBe('bytes 0-4/10')
    expect(completed.acceptRanges).toBe('bytes')
    expect(completed.finalUrl).toEqual({ hostname: 'edge.example', pathname: '/final/opaque' })
    expect(completed.first16BytesHex).toBe('4701020304')
    expect(completed.resourceType).toBe('media segment')
    expect(events.find(item => item.event === 'request.started')?.details.parentRequestId).toBe('parent-1')
    expect(JSON.stringify(events)).not.toContain('secret')
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([0x47, 1, 2, 3, 4]))
  })

  it('parses and rewrites a master playlist on an unusual extension and correlates its child playlist', async () => {
    const events: Array<{ event: string; details: Record<string, any> }> = []
    const observer = { record: (record: any) => events.push({ event: record.event, details: record.details }) }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,CODECS="avc1.4d401e"\nvariants/low.blob?sig=secret', 'application/octet-stream')))
    const result = await new ProxyService([], observer).proxyRequest(enc('https://cdn.example/master.data?token=hidden', {}, { playbackSessionId: '22222222-2222-4222-8222-222222222222', resourceType: 'playlist', proxyPathPrefix: '/omss' })) as any
    const rewrittenChild = result.data.toString().split('\n').at(-1)
    const childData = JSON.parse(new URL(rewrittenChild, 'https://proxy.example').searchParams.get('data')!)
    expect(new URL(rewrittenChild, 'https://proxy.example').pathname).toBe('/omss/v1/proxy')
    expect(childData.resourceType).toBe('playlist')
    expect(childData.parentRequestId).toBe(events.find(item => item.event === 'request.started')?.details.requestId)
    expect(events.find(item => item.event === 'playlist.parsed')?.details.inspection.variants[0]).toMatchObject({ width: 854, height: 480, bandwidth: 1200000 })
    expect(JSON.stringify(events)).not.toContain('hidden')
  })

  it('keeps a 200 HTML response unknown and reports HLS validation failure', async () => {
    const events: Array<{ event: string; details: Record<string, any> }> = []
    const observer = { record: (record: any) => events.push({ event: record.event, details: record.details }) }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp('<html>not media</html>', 'text/html')))
    const result = await new ProxyService([], observer).proxyRequest(enc('https://cdn.example/fake.m3u8', {}, { playbackSessionId: '33333333-3333-4333-8333-333333333333', resourceType: 'playlist' })) as any
    expect(result.data.toString()).toBe('<html>not media</html>')
    expect(events.find(item => item.event === 'request.completed')?.details.resourceType).toBe('unknown')
    expect(events.some(item => item.event === 'playlist.parsed')).toBe(false)
    expect(events.find(item => item.event === 'request.failed')?.details.code).toBe('RESPONSE_VALIDATION_FAILURE')
  })

  it('records abort/network failures without logging raw URLs', async () => {
    const events: Array<{ event: string; details: Record<string, any> }> = []
    const observer = { record: (record: any) => events.push({ event: record.event, details: record.details }) }
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError')))
    await expect(new ProxyService([], observer).proxyRequest(enc('https://cdn.example/resource?token=secret', {}, { playbackSessionId: '44444444-4444-4444-8444-444444444444' }))).rejects.toThrow()
    expect(events.find(item => item.event === 'request.failed')?.details.failureType).toBe('NETWORK_ERROR')
    expect(JSON.stringify(events)).not.toContain('secret')
  })
})

describe('resolveUrl branches', () => {
  it('handles protocol-relative URL', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        bufResp('#EXTM3U\n//cdn.example.com/seg.ts', 'application/x-mpegURL')
      )
    )

    const result = (await new ProxyService().proxyRequest(
      enc('https://cdn.example.com/index.m3u8')
    )) as any

    expect(result.data.toString()).toContain('seg.ts')
  })

  it('handles absolute-path URL', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        bufResp('#EXTM3U\n/hls/seg.ts', 'application/x-mpegURL')
      )
    )

    const result = (await new ProxyService().proxyRequest(
      enc('https://cdn.example.com/index.m3u8')
    )) as any

    expect(result.data.toString()).toContain('seg.ts')
  })
})

describe('decodeProxyData errors', () => {
  it('invalid json', () => {
    expect(() => ProxyService.decodeProxyData('not%20json')).toThrow()
  })

  it('missing url', () => {
    expect(() =>
      ProxyService.decodeProxyData(
        encodeURIComponent(JSON.stringify({ foo: 'bar' }))
      )
    ).toThrow()
  })

  it('malformed input', () => {
    expect(() => ProxyService.decodeProxyData('{')).toThrow()
  })
})

describe('debug-only HLS authorization diagnostics', () => {
  it('uses an independent in-memory HMAC secret per playback session', async () => withDebugCapture(async () => {
    const service = new ProxyService()
    const first = (service as any).hmacFingerprint('session-one', '?sig=synthetic-a')
    const sameSessionChanged = (service as any).hmacFingerprint('session-one', '?sig=synthetic-b')
    const second = (service as any).hmacFingerprint('session-two', '?sig=synthetic-a')
    expect(first).not.toBe(sameSessionChanged)
    expect(first).not.toBe(second)
    expect((service as any).diagnosticHmacSecrets.get('session-one').secret).not.toEqual((service as any).diagnosticHmacSecrets.get('session-two').secret)
  }))

  it('preserves child token and cast_token values, duplicate order, and keyed fingerprints only', async () => withDebugCapture(async () => {
    const events: any[] = []
    const observer = { record: (event: any) => events.push(event) }
    const manifest = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=640x360\nchild.data?sig=a%2Fb%2Bc%3D&z=1&token=child-secret&z=2&cast_token=child-cast-secret\n'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp(manifest, 'application/vnd.apple.mpegurl')))
    const service = new ProxyService([], observer)
    const response = await service.proxyRequest(enc('https://cdn.example/master.data?token=parent-secret&cast_token=parent-cast-secret', {}, {
      playbackSessionId: '66666666-6666-4666-8666-666666666666', providerName: 'VixSrc', resourceType: 'playlist', resourceRole: 'master playlist',
    })) as any
    const rewrite = events.find(event => event.event === 'hls.uri.rewritten')!.details
    const proxiedUri = response.data.toString().split('\n').find((line: string) => line.trim() && !line.startsWith('#'))
    const child = ProxyService.decodeProxyData(new URL(proxiedUri, 'https://proxy.local').searchParams.get('data')!)
    const childUrl = new URL(child.url)

    expect(child.resourceRole).toBe('video rendition playlist')
    expect(childUrl.searchParams.get('token')).toBe('child-secret')
    expect(childUrl.searchParams.get('cast_token')).toBe('child-cast-secret')
    expect(childUrl.searchParams.get('sig')).toBe('a/b+c=')
    expect(childUrl.search).toContain('sig=a%2Fb%2Bc%3D')
    expect(childUrl.searchParams.getAll('z')).toEqual(['1', '2'])
    expect(rewrite).toMatchObject({
      resourceRole: 'video rendition playlist',
      originalQueryParameterNames: ['sig', 'z', 'token', 'z', 'cast_token'],
      finalQueryParameterNames: ['sig', 'z', 'token', 'z', 'cast_token'],
      childTokenPresent: true,
      childCastTokenPresent: true,
      parentTokenReplaced: false,
      parentCastTokenReplaced: false,
      parentAuthorizationPresent: true,
      childAuthorizationPresent: true,
      inheritanceApplied: false,
      childAuthorizationPreserved: true,
      parentTokenInherited: false,
      parentCastTokenInherited: false,
      queryChanged: false,
    })
    expect(rewrite.fingerprints.originalChildQuery).toMatch(/^[a-f0-9]{64}$/)
    expect(rewrite.fingerprints.finalQuery).toMatch(/^[a-f0-9]{64}$/)
    expect(rewrite.fingerprints.parentQuery).toMatch(/^[a-f0-9]{64}$/)
    expect(rewrite.fingerprints.originalChildQuery).toBe(rewrite.fingerprints.finalQuery)
    expect(child.authorizationContext).toEqual({ parentAuthorizationPresent: true, childAuthorizationPresent: true, inheritanceApplied: false, childAuthorizationPreserved: true })
    expect(rewrite.originalQueryParameterNames).toContain('sig')
    const serializedDiagnostics = JSON.stringify(events)
    for (const secret of ['parent-secret', 'child-secret', 'parent-cast-secret', 'child-cast-secret', 'a%2Fb%2Bc%3D']) {
      expect(serializedDiagnostics).not.toContain(secret)
    }
  }))

  it('keeps a child token and encoded duplicate query parameters when the parent has no token', async () => withDebugCapture(async () => {
    const events: any[] = []
    const observer = { record: (event: any) => events.push(event) }
    const manifest = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nchild.bin?token=resource-token&part=a%20b&part=c\n'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp(manifest, 'application/vnd.apple.mpegurl')))
    const service = new ProxyService([], observer)
    const response = await service.proxyRequest(enc('https://cdn.example/master.bin?expires=parent-expiry', {}, {
      playbackSessionId: '77777777-7777-4777-8777-777777777777', resourceType: 'playlist', resourceRole: 'master playlist',
    })) as any
    const rewrite = events.find(event => event.event === 'hls.uri.rewritten')!.details
    const proxiedUri = response.data.toString().split('\n').find((line: string) => line.trim() && !line.startsWith('#'))
    const rewritten = ProxyService.decodeProxyData(new URL(proxiedUri, 'https://proxy.local').searchParams.get('data')!)
    const rewrittenUrl = new URL(rewritten.url)
    expect(rewrittenUrl.searchParams.get('token')).toBe('resource-token')
    expect(rewrittenUrl.searchParams.getAll('part')).toEqual(['a b', 'c'])
    expect(rewrite).toMatchObject({
      originalQueryParameterNames: ['token', 'part', 'part'],
      finalQueryParameterNames: ['token', 'part', 'part'],
      childTokenPresent: true,
      parentTokenReplaced: false,
      parentTokenInherited: false,
      queryChanged: false,
    })
    expect(rewrite.fingerprints.originalChildQuery).toBe(rewrite.fingerprints.finalQuery)
    expect(JSON.stringify(events)).not.toContain('resource-token')
    expect(JSON.stringify(events)).not.toContain('parent-expiry')
  }))

  it('inherits only missing child authorization and leaves the original encoded query untouched', async () => withDebugCapture(async () => {
    const events: any[] = []
    const observer = { record: (event: any) => events.push(event) }
    const manifest = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nchild.bin?token=child%2Ftoken&opaque=a%2Fb&opaque=two+words\n'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp(manifest, 'application/vnd.apple.mpegurl')))
    const response = await new ProxyService([], observer).proxyRequest(enc('https://cdn.example/master?token=parent-token&cast_token=parent-cast', {}, {
      playbackSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', providerName: 'VixSrc', resourceType: 'playlist', resourceRole: 'master playlist',
    })) as any
    const line = response.data.toString().split('\n').find((entry: string) => entry.trim() && !entry.startsWith('#'))!
    const child = ProxyService.decodeProxyData(new URL(line, 'https://proxy.local').searchParams.get('data')!)
    const childUrl = new URL(child.url)
    expect(childUrl.search).toBe('?token=child%2Ftoken&opaque=a%2Fb&opaque=two+words&cast_token=parent-cast')
    expect(childUrl.searchParams.getAll('token')).toEqual(['child/token'])
    expect(childUrl.searchParams.getAll('opaque')).toEqual(['a/b', 'two words'])
    expect(childUrl.searchParams.getAll('cast_token')).toEqual(['parent-cast'])
    expect(child.authorizationContext).toEqual({ parentAuthorizationPresent: true, childAuthorizationPresent: true, inheritanceApplied: true, childAuthorizationPreserved: true })
  }))

  it('keeps the established authorization override policy for unrelated legacy providers', async () => withDebugCapture(async () => {
    const events: any[] = []
    const observer = { record: (event: any) => events.push(event) }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nchild.bin?token=child-token\n', 'application/vnd.apple.mpegurl')))
    const response = await new ProxyService([], observer).proxyRequest(enc('https://cdn.example/master?token=parent-token', {}, {
      playbackSessionId: 'abababab-abab-4bab-8bab-abababababab', providerName: 'LegacyProvider', resourceType: 'playlist', resourceRole: 'master playlist',
    })) as any
    const line = response.data.toString().split('\n').find((entry: string) => entry.trim() && !entry.startsWith('#'))!
    const child = ProxyService.decodeProxyData(new URL(line, 'https://proxy.local').searchParams.get('data')!)
    expect(new URL(child.url).searchParams.get('token')).toBe('parent-token')
    expect(child.authorizationContext).toMatchObject({ inheritanceApplied: true, childAuthorizationPreserved: false })
  }))

  it('uses the child token when the parent token would be rejected and produces a valid child playlist', async () => {
    const parentUrl = 'https://vixsrc.example/playlist/master?token=parent'
    const childUrl = 'https://vixsrc.example/playlist/rendition?type=video&token=child&expires=child-expiry'
    const events: any[] = []
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const service = new ProxyService([], { record: event => events.push(event) })
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const token = new URL(String(input)).searchParams.get('token')
      if (token === 'parent') return bufResp('<html>forbidden</html>', 'text/html', 403) as any
      return bufResp('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nsegment.bin?token=segment\n#EXT-X-ENDLIST\n', 'application/vnd.apple.mpegurl') as any
    }))
    const inherited = (service as any).inheritStreamAuth(parentUrl, childUrl, 'VixSrc')
    expect(new URL(inherited.url).searchParams.get('token')).toBe('child')
    const oldBehaviorUrl = new URL(childUrl)
    oldBehaviorUrl.searchParams.set('token', new URL(parentUrl).searchParams.get('token')!)
    const context = {
      playbackSessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', providerName: 'VixSrc', resourceType: 'playlist', resourceRole: 'video rendition playlist',
    }
    const testA = await service.proxyRequest(enc(oldBehaviorUrl.href, {}, { ...context, authorizationContext: { parentAuthorizationPresent: true, childAuthorizationPresent: true, inheritanceApplied: true, childAuthorizationPreserved: false } })) as any
    const testB = await service.proxyRequest(enc(inherited.url, {}, { ...context, authorizationContext: { parentAuthorizationPresent: true, childAuthorizationPresent: true, inheritanceApplied: false, childAuthorizationPreserved: true } })) as any
    expect(testA.statusCode).toBe(403)
    const result = testB
    expect(result.statusCode).toBe(200)
    expect(result.contentType).toMatch(/mpegurl/i)
    expect(result.data.toString().trimStart()).toMatch(/^#EXTM3U/)
    expect(events.find(event => event.event === 'playlist.parsed')?.details.inspection.playlistType).toBe('media')
  })

  it('records audio, subtitle, AES key, initialization map, and media segment roles through nested manifests', async () => withDebugCapture(async () => {
    const events: any[] = []
    const observer = { record: (event: any) => events.push(event) }
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="audio.data?lang=en"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="en",URI="subtitle.data?lang=en"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000',
      'video.data?quality=low',
    ].join('\n')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp(master, 'application/vnd.apple.mpegurl')))
    const service = new ProxyService([], observer)
    const response = await service.proxyRequest(enc('https://cdn.example/master.data', {}, {
      playbackSessionId: '88888888-8888-4888-8888-888888888888', resourceType: 'playlist', resourceRole: 'master playlist',
    })) as any
    const proxiedData = (line: string) => ProxyService.decodeProxyData(new URL(line.match(/URI="([^"]+)/)?.[1] ?? line, 'https://proxy.local').searchParams.get('data')!)
    const audioLine = response.data.toString().split('\n').find((line: string) => line.includes('TYPE=AUDIO'))!
    const subtitleLine = response.data.toString().split('\n').find((line: string) => line.includes('TYPE=SUBTITLES'))!
    const videoLine = response.data.toString().split('\n').find((line: string) => line.includes('data=') && !line.startsWith('#'))!
    expect(proxiedData(audioLine).resourceRole).toBe('audio rendition playlist')
    expect(proxiedData(subtitleLine).resourceRole).toBe('subtitle playlist')
    const audio = proxiedData(audioLine)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp('#EXTM3U\n#EXTINF:5,\naudio-part.bin?seq=1\n', 'application/vnd.apple.mpegurl')))
    const audioPlaylist = await service.proxyRequest(encodeURIComponent(JSON.stringify(audio))) as any
    const audioSegmentLine = audioPlaylist.data.toString().split('\n').find((line: string) => line.trim() && !line.startsWith('#'))!
    const audioSegment = ProxyService.decodeProxyData(new URL(audioSegmentLine, 'https://proxy.local').searchParams.get('data')!)
    expect(audioSegment.resourceRole).toBe('audio segment')
    const video = proxiedData(videoLine)

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bufResp('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.data?k=1"\n#EXT-X-MAP:URI="init.data?i=1"\n#EXTINF:5,\nsegment.data?s=1\n', 'application/vnd.apple.mpegurl')))
    const nested = await service.proxyRequest(encodeURIComponent(JSON.stringify(video))) as any
    const childLines = nested.data.toString().split('\n')
    const keyData = ProxyService.decodeProxyData(new URL(childLines.find((line: string) => line.includes('#EXT-X-KEY'))!.match(/URI="([^"]+)/)![1], 'https://proxy.local').searchParams.get('data')!)
    const mapData = ProxyService.decodeProxyData(new URL(childLines.find((line: string) => line.includes('#EXT-X-MAP'))!.match(/URI="([^"]+)/)![1], 'https://proxy.local').searchParams.get('data')!)
    const segmentLine = childLines.find((line: string) => line.trim() && !line.startsWith('#'))!
    const segmentData = ProxyService.decodeProxyData(new URL(segmentLine, 'https://proxy.local').searchParams.get('data')!)
    expect(keyData.resourceRole).toBe('AES key')
    expect(mapData.resourceRole).toBe('initialization map')
    expect(segmentData.resourceRole).toBe('video segment')
    expect(events.filter(event => event.event === 'hls.uri.rewritten').map(event => event.details.resourceRole)).toContain('audio rendition playlist')
  }))

  it('extracts only allowlisted 403 markers and leaves unrecognized bodies unidentified', async () => withDebugCapture(async () => {
    const events: any[] = []
    const observer = { record: (event: any) => events.push(event) }
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(bufResp('<html><div id="cf-chl-widget">challenge-secret</div></html>', 'text/html', 403))
      .mockResolvedValueOnce(bufResp('<html>opaque failure body</html>', 'text/html', 403)))
    const service = new ProxyService([], observer)
    await service.proxyRequest(enc('https://cdn.example/one', {}, { playbackSessionId: '99999999-9999-4999-8999-999999999999', resourceType: 'playlist' }))
    await service.proxyRequest(enc('https://cdn.example/two', {}, { playbackSessionId: '99999999-9999-4999-8999-999999999999', resourceType: 'playlist' }))
    const markers = events.filter(event => event.event === 'request.completed').map(event => event.details.upstreamDenialIndicator)
    expect(markers).toEqual(['cloudflare-challenge', 'unidentified'])
    expect(events.filter(event => event.event === 'request.completed').every(event => event.details.first16BytesHex === null)).toBe(true)
    expect(JSON.stringify(events)).not.toContain('challenge-secret')
    expect(JSON.stringify(events)).not.toContain('opaque failure body')
  }))

  it.each([
    ['Access denied: no permission', 'access-denied'],
    ['Automated traffic detected; complete captcha', 'bot-protection'],
    ['Invalid signature, token expired', 'authorization-failure'],
  ])('recognizes allowlisted denial marker %s', async (body, expected) => withDebugCapture(async () => {
    const service = new ProxyService()
    expect((service as any).debugDenialIndicator(Buffer.from(`<html>${body}</html>`))).toBe(expected)
  }))
})
