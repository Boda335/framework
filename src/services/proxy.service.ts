import { PassThrough, Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { ProxyData, ProxyDiagnosticsEvent, ProxyDiagnosticsObserver } from '../core/types/index.js'
import { OMSSError } from '../core/errors.js'
import { inspectHlsManifest } from '../utils/hls-inspection.js'

export interface ProxyResponse {
    data: Buffer | string
    contentType: string
    statusCode: number
    headers?: Record<string, string>
}

export interface StreamingProxyResponse {
    stream: Readable
    contentType: string
    statusCode: number
    headers: Record<string, string>
}

export interface ProxyRequestOptions { signal?: AbortSignal }

export type ProxyResult = ProxyResponse | StreamingProxyResponse

interface HlsRewriteDiagnostic {
    parentRequestId: string
    resourceRole: NonNullable<ProxyData['resourceRole']>
    parentQueryParameterNames: string[]
    originalQueryParameterNames: string[]
    finalQueryParameterNames: string[]
    childTokenPresent: boolean
    childCastTokenPresent: boolean
    parentTokenReplaced: boolean
    parentTokenInherited: boolean
    parentCastTokenReplaced: boolean
    parentCastTokenInherited: boolean
    parentAuthorizationPresent: boolean
    childAuthorizationPresent: boolean
    inheritanceApplied: boolean
    childAuthorizationPreserved: boolean
    queryChanged: boolean
    fingerprints: { parentQuery: string; originalChildQuery: string; finalQuery: string }
}

interface AuthInheritanceResult {
    url: string
    parentAuthorizationPresent: boolean
    childAuthorizationPresent: boolean
    inheritanceApplied: boolean
    childAuthorizationPreserved: boolean
}

type ProxyDiagnosticCode = string

interface ProxyDiagnosticInput {
    code: ProxyDiagnosticCode
    eventName?: string
    requestId: string
    proxyData: ProxyData
    startedAt: number
    failureOrigin: string
    method?: string
    diagnosis: string
    evidence: string[]
    possibleCauses?: string[]
    additionalInvestigation?: string
    status?: number
    contentType?: string | null
    responseSize?: number | null
    finalHostname?: string | null
    redirected?: boolean
    redirectChain?: string
    upstreamHeaders?: Record<string, string>
    bodyPreview?: string
    error?: unknown
    timeoutMs?: number | null
    authorizationContext?: ProxyData['authorizationContext']
}

function controllerReason(error: unknown): string | null {
    if (!error) return null
    if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 500)
    return String(error).slice(0, 500)
}

export function isStreamingResponse(response: ProxyResult): response is StreamingProxyResponse {
    return 'stream' in response && true
}

export class ProxyService {
    private isProd: boolean = process.env.NODE_ENV === 'production'
    private streamPatterns: RegExp[]
    private diagnosticsObserver?: ProxyDiagnosticsObserver
    private readonly diagnosticHmacSecrets = new Map<string, { secret: Buffer; lastUsed: number }>()
    private readonly diagnosedErrors = new WeakSet<Error>()

    constructor(streamPatterns?: RegExp[], diagnosticsObserver?: ProxyDiagnosticsObserver) {
        this.diagnosticsObserver = diagnosticsObserver
        const defaultPatterns: RegExp[] = [/\.mp4($|\?)/, /\.mkv($|\?)/, /\.webm($|\?)/, /\.avi($|\?)/, /\.mov($|\?)/]

        const patterns = streamPatterns ? [...streamPatterns, ...defaultPatterns] : [...defaultPatterns]

        this.streamPatterns = patterns
            .map((pattern) => {
                try {
                    return new RegExp(pattern, 'i')
                } catch (error) {
                    console.warn(`[ProxyService] Invalid regex pattern: ${pattern}`, error)
                    return null
                }
            })
            .filter((pattern): pattern is RegExp => pattern !== null)
    }

    /**
     * Proxy a request to an upstream provider
     * Returns either buffered response or streaming response based on file type
     */
    async proxyRequest(encodedData: string, options: ProxyRequestOptions = {}): Promise<ProxyResult> {
        const proxyData = ProxyService.decodeProxyData(encodedData)
        const requestId = /^[A-Za-z0-9._:-]{1,128}$/.test(proxyData.proxyRequestId ?? '') ? proxyData.proxyRequestId! : randomUUID()
        const startedAt = Date.now()
        await this.emit(proxyData, 'request.started', {
            requestId, parentRequestId: proxyData.parentRequestId ?? null,
            ...this.safeUrlInfo(proxyData.url), resourceType: proxyData.resourceType ?? 'unknown',
            resourceRole: proxyData.resourceRole ?? 'unknown',
            ...this.debugQueryFingerprint(proxyData.playbackSessionId, proxyData.url, 'finalQuery'),
        })

        try {
            if (this.shouldStream(proxyData.url) || proxyData.resourceType === 'media segment' || proxyData.resourceType === 'initialization segment') {
                return await this.handleStreamingRequest(proxyData, requestId, startedAt, options.signal)
            }

            return await this.handleBufferedRequest(proxyData, requestId, startedAt, options.signal)
        } catch (error) {
            const streaming = this.shouldStream(proxyData.url) || proxyData.resourceType === 'media segment' || proxyData.resourceType === 'initialization segment'
            const configuredTimeoutMs = streaming ? this.timeoutForHeaders(proxyData) : 30000
            const err = error instanceof Error ? error : new Error(String(error))
            if (!this.diagnosedErrors.has(err)) {
                const classification = this.classifyTransportError(error, options.signal)
                const details = {
                    requestId, sessionId: proxyData.playbackSessionId ?? null,
                    resourceType: proxyData.resourceType ?? 'unknown', resourceRole: proxyData.resourceRole ?? 'unknown',
                    upstreamUrl: this.safeUrlInfo(proxyData.url), failureOrigin: classification.origin.toLowerCase(),
                    failureType: classification.code, timeoutMs: classification.code === 'UPSTREAM_TIMEOUT' ? configuredTimeoutMs : null,
                    configuredTimeoutMs, clientDisconnected: classification.code === 'CLIENT_DISCONNECT',
                    abortReason: controllerReason(options.signal?.reason ?? error), streamState: 'awaiting-response-headers',
                    bytesTransferred: 0, errorName: err.name, errorMessage: this.redactDiagnosticText(err.message),
                    errorStack: this.redactDiagnosticText(err.stack ?? '').slice(0, 4000), intentionalDestruction: classification.code === 'CLIENT_DISCONNECT',
                }
                const message = this.transportDiagnosis(classification.code, error)
                await this.logDiagnostic({
                    code: classification.code, requestId, proxyData, startedAt, failureOrigin: classification.origin,
                    diagnosis: message.diagnosis, evidence: message.evidence, possibleCauses: message.possibleCauses,
                    additionalInvestigation: message.additionalInvestigation, error,
                    timeoutMs: classification.code === 'UPSTREAM_TIMEOUT' ? configuredTimeoutMs : null,
                }, details)
            } else {
                this.diagnosedErrors.delete(err)
            }
            // Preserve external OMSSError behavior that callers see
            if (error instanceof OMSSError) {
                throw error
            }

            throw new OMSSError('INTERNAL_ERROR', 'Failed to proxy upstream request', 500)
        }
    }

    private async emit(proxyData: ProxyData, event: string, details: Record<string, unknown>): Promise<void> {
        if (!proxyData.playbackSessionId || !this.diagnosticsObserver) return
        const record: ProxyDiagnosticsEvent = { playbackSessionId: proxyData.playbackSessionId, channel: 'proxy', event, details }
        try { await this.diagnosticsObserver.record(record) } catch { /* Diagnostics must not affect proxy behavior. */ }
    }

    private safeUrlInfo(value: string): { hostname: string | null; pathname: string | null } {
        try { const url = new URL(value); return { hostname: url.hostname, pathname: this.safePath(url.pathname) } }
        catch { return { hostname: null, pathname: null } }
    }

    private safePath(pathname: string): string {
        let redactNext = false
        return pathname.split('/').map(segment => {
            let decoded = segment
            try { decoded = decodeURIComponent(segment) } catch { /* Keep the encoded segment. */ }
            if (redactNext) { redactNext = false; return '[redacted]' }
            if (/^(?:token|api[_-]?token|api[_-]?key|key|sig|signature|auth|vs)$/i.test(decoded)) { redactNext = true; return '[redacted]' }
            if (/^eyJ[A-Za-z0-9_-]{12,}\./.test(decoded) || decoded.length > 96 || /^[A-Za-z0-9_-]{40,}$/.test(decoded)) return '[redacted]'
            return segment
        }).join('/')
    }

    private classifyTransportError(error: unknown, signal?: AbortSignal): { code: ProxyDiagnosticCode; origin: string } {
        const text = this.errorChainText(error).toLowerCase()
        if (signal?.aborted && !(signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError')) return { code: 'CLIENT_DISCONNECT', origin: 'DOWNSTREAM' }
        if (/timeouterror|timed out|timeout/.test(text)) return { code: 'UPSTREAM_TIMEOUT', origin: 'UPSTREAM' }
        if (/redirect/.test(text) && /exceed|fail|error|limit/.test(text)) return { code: 'REDIRECT_FAILURE', origin: 'UPSTREAM' }
        if (/enotfound|eai_again|enodata|dns/.test(text)) return { code: 'NETWORK_DNS_ERROR', origin: 'NETWORK' }
        if (/err_tls|err_ssl|certificate|cert_|self.signed|tls|ssl/.test(text)) return { code: 'TLS_ERROR', origin: 'NETWORK' }
        return { code: 'NETWORK_ERROR', origin: 'NETWORK' }
    }

    private errorChainText(error: unknown): string {
        const parts: string[] = []
        let current: unknown = error
        for (let depth = 0; current && depth < 5; depth++) {
            if (current instanceof Error) {
                parts.push(current.name, current.message)
                const cause = (current as Error & { cause?: unknown }).cause
                if (cause && typeof cause === 'object' && 'code' in cause) parts.push(String((cause as { code: unknown }).code))
                current = cause
            } else break
        }
        return parts.join(' ')
    }

    private transportDiagnosis(code: ProxyDiagnosticCode, error: unknown): { diagnosis: string; evidence: string[]; possibleCauses: string[]; additionalInvestigation: string } {
        const evidence = [this.redactDiagnosticText(this.errorChainText(error)).slice(0, 300)]
        if (code === 'UPSTREAM_TIMEOUT') return { diagnosis: 'The upstream request timed out before a usable response was received.', evidence, possibleCauses: ['Slow upstream response', 'Network congestion', 'Provider-side throttling'], additionalInvestigation: 'Compare timeout phase and resource type with upstream latency.' }
        if (code === 'NETWORK_DNS_ERROR') return { diagnosis: 'The upstream hostname could not be resolved.', evidence, possibleCauses: ['DNS lookup failure', 'Temporary resolver outage', 'Invalid upstream hostname'], additionalInvestigation: 'Check resolver results and retry from the same host.' }
        if (code === 'TLS_ERROR') return { diagnosis: 'The TLS connection to the upstream could not be established or validated.', evidence, possibleCauses: ['Certificate validation failure', 'TLS negotiation failure'], additionalInvestigation: 'Inspect certificate and TLS error details for the upstream host.' }
        if (code === 'REDIRECT_FAILURE') return { diagnosis: 'The upstream redirect flow failed before a final response was received.', evidence, possibleCauses: ['Redirect loop or limit', 'Invalid redirect target'], additionalInvestigation: 'Capture redirect locations with secrets removed.' }
        if (code === 'CLIENT_DISCONNECT') return { diagnosis: 'The downstream client disconnected and the upstream request was cancelled.', evidence, possibleCauses: [], additionalInvestigation: 'No upstream retry is indicated unless the client retries.' }
        return { diagnosis: 'The upstream network request failed before a response was received.', evidence, possibleCauses: ['Connection reset', 'Network route failure', 'Upstream connection refusal'], additionalInvestigation: 'Inspect the nested transport error code and retry behavior.' }
    }

    private redactDiagnosticText(value: string): string {
        return value.replace(/https?:\/\/[^\s"'<>]+/gi, raw => {
            try { const url = new URL(raw); return `${url.origin}${this.safePath(url.pathname)}` } catch { return '[redacted-url]' }
        }).replace(/((?:token|api[_-]?key|auth|authorization|signature|sig|key|cookie|secret)=)[^&\s]+/gi, '$1[REDACTED]')
            .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
            .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[JWT_REDACTED]')
            .slice(0, 2000)
    }

    private async emitFailure(proxyData: ProxyData, requestId: string, error: unknown, context: {
        startedAt: number
        origin: 'upstream' | 'downstream'; timeoutMs: number | null; configuredTimeoutMs: number; clientDisconnected: boolean;
        intentional: boolean; bytesTransferred: number; streamState: string; response?: Response;
    }): Promise<void> {
        const err = error instanceof Error ? error : new Error(String(error))
        const classification = context.timeoutMs !== null
            ? { code: 'UPSTREAM_TIMEOUT' as const, origin: 'UPSTREAM' }
            : context.origin === 'downstream'
              ? { code: 'CLIENT_DISCONNECT' as const, origin: 'DOWNSTREAM' }
              : this.classifyTransportError(error)
        const message = this.transportDiagnosis(classification.code, error)
        const response = context.response
        const contentType = response ? this.safeContentType(response.headers.get('content-type')) : null
        const evidence = [...message.evidence]
        if (response) evidence.push(`Upstream status was ${response.status}.`, `Content-Type was ${contentType ?? 'not provided'}.`)
        await this.logDiagnostic({
            code: classification.code, requestId, proxyData, startedAt: context.startedAt,
            failureOrigin: context.origin.toUpperCase(), diagnosis: message.diagnosis, evidence,
            possibleCauses: message.possibleCauses, additionalInvestigation: message.additionalInvestigation, error, timeoutMs: context.timeoutMs,
            status: response?.status, contentType, responseSize: context.bytesTransferred,
            finalHostname: response ? this.safeUrlInfo(response.url || proxyData.url).hostname : null,
            redirected: response?.redirected,
            redirectChain: response?.redirected ? 'automatic follow; intermediate locations are not exposed by fetch' : response ? 'none' : 'not available',
            upstreamHeaders: response ? this.safeUpstreamHeaders(response.headers) : undefined,
        }, {
            requestId, sessionId: proxyData.playbackSessionId ?? null, resourceType: proxyData.resourceType ?? 'unknown', resourceRole: proxyData.resourceRole ?? 'unknown',
            upstreamUrl: this.safeUrlInfo(proxyData.url), failureOrigin: context.origin,
            failureType: classification.code,
            timeoutMs: context.timeoutMs, configuredTimeoutMs: context.configuredTimeoutMs,
            clientDisconnected: context.clientDisconnected,
            abortReason: controllerReason(error), streamState: context.streamState,
            bytesTransferred: context.bytesTransferred, errorName: err.name,
            upstreamStatus: response?.status ?? null, contentType, finalHostname: response ? this.safeUrlInfo(response.url || proxyData.url).hostname : null,
            errorMessage: this.redactDiagnosticText(err.message),
            errorStack: this.redactDiagnosticText(err.stack ?? '').slice(0, 4000), intentionalDestruction: context.intentional,
        })
    }

    private responseClassification(headers: Headers, bytes: Uint8Array, requested: ProxyData['resourceType']): NonNullable<ProxyData['resourceType']> {
        const contentType = (headers.get('content-type') ?? '').toLowerCase()
        const prefix = Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, '').trimStart()
        if (/text\/html|application\/xhtml\+xml/i.test(contentType) || /^<!doctype html|^<html\b/i.test(prefix)) return 'unknown'
        if (prefix.startsWith('#EXTM3U') || /mpegurl/i.test(contentType)) return 'playlist'
        if (/text\/vtt|application\/(?:ttml|subrip)|subtitle/i.test(contentType) || /^WEBVTT(?:\s|$)/i.test(prefix)) return 'subtitle'
        if (requested === 'key') return 'key'
        if (/video\/iso\.segment|initialization/i.test(contentType) || /^\x00\x00\x00.{1}(?:ftyp|styp)/s.test(prefix)) return 'initialization segment'
        if (/^video\/|^audio\/|mp2t|iso\.segment|video\/mp4/i.test(contentType) || bytes[0] === 0x47) return 'media segment'
        const supported = new Set(['playlist', 'media segment', 'initialization segment', 'subtitle', 'key', 'unknown'])
        return requested && supported.has(requested) ? requested : 'unknown'
    }

    private async responseDiagnostics(proxyData: ProxyData, response: Response, requestId: string, startedAt: number, bytes: Uint8Array, transferredBytes = bytes.byteLength): Promise<void> {
        const finalUrl = this.safeUrlInfo(response.url || proxyData.url)
        const responsePrefix = Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, '').trimStart()
        const isHtmlResponse = /text\/html|application\/xhtml\+xml/i.test(response.headers.get('content-type') ?? '') || /^<!doctype html|^<html\b/i.test(responsePrefix)
        await this.emit(proxyData, 'request.completed', {
            requestId, parentRequestId: proxyData.parentRequestId ?? null,
            ...this.safeUrlInfo(proxyData.url), finalUrl,
            status: response.status, contentType: this.safeContentType(response.headers.get('content-type')),
            contentLength: this.safeNumericHeader(response.headers.get('content-length')), contentRange: this.safeContentRange(response.headers.get('content-range')),
            acceptRanges: this.safeAcceptRanges(response.headers.get('accept-ranges')), durationMs: Date.now() - startedAt,
            first16BytesHex: isHtmlResponse || this.responseClassification(response.headers, bytes, proxyData.resourceType) === 'key' ? null : Buffer.from(bytes).subarray(0, 16).toString('hex'), transferredBytes,
            httpSucceeded: response.ok, failureOrigin: response.status >= 400 ? 'upstream' : null,
            redirected: response.redirected, requestHeaders: this.safeRequestHeaderDiagnostics(proxyData.headers),
            resourceRole: proxyData.resourceRole ?? 'unknown',
            requestedResourceType: proxyData.resourceType ?? 'unknown',
            resourceType: this.responseClassification(response.headers, bytes, proxyData.resourceType),
            ...(response.status === 403 ? { upstreamDenialIndicator: this.debugDenialIndicator(bytes) } : {}),
        })
    }

    private debugEnabled(): boolean { return process.env.DEBUG_CAPTURE === 'true' }

    private queryNames(url: string): string[] {
        try {
            return [...new URL(url).searchParams.keys()].slice(0, 64).map(key => /^[A-Za-z0-9_.~-]{1,80}$/.test(key) ? key : '[other]')
        } catch { return [] }
    }

    private hmacFingerprint(sessionId: string, value: string): string | null {
        if (!this.debugEnabled() || !sessionId) return null
        const now = Date.now()
        for (const [id, entry] of this.diagnosticHmacSecrets) if (now - entry.lastUsed > 30 * 60_000) this.diagnosticHmacSecrets.delete(id)
        if (!this.diagnosticHmacSecrets.has(sessionId)) {
            if (this.diagnosticHmacSecrets.size >= 256) {
                const oldest = [...this.diagnosticHmacSecrets.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0]
                if (oldest) this.diagnosticHmacSecrets.delete(oldest[0])
            }
            this.diagnosticHmacSecrets.set(sessionId, { secret: randomBytes(32), lastUsed: now })
        }
        const entry = this.diagnosticHmacSecrets.get(sessionId)!
        entry.lastUsed = now
        return createHmac('sha256', entry.secret).update(value).digest('hex')
    }

    private debugQueryFingerprint(sessionId: string | undefined, url: string, field: 'finalQuery'): Record<string, unknown> {
        if (!this.debugEnabled() || !sessionId) return {}
        let query = ''
        try { query = new URL(url).search } catch { /* Invalid URLs have no diagnostic query. */ }
        return { [field + 'ParameterNames']: this.queryNames(url), [field + 'Fingerprint']: this.hmacFingerprint(sessionId, query) }
    }

    private debugDenialIndicator(bytes: Uint8Array): string | undefined {
        const html = Buffer.from(bytes).subarray(0, 64 * 1024).toString('utf8')
        if (/cf-chl-|__cf_chl_|\/cdn-cgi\/challenge-platform|cf_clearance|just a moment\.\.\./i.test(html)) return 'cloudflare-challenge'
        if (/captcha|bot protection|automated (?:traffic|requests)|verify (?:that )?you are human|browser verification/i.test(html)) return 'bot-protection'
        if (/invalid (?:token|signature)|signature (?:expired|invalid)|token (?:expired|invalid)|unauthorized|authentication required/i.test(html)) return 'authorization-failure'
        if (/access denied|request blocked|you do not have permission/i.test(html)) return 'access-denied'
        return 'unidentified'
    }

    private safeRequestHeaderDiagnostics(headers?: Record<string, string>): Record<string, unknown> {
        const host = (value?: string): string | null => {
            if (!value) return null
            try { return new URL(value).hostname } catch { return null }
        }
        return {
            forwardedHeaderNames: Object.keys(headers ?? {}).map(name => name.toLowerCase()).sort(),
            refererHost: host(headers?.Referer ?? headers?.referer),
            originHost: host(headers?.Origin ?? headers?.origin),
        }
    }

    private safeContentType(value: string | null): string | null {
        return value && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;\s*[a-z0-9!#$&^_.+-]+=[a-z0-9!#$&^_.+-]+)*$/i.test(value) ? value.slice(0, 160) : null
    }

    private safeNumericHeader(value: string | null): string | null { return value && /^\d+$/.test(value) ? value : null }
    private safeContentRange(value: string | null): string | null { return value && /^(?:bytes \d+-\d+\/(?:\d+|\*)|bytes \*\/\d+|none)$/i.test(value) ? value : null }
    private safeAcceptRanges(value: string | null): string | null { return value && /^(?:bytes|none)$/i.test(value.trim()) ? value.trim() : null }

    private safeUpstreamHeaders(headers: Headers): Record<string, string> {
        const result: Record<string, string> = {}
        for (const name of ['server', 'retry-after', 'cf-cache-status', 'cf-ray', 'x-cache', 'via']) {
            const value = headers.get(name)
            if (value && /^[\w .,:;()/_+-]{1,160}$/.test(value)) result[name] = value
        }
        const contentEncoding = headers.get('content-encoding')?.trim().toLowerCase()
        if (contentEncoding && /^(?:identity|gzip|br|deflate|zstd)$/.test(contentEncoding)) result['content-encoding'] = contentEncoding
        const location = headers.get('location')
        if (location) {
            try {
                const parsed = new URL(location)
                result.location = `${parsed.hostname}${this.safePath(parsed.pathname)}`
            } catch { result.location = '[unparseable redirect location]' }
        }
        return result
    }

    private resourceLabel(proxyData: ProxyData): string {
        const role = proxyData.resourceRole
        if (role && role !== 'unknown') return role
        switch (proxyData.resourceType) {
            case 'playlist': return 'playlist (master or media role unknown)'
            case 'media segment': return 'media segment'
            case 'initialization segment': return 'initialization segment'
            case 'subtitle': return 'subtitle'
            case 'key': return 'encryption key'
            default: return 'unknown'
        }
    }

    private diagnosticBodyPreview(bytes: Uint8Array, contentType: string | null, proxyData: ProxyData, marker?: string): string {
        if (proxyData.resourceType === 'key' || proxyData.resourceRole === 'AES key') return '[encryption-key body omitted]'
        const type = (contentType ?? '').toLowerCase()
        const prefix = Buffer.from(bytes).subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart()
        const isHtml = /text\/html|application\/xhtml\+xml/.test(type) || /^<!doctype html|^<html\b/i.test(prefix)
        if (isHtml) return `[HTML response; text omitted${marker ? `; marker=${marker}` : ''}]`
        if (/json/.test(type) || /^[\[{]/.test(prefix)) return '[JSON response; values omitted]'
        if (/text\//.test(type) || /mpegurl|xml|javascript/.test(type)) return '[text response; content omitted]'
        return bytes.byteLength ? '[binary response; payload omitted]' : '[empty response body]'
    }

    /**
     * Extract a bounded, credential-scrubbed summary from an HTML error page.
     * Only a bounded prefix is inspected; the full response body is never retained.
     */
    private htmlDiagnosticPreview(bytes: Uint8Array): string {
        const prefix = Buffer.from(bytes).subarray(0, 8192).toString('utf8').replace(/^\uFEFF/, '')
        const title = (prefix.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] ?? '')
            .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
        const visibleText = prefix
            .replace(/<!--[\s\S]*?-->/g, ' ')
            .replace(/<(script|style|noscript|svg|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
            .replace(/<input\b(?=[^>]*\btype\s*=\s*["']?hidden)[^>]*>/gi, ' ')
            .replace(/<[^>]*>/g, ' ')
            .replace(/&nbsp;|&#160;/gi, ' ')
            .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
            .replace(/&quot;|&#34;/gi, '"').replace(/&#39;|&apos;/gi, "'")
            .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL omitted]')
            .replace(/\b(token|auth|authorization|signature|sig|key|cookie|session|expires?)\b\s*[:=]\s*[^\s,;<>&]+/gi, '$1=[redacted]')
            .replace(/\s+/g, ' ').trim()
        const markers = this.htmlDenialIndicators(prefix)
        const summary = {
            title: this.redactDiagnosticText(title).slice(0, 300) || null,
            visibleText: this.redactDiagnosticText(visibleText).slice(0, 4096),
            markers,
            capturedPrefixBytes: Math.min(bytes.byteLength, 8192),
            prefixHex: Buffer.from(bytes).subarray(0, 64).toString('hex'),
            bodyPersisted: false,
        }
        return JSON.stringify(summary).slice(0, 8192)
    }

    private htmlDenialIndicators(html: string): string[] {
        const checks: Array<[string, RegExp]> = [
            ['cloudflare_challenge', /cf-chl-|challenge-platform|checking your browser/i],
            ['cloudflare_access', /cloudflare access|access\.cloudflare\.com/i],
            ['access_denied', /access denied|request blocked|forbidden/i],
            ['authorization_failure', /invalid (?:token|signature)|unauthori[sz]ed|expired (?:token|signature)/i],
            ['rate_limited', /too many requests|rate limit|http\s*429/i],
            ['geographic_restriction', /not available in your (?:region|country)|geo(?:graphic)? restriction/i],
            ['hotlink_rejection', /hotlink|referer (?:is )?(?:required|invalid|missing)/i],
        ]
        return checks.filter(([, pattern]) => pattern.test(html)).map(([name]) => name)
    }

    private async logDiagnostic(input: ProxyDiagnosticInput, eventDetails: Record<string, unknown> = {}): Promise<void> {
        const urlInfo = this.safeUrlInfo(input.proxyData.url)
        const providerName = input.proxyData.providerName && /^[\w .-]{1,64}$/.test(input.proxyData.providerName)
            ? input.proxyData.providerName : null
        const authorization = input.authorizationContext ?? input.proxyData.authorizationContext
        const diagnostic = {
            code: input.code,
            requestId: input.requestId,
            sessionId: input.proxyData.playbackSessionId ?? null,
            parentRequestId: input.proxyData.parentRequestId ?? null,
            provider: providerName,
            method: input.method ?? 'GET',
            resource: this.resourceLabel(input.proxyData),
            resourceType: input.proxyData.resourceType ?? 'unknown',
            resourceRole: input.proxyData.resourceRole ?? 'unknown',
            upstreamHostname: urlInfo.hostname,
            upstreamPath: urlInfo.pathname,
            requestDurationMs: Date.now() - input.startedAt,
            failureOrigin: input.failureOrigin,
            upstreamStatus: input.failureOrigin === 'UPSTREAM' || input.failureOrigin === 'RESPONSE_VALIDATION' ? input.status ?? null : null,
            localStatus: input.failureOrigin === 'LOCAL_PROXY' ? input.status ?? null : null,
            contentType: input.contentType ?? null,
            responseSizeBytes: input.responseSize ?? null,
            redirected: input.redirected ?? null,
            finalHostname: input.finalHostname ?? null,
            redirectChain: input.redirectChain ?? 'not available',
            upstreamHeaders: input.upstreamHeaders ?? {},
            authorization: authorization ? {
                parentAuthorizationPresent: authorization.parentAuthorizationPresent,
                childAuthorizationPresent: authorization.childAuthorizationPresent,
                inheritanceApplied: authorization.inheritanceApplied,
                childAuthorizationPreserved: authorization.childAuthorizationPreserved,
            } : { available: false },
            responsePreview: input.bodyPreview ?? null,
            diagnosis: input.diagnosis,
            evidence: input.evidence,
            possibleCauses: input.possibleCauses ?? [],
            additionalInvestigation: input.additionalInvestigation ?? null,
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
            ...(input.error ? {
                errorName: input.error instanceof Error ? input.error.name : 'Error',
                errorMessage: this.redactDiagnosticText(input.error instanceof Error ? input.error.message : String(input.error)),
            } : {}),
        }
        console.error(`[ProxyDiagnostic] ${JSON.stringify(diagnostic)}`)
        await this.emit(input.proxyData, input.eventName ?? 'request.failed', { ...diagnostic, ...eventDetails })
    }

    private async reportHttpFailure(proxyData: ProxyData, response: Response, requestId: string, startedAt: number, bytes: Uint8Array): Promise<void> {
        const status = response.status
        const contentType = this.safeContentType(response.headers.get('content-type'))
        const marker = status === 403 ? this.debugDenialIndicator(bytes) : undefined
        const isHtml = /text\/html|application\/xhtml\+xml/i.test(contentType ?? '')
        const expectedPlaylist = proxyData.resourceRole?.includes('playlist') || proxyData.resourceRole === 'master playlist' || proxyData.resourceType === 'playlist'
        let diagnosis = `Upstream returned HTTP ${status}.`
        const evidence = [`Upstream status was ${status}.`, `Content-Type was ${contentType ?? 'not provided'}.`]
        const possibleCauses: string[] = []
        if (expectedPlaylist && isHtml) {
            diagnosis += ' The response is HTML rather than an HLS playlist.'
            evidence.push('The response content type is HTML; an HLS playlist was expected.')
        }
        if (marker && marker !== 'unidentified') evidence.push(`Allowlisted response marker: ${marker}.`)
        if (status === 403) {
            diagnosis += marker && marker !== 'unidentified' ? ` The response contains a ${marker} marker.` : ' The denial reason is unknown from the available evidence.'
            possibleCauses.push('Authorization rejection', 'Origin or Referer policy', 'Rate limiting', 'Other upstream access rule')
        } else if (status === 404) {
            diagnosis += ' The requested resource was not found upstream.'
        } else if (status >= 500) {
            diagnosis += ' The upstream server returned an error response.'
            possibleCauses.push('Upstream service failure', 'Transient provider or CDN failure')
        }
        await this.logDiagnostic({
            code: status === 403 ? 'UPSTREAM_403' : status === 404 ? 'UPSTREAM_404' : status >= 500 ? 'UPSTREAM_5XX' : 'UPSTREAM_HTTP_ERROR',
            requestId, proxyData, startedAt, failureOrigin: 'UPSTREAM', diagnosis, evidence, possibleCauses,
            additionalInvestigation: status === 403 && (!marker || marker === 'unidentified') ? 'Diagnosis: Unknown. Compare the exact resource authorization context and upstream policy evidence; do not infer an expired token from status alone.' : undefined,
            status, contentType, responseSize: bytes.byteLength || this.safeLength(response.headers.get('content-length')),
            finalHostname: this.safeUrlInfo(response.url || proxyData.url).hostname, redirected: response.redirected,
            redirectChain: response.redirected ? 'automatic follow; intermediate locations are not exposed by fetch' : 'none',
            upstreamHeaders: this.safeUpstreamHeaders(response.headers),
            bodyPreview: this.diagnosticBodyPreview(bytes, contentType, proxyData, marker),
        }, {
            requestId, parentRequestId: proxyData.parentRequestId ?? null,
            status, contentType, responseSizeBytes: bytes.byteLength || this.safeLength(response.headers.get('content-length')),
            failureOrigin: 'upstream', failureType: 'http-status',
        })
    }

    private safeLength(value: string | null): number | null {
        const number = value && /^\d+$/.test(value) ? Number(value) : NaN
        return Number.isSafeInteger(number) ? number : null
    }

    private async reportPlaylistValidationFailure(proxyData: ProxyData, response: Response, requestId: string, startedAt: number, bytes: Uint8Array): Promise<void> {
        const contentType = this.safeContentType(response.headers.get('content-type'))
        const finalUrl = this.safeUrlInfo(response.url || proxyData.url)
        await this.logDiagnostic({
            code: 'RESPONSE_VALIDATION_FAILURE', requestId, proxyData, startedAt, failureOrigin: 'RESPONSE_VALIDATION',
            diagnosis: 'The upstream request returned a successful HTTP status, but the response is not a valid HLS playlist.',
            evidence: [`HTTP status was ${response.status}.`, `Content-Type was ${contentType ?? 'not provided'}.`, 'The response body did not contain the #EXTM3U signature.'],
            possibleCauses: ['HTML or error content returned with HTTP 200', 'Non-HLS content at the requested playlist URL'],
            additionalInvestigation: 'Inspect upstream response classification and the requested resource role.',
            status: response.status, contentType, responseSize: bytes.byteLength, finalHostname: finalUrl.hostname,
            redirected: response.redirected, redirectChain: response.redirected ? 'automatic follow; intermediate locations are not exposed by fetch' : 'none',
            upstreamHeaders: this.safeUpstreamHeaders(response.headers),
            bodyPreview: this.diagnosticBodyPreview(bytes, contentType, proxyData),
        }, { requestId, status: response.status, failureOrigin: 'response-validation' })
    }

    private async reportHtmlPayloadValidationFailure(proxyData: ProxyData, response: Response, requestId: string, startedAt: number, bytes: Uint8Array, bytesObserved: number, complete: boolean): Promise<void> {
        const contentType = this.safeContentType(response.headers.get('content-type'))
        const finalUrl = this.safeUrlInfo(response.url || proxyData.url)
        await this.logDiagnostic({
            code: 'RESPONSE_VALIDATION_FAILURE', requestId, proxyData, startedAt, failureOrigin: 'RESPONSE_VALIDATION',
            diagnosis: 'The upstream returned an HTML response for a media, key, or subtitle resource.',
            evidence: [`HTTP status was ${response.status}.`, `Content-Type was ${contentType ?? 'not provided'}.`, `Observed ${bytesObserved} response bytes${complete ? ' before completion' : ' while streaming'}.`, 'The resource role expects a media payload rather than an HTML document.'],
            possibleCauses: ['Upstream error page returned with HTTP 200', 'Resource URL resolved to an HTML document', 'Provider-specific payload format requires further validation'],
            additionalInvestigation: 'Confirm the payload signature or provider playback format before treating this response as playable media.',
            status: response.status, contentType, responseSize: this.safeLength(response.headers.get('content-length')) ?? (complete ? bytesObserved : null),
            finalHostname: finalUrl.hostname, redirected: response.redirected,
            redirectChain: response.redirected ? 'automatic follow; intermediate locations are not exposed by fetch' : 'none',
            upstreamHeaders: this.safeUpstreamHeaders(response.headers),
            bodyPreview: this.isProd ? this.diagnosticBodyPreview(bytes, contentType, proxyData) : this.htmlDiagnosticPreview(bytes),
        }, { requestId, status: response.status, responseBytesObserved: bytesObserved, responseBodyComplete: complete, failureOrigin: 'response-validation' })
    }

    private async reportContentTypeMismatch(proxyData: ProxyData, response: Response, requestId: string, startedAt: number, bytes: Uint8Array, bytesObserved: number): Promise<void> {
        const contentType = this.safeContentType(response.headers.get('content-type'))
        const opaqueBinary = !this.isTextLike(bytes)
        const preview = JSON.stringify({
            classification: opaqueBinary ? 'opaque-binary' : 'text-not-html',
            first64Hex: Buffer.from(bytes).subarray(0, 64).toString('hex'),
            capturedPrefixBytes: Math.min(bytes.byteLength, 8192),
            bodyPersisted: false,
        })
        await this.logDiagnostic({
            code: 'UPSTREAM_CONTENT_TYPE_MISMATCH', eventName: 'response.content_type_mismatch', requestId, proxyData, startedAt, failureOrigin: 'UPSTREAM',
            diagnosis: 'The upstream labeled a non-HTML payload as text/html; the response bytes do not contain an HTML document signature.',
            evidence: [`HTTP status was ${response.status}.`, `Content-Type was ${contentType ?? 'not provided'}.`, `Observed ${bytesObserved} response bytes through completion.`, `The bounded prefix classified as ${opaqueBinary ? 'opaque binary' : 'text without an HTML document signature'}.`],
            possibleCauses: ['Upstream MIME type does not match the payload', 'Encrypted or otherwise opaque media bytes served from a path with an HTML suffix'],
            status: response.status, contentType, responseSize: this.safeLength(response.headers.get('content-length')) ?? bytesObserved,
            finalHostname: this.safeUrlInfo(response.url || proxyData.url).hostname, redirected: response.redirected,
            redirectChain: response.redirected ? 'automatic follow; intermediate locations are not exposed by fetch' : 'none',
            upstreamHeaders: this.safeUpstreamHeaders(response.headers), bodyPreview: preview,
        }, { requestId, status: response.status, responseBytesObserved: bytesObserved, responseBodyComplete: true, payloadClassification: opaqueBinary ? 'opaque-binary' : 'text-not-html', failureOrigin: 'upstream' })
    }

    private isTextLike(bytes: Uint8Array): boolean {
        if (!bytes.byteLength) return false
        const sample = Buffer.from(bytes).subarray(0, Math.min(bytes.byteLength, 512))
        let textBytes = 0
        for (const byte of sample) if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte <= 126) || byte >= 0xc2) textBytes++
        return textBytes / sample.byteLength >= 0.9
    }

    private hasHtmlSignature(bytes: Uint8Array): boolean {
        const prefix = Buffer.from(bytes).subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart()
        return /^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(prefix)
    }

    private expectsNonHtmlPayload(proxyData: ProxyData): boolean {
        return ['media segment', 'initialization segment', 'subtitle', 'key'].includes(proxyData.resourceType ?? '') ||
            Boolean(proxyData.resourceRole?.endsWith('segment') || proxyData.resourceRole === 'AES key' || proxyData.resourceRole === 'initialization map')
    }

    private isHtmlResponse(response: Response, bytes: Uint8Array = new Uint8Array()): boolean {
        if (bytes.byteLength) return this.hasHtmlSignature(bytes)
        const type = response.headers.get('content-type') ?? ''
        return /text\/html|application\/xhtml\+xml/i.test(type)
    }

    public async reportLocalRejection(requestId: string, proxyData: ProxyData | undefined, method: string, reason: string, status: number): Promise<void> {
        const data = proxyData ?? { url: 'http://local.invalid/unknown', resourceType: 'unknown' as const }
        await this.logDiagnostic({
            code: `LOCAL_${status}`, requestId, proxyData: data, startedAt: Date.now(), failureOrigin: 'LOCAL_PROXY', method,
            diagnosis: `The proxy rejected the request locally with HTTP ${status}.`, evidence: [reason],
            possibleCauses: [], additionalInvestigation: 'Correct the local proxy request parameters and retry.', status,
        }, { requestId, failureOrigin: 'local', method, failureType: 'local-rejection' })
    }
/**
 * Propagate stream authentication from the parent playlist
 * to child playlists, segments and encryption keys.
 */
private inheritStreamAuth(
  parentUrl: string,
  childUrl: string,
  providerName?: string,
): AuthInheritanceResult {
  try {
    const parent = new URL(parentUrl);
    const child = new URL(childUrl);

    const authParams = ['token', 'cast_token'];
    const parentAuthorizationPresent = authParams.some(key => parent.searchParams.has(key));
    const childAuthorizationPresent = authParams.some(key => child.searchParams.has(key));
    const additions: Array<[string, string]> = [];
    const vixSrcPreserveChildAuth = providerName?.toLowerCase().replace(/[^a-z0-9]/g, '') === 'vixsrc';
    let childAuthorizationPreserved = childAuthorizationPresent;

    if (!vixSrcPreserveChildAuth) {
      let inheritanceApplied = false;
      let replacedChildAuthorization = false;
      for (const key of authParams) {
        const value = parent.searchParams.get(key);
        if (!value) continue;
        const existing = child.searchParams.getAll(key);
        if (existing.some(item => item !== value)) replacedChildAuthorization = true;
        child.searchParams.set(key, value)
        inheritanceApplied = true;
      }
      return {
        url: inheritanceApplied ? child.toString() : childUrl,
        parentAuthorizationPresent,
        childAuthorizationPresent,
        inheritanceApplied,
        childAuthorizationPreserved: !replacedChildAuthorization && childAuthorizationPresent,
      }
    }

    for (const key of authParams) {
      const value = parent.searchParams.getAll(key).find(Boolean);
      const childHasKey = child.searchParams.has(key);
      if (!value) continue;
      // VixSrc signs child resources independently. Keep any child credential.
      if (childHasKey) continue;
      additions.push([key, value]);
    }

    // Return the original spelling byte-for-byte when no inheritance is needed.
    // When appending credentials, preserve the child's existing query string and
    // append only the missing fields instead of serializing/reordering it.
    let url = childUrl;
    if (additions.length) {
      const hashIndex = childUrl.indexOf('#');
      const withoutHash = hashIndex >= 0 ? childUrl.slice(0, hashIndex) : childUrl;
      const fragment = hashIndex >= 0 ? childUrl.slice(hashIndex) : '';
      const separator = !withoutHash.includes('?') ? '?' : /[?&]$/.test(withoutHash) ? '' : '&';
      const suffix = additions.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
      url = `${withoutHash}${separator}${suffix}${fragment}`;
    }
    return {
      url,
      parentAuthorizationPresent,
      childAuthorizationPresent,
      inheritanceApplied: additions.length > 0,
      childAuthorizationPreserved,
    };
  } catch {
    return { url: childUrl, parentAuthorizationPresent: false, childAuthorizationPresent: false, inheritanceApplied: false, childAuthorizationPreserved: false }
  }
}
    /**
     * Determine if a URL should be streamed based on file type
     */
    private shouldStream(url: string): boolean {
        return this.streamPatterns.some((pattern) => pattern.test(url))
    }

    /**
     * Fetch helper with timeout
     */
    private async fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 30000, clientSignal?: AbortSignal): Promise<Response> {
        const timeoutSignal = AbortSignal.timeout(timeoutMs)
        const signal = clientSignal ? AbortSignal.any([timeoutSignal, clientSignal]) : timeoutSignal
        return fetch(url, { ...init, signal, redirect: 'follow' })
    }

    private timeoutForHeaders(proxyData: ProxyData): number {
        const envMs = Number(process.env.PROXY_HEADER_TIMEOUT_MS)
        if (Number.isFinite(envMs) && envMs >= 1000) return envMs
        return proxyData.resourceType === 'playlist' || proxyData.resourceType === 'subtitle' ? 15000 : 20000
    }

    private idleTimeout(proxyData: ProxyData): number {
        const envMs = Number(process.env.PROXY_STREAM_IDLE_TIMEOUT_MS)
        if (Number.isFinite(envMs) && envMs >= 1000) return envMs
        return proxyData.resourceType === 'playlist' || proxyData.resourceType === 'subtitle' ? 20000 : 45000
    }

    /**
     * Handle streaming request for large files
     */
    private async handleStreamingRequest(proxyData: ProxyData, requestId: string, startedAt: number, clientSignal?: AbortSignal): Promise<StreamingProxyResponse> {
        const rangeHeader = proxyData.headers?.['range'] ?? proxyData.headers?.['Range']

        const headers: Record<string, string> = {
            ...(proxyData.headers ?? {}),
            ...(rangeHeader ? { Range: rangeHeader } : {}),
        }

        const controller = new AbortController()
        const headerTimeoutMs = this.timeoutForHeaders(proxyData)
        const headerTimer = setTimeout(() => controller.abort(new DOMException('Upstream response headers timed out', 'TimeoutError')), headerTimeoutMs)
        const onClientAbort = () => controller.abort(clientSignal?.reason ?? new DOMException('Client disconnected', 'AbortError'))
        if (clientSignal?.aborted) onClientAbort()
        else clientSignal?.addEventListener('abort', onClientAbort, { once: true })
        let response: Response
        try {
            response = await fetch(proxyData.url, { method: 'GET', headers, signal: controller.signal, redirect: 'follow' })
        } catch (error) {
            clearTimeout(headerTimer)
            clientSignal?.removeEventListener('abort', onClientAbort)
            throw error
        }
        clearTimeout(headerTimer)

        if (response.status >= 500) {
            clientSignal?.removeEventListener('abort', onClientAbort)
            await response.body?.cancel().catch(() => {
                if (!this.isProd) console.warn('[ProxyService] Could not cancel rejected upstream response body')
            })
            await this.responseDiagnostics(proxyData, response, requestId, startedAt, new Uint8Array())
            await this.reportHttpFailure(proxyData, response, requestId, startedAt, new Uint8Array())
            const error = new OMSSError('INTERNAL_ERROR', `Upstream returned ${response.status}`, response.status)
            this.diagnosedErrors.add(error)
            throw error
        }

        if (!response.body) {
            clientSignal?.removeEventListener('abort', onClientAbort)
            await this.responseDiagnostics(proxyData, response, requestId, startedAt, new Uint8Array())
            const error = new OMSSError('INTERNAL_ERROR', 'Upstream returned empty body for streaming request', 502)
            await this.logDiagnostic({
                code: 'RESPONSE_VALIDATION_FAILURE', requestId, proxyData, startedAt, failureOrigin: 'RESPONSE_VALIDATION',
                diagnosis: 'The upstream returned response headers but no response body for a streaming resource.',
                evidence: [`HTTP status was ${response.status}.`, 'The response body was absent.'], possibleCauses: ['Upstream closed the response without a body'],
                status: response.status, contentType: this.safeContentType(response.headers.get('content-type')),
                responseSize: 0, finalHostname: this.safeUrlInfo(response.url || proxyData.url).hostname, redirected: response.redirected,
                redirectChain: response.redirected ? 'automatic follow; intermediate locations are not exposed by fetch' : 'none', upstreamHeaders: this.safeUpstreamHeaders(response.headers),
            }, { requestId, status: response.status, failureOrigin: 'response-validation' })
            this.diagnosedErrors.add(error)
            throw error
        }

        const source = Readable.fromWeb(response.body as unknown as ReadableStream<Uint8Array>)
        let firstBytes = Buffer.alloc(0)
        let byteCount = 0
        let htmlPrefix = Buffer.alloc(0)
        let htmlDiagnosticReported = false
        const inspectHtml = response.ok && this.expectsNonHtmlPayload(proxyData) &&
            /text\/html|application\/xhtml\+xml/i.test(response.headers.get('content-type') ?? '')
        let contentType = response.headers.get('content-type') ?? this.getMimeType(proxyData.url)
        let resolvePrefixInspection!: () => void
        const prefixInspection = new Promise<void>(resolve => { resolvePrefixInspection = resolve })
        let prefixInspectionResolved = false
        const resolveInspection = () => {
            if (prefixInspectionResolved) return
            prefixInspectionResolved = true
            resolvePrefixInspection()
        }
        const reportCapturedHtml = (complete: boolean) => {
            if (!inspectHtml || htmlDiagnosticReported || htmlPrefix.byteLength === 0 || !this.hasHtmlSignature(htmlPrefix)) return
            htmlDiagnosticReported = true
            void this.reportHtmlPayloadValidationFailure(proxyData, response, requestId, startedAt, htmlPrefix, byteCount, complete)
                .catch(error => { if (!this.isProd) console.warn('[ProxyService] HTML response diagnostics failed', error instanceof Error ? error.message : 'unknown error') })
        }
        const proxyDataForEvent = proxyData
        let streamCompleted = false
        let streamState = 'streaming'
        const idleTimeoutMs = this.idleTimeout(proxyData)
        let idleTimer: ReturnType<typeof setTimeout>
        const resetIdleTimer = () => {
            clearTimeout(idleTimer)
            idleTimer = setTimeout(() => controller.abort(new DOMException('Upstream stream idle timeout', 'TimeoutError')), idleTimeoutMs)
        }
        const suspendIdleTimer = () => clearTimeout(idleTimer)
        const proxyService = this
        const transform = new Transform({
            transform(chunk: Buffer | string, _encoding, callback) {
                const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
                byteCount += bytes.byteLength
                if (firstBytes.byteLength < 16) firstBytes = Buffer.concat([firstBytes, bytes.subarray(0, 16 - firstBytes.byteLength)])
                if (inspectHtml && htmlPrefix.byteLength < 8192) {
                    htmlPrefix = Buffer.concat([htmlPrefix, bytes.subarray(0, 8192 - htmlPrefix.byteLength)])
                    if (proxyService.hasHtmlSignature(htmlPrefix) && htmlPrefix.byteLength === 8192) {
                        reportCapturedHtml(false)
                        resolveInspection()
                    } else if (!proxyService.hasHtmlSignature(htmlPrefix) && htmlPrefix.byteLength >= 512) {
                        if (!proxyService.isTextLike(htmlPrefix)) contentType = 'application/octet-stream'
                        resolveInspection()
                    }
                }
                resetIdleTimer()
                callback(null, bytes)
            },
            flush: callback => {
                reportCapturedHtml(true)
                if (inspectHtml && !prefixInspectionResolved && htmlPrefix.byteLength > 0) {
                    if (this.hasHtmlSignature(htmlPrefix)) reportCapturedHtml(true)
                    else if (!this.isTextLike(htmlPrefix)) contentType = 'application/octet-stream'
                    resolveInspection()
                } else if (inspectHtml && !prefixInspectionResolved) resolveInspection()
                if (inspectHtml && !htmlDiagnosticReported && htmlPrefix.byteLength > 0) {
                    if (!this.hasHtmlSignature(htmlPrefix)) {
                        htmlDiagnosticReported = true
                        void this.reportContentTypeMismatch(proxyDataForEvent, response, requestId, startedAt, htmlPrefix, byteCount)
                            .catch(error => { if (!this.isProd) console.warn('[ProxyService] Content-type mismatch diagnostics failed', error instanceof Error ? error.message : 'unknown error') })
                    }
                }
                streamCompleted = true
                streamState = 'completed'
                clearTimeout(idleTimer)
                void this.responseDiagnostics(proxyDataForEvent, response, requestId, startedAt, firstBytes, byteCount)
                    .then(() => this.emit(proxyDataForEvent, 'resource.downloaded', { requestId, transferredBytes: byteCount, durationMs: Date.now() - startedAt }))
                    .catch(() => { if (!this.isProd) console.warn('[ProxyService] Stream completion diagnostics failed') })
                callback()
            },
        })
        const output = new PassThrough()
        let failureRecorded = false
        const cleanUp = () => {
            clearTimeout(idleTimer)
            source.off('pause', suspendIdleTimer)
            source.off('resume', resetIdleTimer)
            clientSignal?.removeEventListener('abort', onClientAbort)
        }
        // A downstream slow reader creates backpressure; don't call that an upstream stall.
        source.on('pause', suspendIdleTimer)
        source.on('resume', resetIdleTimer)
        output.on('close', () => {
            if (!streamCompleted && streamState !== 'failed' && !controller.signal.aborted) {
                streamState = 'downstream-closed'
                const disconnect = new DOMException('Downstream client disconnected', 'AbortError')
                controller.abort(disconnect)
                if (!failureRecorded) {
                    failureRecorded = true
                    void this.emitFailure(proxyDataForEvent, requestId, disconnect, {
                        startedAt, response,
                        origin: 'downstream', timeoutMs: null, configuredTimeoutMs: idleTimeoutMs,
                        clientDisconnected: true, intentional: true, bytesTransferred: byteCount, streamState,
                    })
                }
            }
            cleanUp()
        })
        output.on('error', error => {
            const priorState = streamState
            streamState = 'failed'
            cleanUp()
            if (failureRecorded) return
            failureRecorded = true
            void this.emitFailure(proxyDataForEvent, requestId, error, {
                startedAt, response,
                origin: clientSignal?.aborted || priorState === 'downstream-closed' ? 'downstream' : 'upstream',
                timeoutMs: controller.signal.reason instanceof DOMException && controller.signal.reason.name === 'TimeoutError' ? idleTimeoutMs : null,
                configuredTimeoutMs: idleTimeoutMs, clientDisconnected: Boolean(clientSignal?.aborted || priorState === 'downstream-closed'), intentional: Boolean(clientSignal?.aborted),
                bytesTransferred: byteCount, streamState,
            })
        })
        void pipeline(source, transform, output, { signal: controller.signal }).then(() => {
            streamCompleted = true
            streamState = 'completed'
            cleanUp()
        }).catch(error => {
            resolveInspection()
            streamState = clientSignal?.aborted ? 'downstream-aborted' : 'upstream-failed'
            if (output.destroyed && !output.readableEnded) return
            output.destroy(error)
        })

        if (inspectHtml) {
            resetIdleTimer()
            await prefixInspection
            if (this.hasHtmlSignature(htmlPrefix)) {
                const error = new OMSSError('INTERNAL_ERROR', 'Upstream returned an HTML document for a media resource', 502)
                this.diagnosedErrors.add(error)
                controller.abort(new DOMException('Rejected upstream HTML payload', 'AbortError'))
                cleanUp()
                output.destroy()
                throw error
            }
        }

        const headersOut: Record<string, string> = {
            'Content-Disposition': 'inline; filename="stream"',
            'Cache-Control': response.headers.get('cache-control') ?? 'public, max-age=7200',
            'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length, Content-Range, Last-Modified, ETag',
        }

        const acceptRanges = response.headers.get('accept-ranges') ?? response.headers.get('accept-range')
        if (acceptRanges) {
            headersOut['Accept-Ranges'] = acceptRanges || 'bytes'
        }

        const contentLength = response.headers.get('content-length')
        if (contentLength) {
            headersOut['Content-Length'] = contentLength
        }
        const contentRange = response.headers.get('content-range')
        if (contentRange) {
            headersOut['Content-Range'] = contentRange
        }
        const lastModified = response.headers.get('last-modified')
        if (lastModified) {
            headersOut['Last-Modified'] = lastModified
        }
        const etag = response.headers.get('etag')
        if (etag) {
            headersOut['ETag'] = etag
        }

        await this.emit(proxyData, 'upstream.response', {
            requestId, ...this.safeUrlInfo(proxyData.url), finalUrl: this.safeUrlInfo(response.url || proxyData.url),
            status: response.status, contentType: this.safeContentType(response.headers.get('content-type')),
            contentLength: this.safeNumericHeader(response.headers.get('content-length')), contentRange: this.safeContentRange(response.headers.get('content-range')),
            acceptRanges: this.safeAcceptRanges(response.headers.get('accept-ranges')), resourceType: proxyData.resourceType ?? 'unknown',
            failureOrigin: response.status >= 400 ? 'upstream' : null, redirected: response.redirected,
            requestHeaders: this.safeRequestHeaderDiagnostics(proxyData.headers),
            resourceRole: proxyData.resourceRole ?? 'unknown',
        })

        if (response.status >= 400) {
            await this.reportHttpFailure(proxyData, response, requestId, startedAt, new Uint8Array())
        }

        return {
            stream: output,
            contentType,
            statusCode: response.status,
            headers: headersOut,
        }
    }

    /**
     * Handle buffered request for small files
     */
    private async handleBufferedRequest(proxyData: ProxyData, requestId: string, startedAt: number, clientSignal?: AbortSignal): Promise<ProxyResponse> {
        const response = await this.fetchWithTimeout(proxyData.url, {
            method: 'GET',
            headers: {
                ...(proxyData.headers ?? {}),
                'User-Agent': proxyData.headers?.['User-Agent'] ?? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.6912.95 Safari/537.36',
            },
        }, 30000, clientSignal)

        const contentType = response.headers.get('content-type') ?? ''

        let responseData = Buffer.from(await response.arrayBuffer())
        await this.responseDiagnostics(proxyData, response, requestId, startedAt, responseData)
        await this.emit(proxyData, 'resource.downloaded', { requestId, transferredBytes: responseData.byteLength, durationMs: Date.now() - startedAt })

        if (response.status >= 400) {
            await this.reportHttpFailure(proxyData, response, requestId, startedAt, responseData)
            if (response.status >= 500) {
                const error = new OMSSError('INTERNAL_ERROR', `Upstream returned ${response.status}`, response.status)
                this.diagnosedErrors.add(error)
                throw error
            }
        }

        const hasHlsSignature = responseData.toString('utf8').replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')
        const expectedPlaylist = proxyData.resourceType === 'playlist' || Boolean(proxyData.resourceRole?.includes('playlist'))
        if (response.ok && expectedPlaylist && !hasHlsSignature) {
            await this.reportPlaylistValidationFailure(proxyData, response, requestId, startedAt, responseData)
            await this.emit(proxyData, 'playlist.invalid', { requestId, status: response.status, reason: 'missing-hls-signature' })
        } else if (response.ok && this.expectsNonHtmlPayload(proxyData) && this.isHtmlResponse(response, responseData)) {
            await this.reportHtmlPayloadValidationFailure(proxyData, response, requestId, startedAt, responseData.subarray(0, 8192), responseData.byteLength, true)
        } else if (response.ok && this.expectsNonHtmlPayload(proxyData) && /text\/html|application\/xhtml\+xml/i.test(contentType)) {
            await this.reportContentTypeMismatch(proxyData, response, requestId, startedAt, responseData.subarray(0, 8192), responseData.byteLength)
        }

        if (this.isManifestFile(contentType, responseData)) {
            const manifestContent = responseData.toString('utf-8')
            const hlsBySignature = manifestContent.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')
            const hlsMime = /application\/(?:vnd\.apple\.mpegurl|x-mpegurl)/i.test(contentType)
            if (hlsBySignature) {
                const inspection = inspectHlsManifest(manifestContent, proxyData.url)
                if (inspection.playlistType === 'unknown') await this.emit(proxyData, 'playlist.invalid', { requestId, reason: 'unrecognized-hls-structure' })
                else await this.emit(proxyData, 'playlist.parsed', { requestId, parentRequestId: proxyData.parentRequestId ?? null, ...this.safeUrlInfo(proxyData.url), inspection })
                const rewriteDiagnostics: HlsRewriteDiagnostic[] = []
                const rewrittenContent = this.rewriteManifest(manifestContent, proxyData.url, proxyData.headers, proxyData, requestId, rewriteDiagnostics)
                for (const diagnostic of rewriteDiagnostics) await this.emit(proxyData, 'hls.uri.rewritten', diagnostic as unknown as Record<string, unknown>)
                responseData = Buffer.from(rewrittenContent, 'utf-8')
            } else if (!hlsMime) {
                const rewrittenContent = this.rewriteManifest(manifestContent, proxyData.url, proxyData.headers, proxyData, requestId)
                responseData = Buffer.from(rewrittenContent, 'utf-8')
            }
        }

        const headersOut: Record<string, string> = {
            'Content-Disposition': 'inline',
            'Accept-Ranges': 'bytes',
            'Cache-Control': response.headers.get('cache-control') ?? 'public, max-age=7200',
        }

        const contentLength = response.headers.get('content-length')
        if (contentLength) {
            headersOut['Content-Length'] = contentLength
        }
        const contentRange = response.headers.get('content-range')
        if (contentRange) {
            headersOut['Content-Range'] = contentRange
        }

        return {
            data: responseData,
            contentType: contentType || this.getMimeType(proxyData.url),
            statusCode: response.status,
            headers: headersOut,
        }
    }

    /**
     * Determine MIME type from URL or content
     */
    private getMimeType(url: string): string {
        if (url.match(/\.vtt$/i)) return 'text/vtt'
        if (url.match(/\.srt$/i)) return 'text/plain'
        if (url.match(/\.ass|\.ssa$/i)) return 'text/plain'
        if (url.match(/\.m3u8$/i)) return 'application/x-mpegURL'
        if (url.match(/\.mpd$/i)) return 'application/dash+xml'
        if (url.match(/\.mp4$/i)) return 'video/mp4'
        if (url.match(/\.mkv$/i)) return 'video/x-matroska'
        if (url.match(/\.webm$/i)) return 'video/webm'
        if (url.match(/\.avi$/i)) return 'video/x-msvideo'
        if (url.match(/\.mov$/i)) return 'video/quicktime'
        if (url.match(/\.ts$/i)) return 'video/mp2t'
        return 'application/octet-stream'
    }

    /**
     * Decode proxy data parameter
     */
    public static decodeProxyData(encodedData: string): ProxyData {
        try {
            let data: ProxyData
            try {
                // Query parsers and SourceService callers may already provide
                // decoded JSON. Parsing first avoids decoding URL escapes twice.
                data = JSON.parse(encodedData) as ProxyData
            } catch {
                data = JSON.parse(decodeURIComponent(encodedData)) as ProxyData
            }

            if (!data.url) {
                throw new Error('Missing url field in proxy data')
            }

            return data
        } catch (error) {
            throw new OMSSError('INVALID_PARAMETER', 'Invalid data parameter format', 400, { parameter: 'data' })
        }
    }

    /**
     * Check if the response is a manifest file that needs rewriting.
     * Makes sure that it is text based, but NOT a subtitle file.
     */
    private isManifestFile(contentType: string, body: Uint8Array): boolean {
        const TEXT_BASED_MIME_REGEX = /^(text\/.*|application\/(.*\+xml|.*\+json|json|xml|javascript|yaml|x-yaml|x-www-form-urlencoded))(;.*)?$/i
        const isTextLike = TEXT_BASED_MIME_REGEX.test(contentType)
        const text = Buffer.from(body).toString('utf8')
        const prefix = text.slice(0, 512).replace(/^\uFEFF/, '').trimStart()
        const isSubtitle = /text\/vtt|application\/(?:ttml|subrip)|subtitle/i.test(contentType) || /^WEBVTT(?:\s|$)/i.test(prefix) || /^\d+\s+\d{2}:\d{2}:\d{2}[,.]\d{3}\s+-->/.test(prefix) || /^\[Script Info\]/i.test(prefix)
        const isHls = prefix.startsWith('#EXTM3U') || /application\/(?:vnd\.apple\.mpegurl|x-mpegurl)/i.test(contentType)
        const isDash = /dash\+xml/i.test(contentType) || /^<\?xml[\s\S]*?<MPD\b|^<MPD\b/i.test(Buffer.from(body).subarray(0, 512).toString('utf8'))
        return !isSubtitle && (isHls || isDash || isTextLike && !/html/i.test(contentType))
    }

    /**
     * Rewrite manifest file URLs to go through proxy
     */
    private rewriteManifest(content: string, baseUrl: string, headers?: Record<string, string>, parentData?: ProxyData, parentRequestId?: string, rewriteDiagnostics?: HlsRewriteDiagnostic[]): string {
        const lines = content.split('\n')
        const rewrittenLines: string[] = []
        let pendingVariant = false
        let expectingSegment = false

        for (const line of lines) {
            const trimmedLine = line.trim()

            if (line.startsWith('#') && this.hasUriAttribute(line)) {
                const resourceType = this.classifyTagResource(line)
                const resourceRole = this.classifyTagRole(line)
                rewrittenLines.push(this.rewriteTagAttributes(line, baseUrl, headers, parentData, parentRequestId, resourceType, resourceRole, rewriteDiagnostics))
                if (/^#EXT-X-STREAM-INF:/i.test(line)) pendingVariant = true
                continue
            }

            if (line.startsWith('#') || trimmedLine === '') {
                if (/^#EXT-X-STREAM-INF:/i.test(trimmedLine)) pendingVariant = true
                if (/^#EXTINF:/i.test(trimmedLine)) expectingSegment = true
                rewrittenLines.push(line)
                continue
            }

            if (pendingVariant || expectingSegment || this.isUrlLine(trimmedLine)) {
  const resolvedUrl = this.resolveUrl(baseUrl, trimmedLine);

  const auth = this.inheritStreamAuth(
    baseUrl,
    resolvedUrl,
    parentData?.providerName,
  );

  const resourceRole = pendingVariant ? 'video rendition playlist' : expectingSegment ? this.segmentRole(parentData?.resourceRole) : 'unknown'
  const resourceType = this.resourceTypeForRole(resourceRole)
  this.recordRewriteDiagnostic(baseUrl, resolvedUrl, auth.url, parentData, parentRequestId, resourceRole, rewriteDiagnostics, auth)
  const proxiedUrl = this.createProxyUrl(auth.url, headers, this.childProxyData(parentData, parentRequestId, resourceType, resourceRole, auth));

  const indent = line.match(/^\s*/)?.[0] ?? '';

  rewrittenLines.push(indent + proxiedUrl);
  pendingVariant = false
  expectingSegment = false
} else {
                rewrittenLines.push(line)
            }
        }

        return rewrittenLines.join('\n')
    }

    private hasUriAttribute(line: string): boolean {
        return /URI\s*=\s*["']([^"']+)["']/i.test(line)
    }

private rewriteTagAttributes(
  line: string,
  baseUrl: string,
  headers?: Record<string, string>,
  parentData?: ProxyData,
  parentRequestId?: string,
  resourceType: NonNullable<ProxyData['resourceType']> = 'unknown',
  resourceRole: NonNullable<ProxyData['resourceRole']> = 'unknown',
  rewriteDiagnostics?: HlsRewriteDiagnostic[]
): string {
  return line.replace(
    /URI\s*=\s*["']([^"']+)["']/gi,
    (match, capturedUrl) => {
      const resolvedUrl = this.resolveUrl(
        baseUrl,
        capturedUrl
      );

      const auth = this.inheritStreamAuth(
        baseUrl,
        resolvedUrl,
        parentData?.providerName,
      );

      this.recordRewriteDiagnostic(baseUrl, resolvedUrl, auth.url, parentData, parentRequestId, resourceRole, rewriteDiagnostics, auth)

      const proxiedUrl = this.createProxyUrl(auth.url, headers, this.childProxyData(parentData, parentRequestId, resourceType, resourceRole, auth));

      const quote = match.includes('"') ? '"' : "'";

      return `URI=${quote}${proxiedUrl}${quote}`;
    }
  );
}

private classifyTagResource(line: string): NonNullable<ProxyData['resourceType']> {
  if (/^#EXT-X-(?:SESSION-)?KEY:/i.test(line)) return 'key'
  if (/^#EXT-X-MAP:/i.test(line)) return 'initialization segment'
  if (/^#EXT-X-MEDIA:/i.test(line) && /TYPE=SUBTITLES/i.test(line)) return 'subtitle'
  if (/^#EXT-X-MEDIA:/i.test(line) && /TYPE=AUDIO/i.test(line)) return 'playlist'
  if (/^#EXT-X-(?:I-FRAME-)?STREAM-INF:/i.test(line)) return 'playlist'
  return 'unknown'
}

private classifyTagRole(line: string): NonNullable<ProxyData['resourceRole']> {
  if (/^#EXT-X-(?:SESSION-)?KEY:/i.test(line)) return 'AES key'
  if (/^#EXT-X-MAP:/i.test(line)) return 'initialization map'
  if (/^#EXT-X-MEDIA:/i.test(line) && /TYPE=SUBTITLES/i.test(line)) return 'subtitle playlist'
  if (/^#EXT-X-MEDIA:/i.test(line) && /TYPE=AUDIO/i.test(line)) return 'audio rendition playlist'
  if (/^#EXT-X-(?:I-FRAME-)?STREAM-INF:/i.test(line)) return 'video rendition playlist'
  return 'unknown'
}

private segmentRole(parentRole: ProxyData['resourceRole']): NonNullable<ProxyData['resourceRole']> {
  if (parentRole === 'audio rendition playlist') return 'audio segment'
  if (parentRole === 'video rendition playlist') return 'video segment'
  if (parentRole === 'subtitle playlist') return 'subtitle segment'
  return 'unknown'
}

private resourceTypeForRole(role: NonNullable<ProxyData['resourceRole']>): NonNullable<ProxyData['resourceType']> {
  if (role.endsWith('playlist')) return role === 'subtitle playlist' ? 'subtitle' : 'playlist'
  if (role === 'AES key') return 'key'
  if (role === 'initialization map') return 'initialization segment'
  if (role.endsWith('segment')) return role === 'subtitle segment' ? 'subtitle' : 'media segment'
  return 'unknown'
}

private recordRewriteDiagnostic(parentUrl: string, originalUrl: string, finalUrl: string, parentData: ProxyData | undefined, parentRequestId: string | undefined, resourceRole: NonNullable<ProxyData['resourceRole']>, output?: HlsRewriteDiagnostic[], auth?: AuthInheritanceResult): void {
  const sessionId = parentData?.playbackSessionId
  if (!output || !this.debugEnabled() || !sessionId) return
  try {
    const parent = new URL(parentUrl)
    const original = new URL(originalUrl)
    const final = new URL(finalUrl)
    const parentToken = parent.searchParams.get('token')
    const parentCastToken = parent.searchParams.get('cast_token')
    const originalTokens = original.searchParams.getAll('token')
    const originalCastTokens = original.searchParams.getAll('cast_token')
    const finalQuery = final.search
    output.push({
      parentRequestId: parentRequestId ?? '', resourceRole,
      parentQueryParameterNames: this.queryNames(parentUrl),
      originalQueryParameterNames: this.queryNames(originalUrl),
      finalQueryParameterNames: this.queryNames(finalUrl),
      childTokenPresent: originalTokens.length > 0,
      childCastTokenPresent: originalCastTokens.length > 0,
      parentTokenReplaced: false,
      parentTokenInherited: Boolean(parentToken && originalTokens.length === 0 && final.searchParams.has('token')),
      parentCastTokenReplaced: false,
      parentCastTokenInherited: Boolean(parentCastToken && originalCastTokens.length === 0 && final.searchParams.has('cast_token')),
      parentAuthorizationPresent: auth?.parentAuthorizationPresent ?? Boolean(parentToken || parentCastToken),
      childAuthorizationPresent: auth?.childAuthorizationPresent ?? Boolean(originalTokens.length || originalCastTokens.length),
      inheritanceApplied: auth?.inheritanceApplied ?? false,
      childAuthorizationPreserved: auth?.childAuthorizationPreserved ?? Boolean(originalTokens.length || originalCastTokens.length),
      queryChanged: original.search !== final.search,
      fingerprints: {
        parentQuery: this.hmacFingerprint(sessionId, parent.search) ?? '',
        originalChildQuery: this.hmacFingerprint(sessionId, original.search) ?? '',
        finalQuery: this.hmacFingerprint(sessionId, finalQuery) ?? '',
      },
    })
  } catch {
    if (!this.isProd) console.warn('[ProxyService] Could not create safe HLS rewrite diagnostic metadata')
  }
}

private childProxyData(parentData: ProxyData | undefined, parentRequestId: string | undefined, resourceType: NonNullable<ProxyData['resourceType']>, resourceRole: NonNullable<ProxyData['resourceRole']>, auth?: AuthInheritanceResult): Pick<ProxyData, 'playbackSessionId' | 'parentRequestId' | 'resourceType' | 'resourceRole' | 'proxyPathPrefix' | 'providerName' | 'authorizationContext'> | undefined {
  if (!parentData) return undefined
  return {
    playbackSessionId: parentData.playbackSessionId, parentRequestId, resourceType, resourceRole,
    proxyPathPrefix: parentData.proxyPathPrefix, providerName: parentData.providerName,
    authorizationContext: auth ? {
      parentAuthorizationPresent: auth.parentAuthorizationPresent,
      childAuthorizationPresent: auth.childAuthorizationPresent,
      inheritanceApplied: auth.inheritanceApplied,
      childAuthorizationPreserved: auth.childAuthorizationPreserved,
    } : undefined,
  }
}

    private isUrlLine(line: string): boolean {
        if (line.startsWith('http://') || line.startsWith('https://')) {
            return true
        }

        if (line.startsWith('//')) {
            return true
        }

        if (line.startsWith('/')) {
            return true
        }

        return (
            line.includes('.ts') ||
            line.includes('.m3u8') ||
            line.includes('.mp4') ||
            line.includes('.m4s') ||
            line.includes('.webm') ||
            line.includes('.vtt') ||
            line.includes('.key') ||
            line.includes('/') ||
            /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+/.test(line)
        )
    }

    private resolveUrl(baseUrl: string, targetUrl: string): string {
        try {
            if (targetUrl.startsWith('http://') || targetUrl.startsWith('https://')) {
                return targetUrl
            }

            const baseUrlObj = new URL(baseUrl)

            if (targetUrl.startsWith('//')) {
                return `${baseUrlObj.protocol}${targetUrl}`
            }

            if (targetUrl.startsWith('/')) {
                return `${baseUrlObj.protocol}//${baseUrlObj.host}${targetUrl}`
            }

            const baseDir = baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1)
            return new URL(targetUrl, baseDir).toString()
        } catch (error) {
            this.isProd ?? console.warn('[ProxyService] Failed to resolve manifest resource URL')

            try {
                const baseDir = baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1)
                return baseDir + targetUrl
            } catch {
                return targetUrl
            }
        }
    }

    /**
     * Create a proxy URL for a given upstream URL
     * ALWAYS includes headers from the original request
     */
    public createProxyUrl(url: string, headers?: Record<string, string>, context?: Pick<ProxyData, 'playbackSessionId' | 'parentRequestId' | 'resourceType' | 'resourceRole' | 'proxyPathPrefix' | 'providerName' | 'authorizationContext'>): string {
        const data = JSON.stringify({ url, headers, ...context })
        return `${context?.proxyPathPrefix ?? ''}/v1/proxy?data=${encodeURIComponent(data)}`
    }
}
