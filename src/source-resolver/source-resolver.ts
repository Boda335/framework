import { ConnectorRegistry } from './connector-registry.js'
import { OmssCompatibilityAdapter } from './compatibility-adapter.js'
import type {
    AuthorizationOutcome, CompatibilityAdapter, ConnectorResult, MediaRequest, NormalizedPlaybackSource,
    PlaybackCandidate, ProviderOffer, ProviderConnector, ResolutionContext, ResolutionDiagnostic,
    ResolutionErrorCode, ResolutionResult, SourceResolverOptions,
} from './types.js'
import { randomUUID } from 'node:crypto'

export class SourceResolutionError extends Error {
    constructor(readonly code: ResolutionErrorCode, message: string) {
        super(message)
        this.name = 'SourceResolutionError'
    }
}

function validateRequest(request: MediaRequest): void {
    if (!/^\d+$/.test(request.tmdbId) || !Number.isSafeInteger(Number(request.tmdbId)) || Number(request.tmdbId) <= 0) {
        throw new SourceResolutionError('invalid-request', 'A positive numeric TMDB ID is required')
    }
    if (request.kind === 'episode' && (!Number.isInteger(request.season) || request.season < 0 || !Number.isInteger(request.episode) || request.episode < 1)) {
        throw new SourceResolutionError('invalid-request', 'Episode requests require season >= 0 and episode >= 1')
    }
}

function safeClientPlaybackUrl(value: string): string {
    let url: URL
    try { url = new URL(value) } catch { throw new SourceResolutionError('unsafe-playback-url', 'Connector did not return an absolute Kinora playback URL') }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
        throw new SourceResolutionError('unsafe-playback-url', 'Playback URL contains unsupported or private URL components')
    }
    const privateQueryNames = /^(?:token|access[_-]?token|api[_-]?(?:key|token)|authorization|auth|cookie|key|signature|sig|secret|session|jwt|data|policy|hdnts|hdnea|expires|x-amz-.+|x-goog-.+)$/i
    if ([...url.searchParams.keys()].some(key => privateQueryNames.test(key))) {
        throw new SourceResolutionError('unsafe-playback-url', 'Playback URL contains credential-like query parameters')
    }
    return url.toString()
}

function normalize(candidate: PlaybackCandidate, authorization: Extract<AuthorizationOutcome, { status: 'authorized' }>, region: string): NormalizedPlaybackSource {
    if (!candidate.id.trim() || !candidate.provider.id.trim() || !candidate.provider.name.trim()) {
        throw new SourceResolutionError('invalid-candidate', 'Candidate identity and provider metadata are required')
    }
    if (!['hls', 'dash'].includes(candidate.manifest.protocol) || !candidate.manifest.url) {
        throw new SourceResolutionError('invalid-candidate', 'Candidate must identify an HLS or DASH manifest')
    }
    if (candidate.regions && !candidate.regions.map(value => value.toUpperCase()).includes(region.toUpperCase())) {
        throw new SourceResolutionError('invalid-candidate', 'Candidate is not available in the requested region')
    }
    const width = candidate.dimensions?.width
    const height = candidate.dimensions?.height
    if ((width !== undefined && (!Number.isFinite(width) || width <= 0)) || (height !== undefined && (!Number.isFinite(height) || height <= 0))) {
        throw new SourceResolutionError('invalid-candidate', 'Candidate dimensions must be positive finite values')
    }
    if (candidate.bitrate !== undefined && (!Number.isFinite(candidate.bitrate) || candidate.bitrate <= 0)) {
        throw new SourceResolutionError('invalid-candidate', 'Candidate bitrate must be a positive finite value')
    }
    const authorizationAt = new Date(authorization.authorization.checkedAt)
    if (Number.isNaN(authorizationAt.valueOf())) throw new SourceResolutionError('invalid-candidate', 'Authorization checkedAt must be an ISO date')
    if (authorization.authorization.expiresAt && Number.isNaN(new Date(authorization.authorization.expiresAt).valueOf())) {
        throw new SourceResolutionError('invalid-candidate', 'Authorization expiresAt must be an ISO date')
    }
    return {
        id: randomUUID(),
        url: safeClientPlaybackUrl(authorization.clientPlaybackUrl),
        protocol: candidate.manifest.protocol,
        provider: { ...candidate.provider },
        authorization: {
            status: 'authorized', method: authorization.authorization.method,
            checkedAt: authorization.authorization.checkedAt,
            expiresAt: authorization.authorization.expiresAt,
            refreshable: authorization.authorization.refreshable,
        },
        region: region.toUpperCase(),
        audioTracks: candidate.audioTracks.map(track => ({ language: track.language, label: track.label })),
        subtitles: candidate.subtitleTracks.flatMap(track => {
            try { return [{ ...track, url: safeClientPlaybackUrl(track.url) }] }
            catch { return [] }
        }),
        dimensions: candidate.dimensions ? { ...candidate.dimensions } : undefined,
        bitrate: candidate.bitrate,
        codecs: candidate.codecs ? [...candidate.codecs] : undefined,
        quality: height ? `${height}p` : 'Auto',
    }
}

function diagnostic(connectorId: string, code: ResolutionDiagnostic['code'], severity: ResolutionDiagnostic['severity'], message: string): ResolutionDiagnostic {
    return { connectorId, code, severity, message }
}

/** Opt-in orchestration only; it is not wired into the existing SourceService. */
export class SourceResolver {
    private readonly adapter: CompatibilityAdapter

    constructor(private readonly registry: ConnectorRegistry, options: SourceResolverOptions = {}) {
        this.adapter = options.compatibilityAdapter ?? new OmssCompatibilityAdapter()
    }

    async resolve(request: MediaRequest, context: ResolutionContext): Promise<ResolutionResult> {
        validateRequest(request)
        if (!/^[A-Za-z]{2}$/.test(context.region)) throw new SourceResolutionError('invalid-request', 'A two-letter region code is required')

        const registered = this.registry.list()
        const connectors = this.registry.compatible(request, context.region)
        const diagnostics: ResolutionDiagnostic[] = []
        const offers: ProviderOffer[] = []
        const sources: NormalizedPlaybackSource[] = []

        if (registered.length === 0) {
            diagnostics.push(diagnostic('registry', 'no-connectors', 'warning', 'No source connectors are registered'))
            return { status: 'unavailable', identity: request, offers, sources, diagnostics }
        }
        if (connectors.length === 0) {
            diagnostics.push(diagnostic('registry', 'unsupported-capability', 'warning', 'No registered connector supports this media type and region'))
            return { status: 'unavailable', identity: request, offers, sources, diagnostics }
        }

        await Promise.all(connectors.map(async connector => {
            let result: ConnectorResult
            try { result = await connector.discover(request, context) }
            catch {
                diagnostics.push(diagnostic(connector.descriptor.id, 'connector-discovery-failed', 'error', 'Connector discovery failed'))
                return
            }
            if (result.offers) offers.push(...result.offers.map(offer => ({
                ...offer,
                provider: { id: connector.descriptor.id, name: connector.descriptor.name },
                deepLink: safeOptionalUrl(offer.deepLink),
            })))
            if (result.diagnostics) diagnostics.push(...result.diagnostics.map(item => diagnostic(
                connector.descriptor.id, item.code, item.severity, 'Connector reported a diagnostic',
            )))
            if (result.status === 'unavailable') {
                diagnostics.push(diagnostic(connector.descriptor.id, 'connector-unavailable', 'warning', 'Connector reported unavailable'))
                return
            }
            if (result.status === 'availability-only') {
                diagnostics.push(diagnostic(connector.descriptor.id, 'availability-only', 'info', 'Connector returned availability metadata without a playable source'))
                return
            }
            await Promise.all(result.candidates.map(candidate => this.authorizeAndNormalize(connector, candidate, context, sources, diagnostics)))
        }))

        const status = sources.length === 0 ? 'unavailable' : diagnostics.some(item => item.severity === 'error' || item.severity === 'warning') ? 'partial' : 'completed'
        return { status, identity: request, offers, sources, diagnostics }
    }

    toProviderResult(result: ResolutionResult) { return this.adapter.toProviderResult(result) }
    toSourceResponse(result: ResolutionResult, options?: { responseId?: string; expiresAt?: string }) { return this.adapter.toSourceResponse(result, options) }

    private async authorizeAndNormalize(connector: ProviderConnector, candidate: PlaybackCandidate, context: ResolutionContext, sources: NormalizedPlaybackSource[], diagnostics: ResolutionDiagnostic[]): Promise<void> {
        if (candidate.provider.id !== connector.descriptor.id || !connector.descriptor.capabilities.protocols.includes(candidate.manifest.protocol)) {
            diagnostics.push(diagnostic(connector.descriptor.id, 'candidate-rejected', 'warning', 'Candidate identity or protocol does not match connector capabilities'))
            return
        }
        let outcome: AuthorizationOutcome
        try { outcome = await connector.authorize(candidate, context) }
        catch {
            diagnostics.push(diagnostic(connector.descriptor.id, 'authorization-denied', 'error', 'Connector authorization failed'))
            return
        }
        if (outcome.status !== 'authorized') {
            diagnostics.push(diagnostic(connector.descriptor.id, outcome.status === 'required' ? 'authorization-required' : 'authorization-denied', 'warning', outcome.status === 'required' ? 'Provider authorization is required' : 'Provider authorization was denied'))
            return
        }
        try { sources.push(normalize(candidate, outcome, context.region)) }
        catch (error) {
            const code = error instanceof SourceResolutionError ? error.code : 'invalid-candidate'
            diagnostics.push(diagnostic(connector.descriptor.id, code, 'warning', error instanceof Error ? error.message : 'Candidate normalization failed'))
        }
    }
}

function safeOptionalUrl(value?: string): string | undefined {
    if (!value) return undefined
    try { return safeClientPlaybackUrl(value) } catch { return undefined }
}
