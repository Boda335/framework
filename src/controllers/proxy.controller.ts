import { FastifyRequest, FastifyReply } from 'fastify'
import { ProxyService, isStreamingResponse } from '../services/proxy.service.js'
import { ProxyData, ProxyDiagnosticsObserver } from '../core/types/index.js'

interface ProxyQuery {
    data: string
}

export class ProxyController {
    constructor(private proxyService: ProxyService, private diagnosticsObserver?: ProxyDiagnosticsObserver) {}

    async playerDiagnostics(request: FastifyRequest<{ Body: { playbackSessionId?: string; event?: string; details?: Record<string, unknown> } }>, reply: FastifyReply): Promise<FastifyReply> {
        const { playbackSessionId, event, details } = request.body ?? {}
        if (!playbackSessionId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(playbackSessionId) || !event || !details || typeof details !== 'object') {
            return reply.code(400).send({ error: { code: 'INVALID_DIAGNOSTIC', message: 'Invalid playback diagnostic event' } })
        }
        const allowed = new Set(['MANIFEST_LOADING', 'MANIFEST_PARSED', 'LEVEL_LOADED', 'LEVEL_SWITCHED', 'FRAG_LOADING', 'FRAG_LOADED', 'FRAG_BUFFERED', 'ERROR', 'playback.started', 'playback.waiting', 'playback.stalled', 'playback.error', 'playback.buffer', 'playback.ended', 'playback.paused', 'player.accepted', 'quality.selected'])
        if (!allowed.has(event) || Buffer.byteLength(JSON.stringify(details)) > 4096) {
            return reply.code(400).send({ error: { code: 'INVALID_DIAGNOSTIC', message: 'Unsupported or oversized playback diagnostic event' } })
        }
        if (!this.diagnosticsObserver) return reply.code(404).send({ error: { code: 'DIAGNOSTICS_DISABLED', message: 'Playback diagnostics are disabled' } })
        await this.diagnosticsObserver.record({ playbackSessionId, channel: 'player', event, details })
        return reply.code(202).send({ accepted: true })
    }
    /**
     * GET /v1/proxy
     */
    async proxy(request: FastifyRequest<{ Querystring: ProxyQuery }>, reply: FastifyReply): Promise<FastifyReply> {
        const { data } = request.query

        if (!data) {
            await this.proxyService.reportLocalRejection(request.id, undefined, request.method, 'Required proxy data parameter was missing.', 400)
            return reply.code(400).send({
                error: {
                    code: 'MISSING_PARAMETER',
                    message: 'Missing required parameter: data',
                },
                traceId: request.id,
            })
        }

        // Decode and add proxyData with request headers (used for 'Ranges' in streams)
        let proxyDataRaw: ProxyData
        try {
            // Fastify has already decoded the query parameter once. Parse that
            // representation first so percent escapes inside the upstream URL
            // (often part of a signed resource URL) remain byte-for-byte intact.
            proxyDataRaw = ProxyService.decodeProxyData(data)
        } catch (error) {
            await this.proxyService.reportLocalRejection(request.id, undefined, request.method, 'Proxy data could not be decoded as a valid request.', 400)
            return reply.code(400).send({
                error: {
                    code: 'INVALID_PARAMETER',
                    message: 'Invalid data parameter format',
                },
                traceId: request.id,
            })
        }

        // Inject request headers
        const proxyData: ProxyData = {
            ...proxyDataRaw,
            proxyRequestId: request.id,
            proxyPathPrefix: this.safeProxyPathPrefix(request.headers['x-forwarded-prefix']),
            // @ts-ignore
            headers: {
                ...proxyDataRaw.headers,
                // Forward range headers from client request
                ...(request.headers.range && { range: request.headers.range }),
                ...(request.headers.Range && { Range: request.headers.Range }),
            },
        }

        // Re-encode with enhanced data
        const enhancedData = encodeURIComponent(JSON.stringify(proxyData))

        const clientController = new AbortController()
        const abortForDisconnect = () => {
            if (!reply.raw?.writableEnded) clientController.abort(new DOMException('Downstream client disconnected', 'AbortError'))
        }
        const onRequestAborted = () => clientController.abort(new DOMException('Downstream request aborted', 'AbortError'))
        reply.raw?.once('close', abortForDisconnect)
        request.raw?.once('aborted', onRequestAborted)
        let response
        try {
            response = await this.proxyService.proxyRequest(enhancedData, { signal: clientController.signal })
        } catch (error) {
            reply.raw?.off('close', abortForDisconnect)
            request.raw?.off('aborted', onRequestAborted)
            throw error
        }

        // Handle streaming response
        if (isStreamingResponse(response)) {
            reply.code(response.statusCode).headers(response.headers).type(response.contentType)
            response.stream.once('close', () => {
                reply.raw?.off('close', abortForDisconnect)
                request.raw?.off('aborted', onRequestAborted)
            })
            response.stream.once('error', () => {
                if (reply.raw && !reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.destroy()
            })
            return reply.send(response.stream)
        }

        reply.raw?.off('close', abortForDisconnect)
        request.raw?.off('aborted', onRequestAborted)

        // Handle buffered response
        return reply
            .code(response.statusCode)
            .headers(response.headers || {})
            .type(response.contentType)
            .send(response.data)
    }

    private safeProxyPathPrefix(value: string | string[] | undefined): string | undefined {
        const prefix = Array.isArray(value) ? value[0] : value
        if (!prefix || !/^\/[a-zA-Z0-9/_-]*$/.test(prefix) || prefix.includes('..')) return undefined
        return prefix.replace(/\/$/, '') || undefined
    }
}
