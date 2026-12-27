import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { ProxyService, isStreamingResponse } from '../../../src/services/proxy.service.js'

const servers: Server[] = []

async function serve(handler: Parameters<typeof createServer>[0]): Promise<string> {
  const server = createServer(handler)
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No local server address')
  return `http://127.0.0.1:${address.port}`
}

function encode(url: string, session = false) {
  return encodeURIComponent(JSON.stringify({ url, resourceType: 'media segment', ...(session ? { playbackSessionId: '11111111-1111-4111-8111-111111111111' } : {}) }))
}

async function consume(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

afterEach(async () => {
  vi.unstubAllGlobals()
  delete process.env.PROXY_HEADER_TIMEOUT_MS
  delete process.env.PROXY_STREAM_IDLE_TIMEOUT_MS
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
})

describe('ProxyService Node stream lifecycle (local HTTP, Node 22)', () => {
  it('times out before upstream response headers without leaving an open request', async () => {
    process.env.PROXY_HEADER_TIMEOUT_MS = '1000'
    const base = await serve(() => undefined)
    const events: any[] = []
    await expect(new ProxyService(undefined, { record: event => { events.push(event) } }).proxyRequest(encode(`${base}/video.mp4`, true))).rejects.toThrow()
    expect(events.some(event => event.event === 'request.failed' && event.details.timeoutMs === 1000 && event.details.failureOrigin === 'upstream')).toBe(true)
  }, 5000)

  it('aborts a stalled HLS fragment body at the idle deadline and reports byte progress', async () => {
    process.env.PROXY_STREAM_IDLE_TIMEOUT_MS = '1000'
    const base = await serve((_request, response) => { response.writeHead(200, { 'content-type': 'video/mp2t' }); response.write(Buffer.from([0x47, 1, 2])) })
    const events: any[] = []
    const service = new ProxyService(undefined, { record: event => { events.push(event) } })
    const result = await service.proxyRequest(encode(`${base}/segment.blob`, true))
    if (!isStreamingResponse(result)) throw new Error('Expected streaming response')
    await expect(consume(result.stream)).rejects.toBeDefined()
    expect(events.some(event => event.event === 'request.failed' && event.details.timeoutMs === 1000 && event.details.bytesTransferred >= 3)).toBe(true)
  }, 5000)

  it('cancels upstream when the downstream abort signal fires during transfer', async () => {
    const base = await serve((_request, response) => { response.writeHead(200); response.write('started') })
    const controller = new AbortController()
    const result = await new ProxyService().proxyRequest(encode(`${base}/video.mp4`), { signal: controller.signal })
    if (!isStreamingResponse(result)) throw new Error('Expected streaming response')
    const failed = once(result.stream, 'error')
    controller.abort(new DOMException('Client disconnected', 'AbortError'))
    await failed
  }, 5000)

  it('handles an upstream connection reset after partial bytes', async () => {
    const base = await serve((_request, response) => { response.writeHead(200); response.flushHeaders(); response.write('partial'); setTimeout(() => response.socket?.destroy(), 10) })
    const result = await new ProxyService().proxyRequest(encode(`${base}/video.mp4`))
    if (!isStreamingResponse(result)) throw new Error('Expected streaming response')
    await expect(consume(result.stream)).rejects.toBeDefined()
  }, 5000)

  it('forwards Web Readable errors into the managed output stream', async () => {
    const failure = new Error('synthetic upstream body failure')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      status: 200, ok: true, url: 'https://cdn.example/video.mp4', headers: new Headers(),
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.error(failure) } }),
    }))
    const result = await new ProxyService().proxyRequest(encode('https://cdn.example/video.mp4'))
    if (!isStreamingResponse(result)) throw new Error('Expected streaming response')
    await expect(consume(result.stream)).rejects.toThrow('synthetic upstream body failure')
  })

  it('treats intentional AbortController cancellation as a handled stream error', async () => {
    const base = await serve((_request, response) => { response.writeHead(200); response.write('started') })
    const controller = new AbortController()
    const result = await new ProxyService().proxyRequest(encode(`${base}/video.mp4`), { signal: controller.signal })
    if (!isStreamingResponse(result)) throw new Error('Expected streaming response')
    const failed = once(result.stream, 'error')
    controller.abort(new DOMException('Intentional cancellation', 'AbortError'))
    await failed
  }, 5000)

  it('transfers a large resource and supports concurrent HLS fragment requests', async () => {
    const payload = Buffer.alloc(2 * 1024 * 1024, 0x47)
    const base = await serve((_request, response) => { response.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'video/mp2t' }); response.end(payload) })
    const service = new ProxyService()
    const results = await Promise.all(Array.from({ length: 4 }, () => service.proxyRequest(encode(`${base}/segment.blob`))))
    const output = await Promise.all(results.map(result => {
      if (!isStreamingResponse(result)) throw new Error('Expected streaming response')
      return consume(result.stream)
    }))
    expect(output.every(buffer => buffer.equals(payload))).toBe(true)
  }, 10000)

  it('keeps diagnostics failures from disrupting a failed stream', async () => {
    process.env.PROXY_STREAM_IDLE_TIMEOUT_MS = '1000'
    const base = await serve((_request, response) => { response.writeHead(200); response.write('x') })
    const service = new ProxyService(undefined, { record: async () => { throw new Error('diagnostics unavailable') } })
    const result = await service.proxyRequest(encode(`${base}/video.mp4`, true))
    if (!isStreamingResponse(result)) throw new Error('Expected streaming response')
    await expect(consume(result.stream)).rejects.toBeDefined()
  }, 5000)
})
