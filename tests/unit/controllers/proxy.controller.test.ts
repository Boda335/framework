import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ProxyController } from '../../../src/controllers/proxy.controller.js'
import { Readable } from 'stream'
import { EventEmitter } from 'node:events'

function makeProxyService(overrides: Partial<Record<string, any>> = {}) {
  return {
    proxyRequest: vi.fn().mockResolvedValue({ data: Buffer.from('ok'), contentType: 'application/json', statusCode: 200 }),
    reportLocalRejection: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any
}

function makeReply() {
  const r: any = {}
  r.raw = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false })
  r.code = vi.fn().mockReturnValue(r)
  r.send = vi.fn().mockReturnValue(r)
  r.type = vi.fn().mockReturnValue(r)
  r.headers = vi.fn().mockReturnValue(r)
  return r
}

const validData = encodeURIComponent(JSON.stringify({ url: 'https://example.com/stream.m3u8' }))

describe('ProxyController', () => {
  let svc: ReturnType<typeof makeProxyService>
  let ctrl: ProxyController

  beforeEach(() => {
    svc = makeProxyService()
    ctrl = new ProxyController(svc)
  })

  it('returns 400 if data param is missing', async () => {
    const reply = makeReply()
    await ctrl.proxy({ query: {}, headers: {}, id: 't' } as any, reply)
    expect(reply.code).toHaveBeenCalledWith(400)
    const body = reply.send.mock.calls[0][0]
    expect(body.error.code).toBe('MISSING_PARAMETER')
  })

  it('returns 400 if data param is invalid JSON', async () => {
    const reply = makeReply()
    await ctrl.proxy({ query: { data: 'not-valid-%ZZ' }, headers: {}, id: 't' } as any, reply)
    expect(reply.code).toHaveBeenCalledWith(400)
    const body = reply.send.mock.calls[0][0]
    expect(body.error.code).toBe('INVALID_PARAMETER')
  })

  it('passes valid encoded data to proxyService', async () => {
    const reply = makeReply()
    await ctrl.proxy({ query: { data: validData }, headers: {}, id: 't' } as any, reply)
    expect(svc.proxyRequest).toHaveBeenCalledOnce()
  })

  it('preserves signed upstream URL escapes after Fastify query decoding', async () => {
    const upstreamUrl = 'https://cdn.example/seg?sig=a%2Fb%2Bc%3D&opaque=keep%252F'
    const encodedQuery = encodeURIComponent(JSON.stringify({ url: upstreamUrl }))
    // Fastify exposes the query value after exactly one URL decode.
    const fastifyDecodedData = new URL(`http://local/?data=${encodedQuery}`).searchParams.get('data')!
    const reply = makeReply()
    await ctrl.proxy({ query: { data: fastifyDecodedData }, headers: {}, id: 't' } as any, reply)
    const proxyPayload = svc.proxyRequest.mock.calls[0][0]
    const forwarded = JSON.parse(decodeURIComponent(proxyPayload))
    expect(forwarded.url).toBe(upstreamUrl)
  })

  it('responds with buffered data for non-streaming response', async () => {
    const buf = Buffer.from('hello')
    svc.proxyRequest.mockResolvedValue({ data: buf, contentType: 'text/plain', statusCode: 200, headers: {} })
    const reply = makeReply()
    await ctrl.proxy({ query: { data: validData }, headers: {}, id: 't' } as any, reply)
    expect(reply.code).toHaveBeenCalledWith(200)
    expect(reply.send).toHaveBeenCalledWith(buf)
  })

  it('responds with a stream for streaming response', async () => {
    const stream = new Readable({ read() {} })
    svc.proxyRequest.mockResolvedValue({ stream, contentType: 'video/mp4', statusCode: 200, headers: { 'Content-Length': '100' } })
    const reply = makeReply()
    await ctrl.proxy({ query: { data: validData }, headers: {}, id: 't' } as any, reply)
    expect(reply.send).toHaveBeenCalledWith(stream)
  })

  it('aborts the proxy request when the downstream response socket closes', async () => {
    const rawRequest = new EventEmitter()
    const stream = new Readable({ read() {} })
    svc.proxyRequest.mockResolvedValue({ stream, contentType: 'video/mp2t', statusCode: 200, headers: {} })
    const reply = makeReply()
    await ctrl.proxy({ query: { data: validData }, headers: {}, raw: rawRequest, id: 't' } as any, reply)
    const options = svc.proxyRequest.mock.calls[0][1]
    reply.raw.emit('close')
    expect(options.signal.aborted).toBe(true)
    stream.destroy()
  })

  it('forwards Range header from client into proxy data', async () => {
    const reply = makeReply()
    await ctrl.proxy({ query: { data: validData }, headers: { range: 'bytes=0-999' }, id: 't' } as any, reply)
    const calledWith: string = svc.proxyRequest.mock.calls[0][0]
    const decoded = JSON.parse(decodeURIComponent(calledWith))
    expect(decoded.headers?.range).toBe('bytes=0-999')
  })

  it('propagates the trusted reverse-proxy path prefix for rewritten HLS resources', async () => {
    const reply = makeReply()
    await ctrl.proxy({ query: { data: validData }, headers: { 'x-forwarded-prefix': '/omss' }, id: 't' } as any, reply)
    const decoded = JSON.parse(decodeURIComponent(svc.proxyRequest.mock.calls[0][0]))
    expect(decoded.proxyPathPrefix).toBe('/omss')
  })

  it('accepts bounded player diagnostics through the injected observer', async () => {
    const observer = { record: vi.fn() }
    ctrl = new ProxyController(svc, observer)
    const reply = makeReply()
    await ctrl.playerDiagnostics({ body: { playbackSessionId: '11111111-1111-4111-8111-111111111111', event: 'MANIFEST_PARSED', details: { levels: [{ width: 1280, height: 720 }] } } } as any, reply)
    expect(observer.record).toHaveBeenCalledWith(expect.objectContaining({ channel: 'player', event: 'MANIFEST_PARSED' }))
    expect(reply.code).toHaveBeenCalledWith(202)
  })

  it('reports the player integration as disabled when no observer is configured', async () => {
    const reply = makeReply()
    await ctrl.playerDiagnostics({ body: { playbackSessionId: '11111111-1111-4111-8111-111111111111', event: 'MANIFEST_PARSED', details: {} } } as any, reply)
    expect(reply.code).toHaveBeenCalledWith(404)
    expect(reply.send.mock.calls[0][0].error.code).toBe('DIAGNOSTICS_DISABLED')
  })
})
