import type { AudioTrack, Provider, ProviderResult, SourceResponse, SubtitleFormat } from '../core/types/index.js';
/** Catalog identity supplied by Kinora. This type contains no provider lookup state. */
export type MediaRequest = {
    kind: 'movie';
    tmdbId: string;
} | {
    kind: 'episode';
    tmdbId: string;
    season: number;
    episode: number;
};
export interface ResolutionContext {
    /** ISO 3166-1 alpha-2 region used for offer and entitlement decisions. */
    region: string;
    /** Opaque application identity. Connectors must not persist it as a title cache key. */
    subjectId?: string;
    /** Application-owned entitlement context; never serialize to client diagnostics. */
    entitlementContext?: Readonly<Record<string, unknown>>;
    requestedLanguages?: readonly string[];
    signal?: AbortSignal;
}
export type PlaybackProtocol = 'hls' | 'dash';
export type MediaKind = MediaRequest['kind'];
export interface ConnectorDescriptor {
    id: string;
    name: string;
    version: string;
    integration: 'documented-api' | 'partner' | 'owned-media' | 'legacy';
    capabilities: {
        mediaKinds: readonly MediaKind[];
        protocols: readonly PlaybackProtocol[];
        regions?: readonly string[];
        audioTracks: boolean;
        subtitles: boolean;
    };
}
export interface ProviderConnector {
    readonly descriptor: ConnectorDescriptor;
    discover(request: MediaRequest, context: ResolutionContext): Promise<ConnectorResult>;
    authorize(candidate: PlaybackCandidate, context: ResolutionContext): Promise<AuthorizationOutcome>;
}
export interface ResolutionDiagnostic {
    connectorId: string;
    code: ResolutionErrorCode | 'connector-unavailable' | 'availability-only' | 'candidate-rejected';
    severity: 'info' | 'warning' | 'error';
    message: string;
    /** Safe, structured details only. Secrets and raw provider responses are forbidden. */
    details?: Readonly<Record<string, string | number | boolean | null>>;
}
export type ResolutionErrorCode = 'invalid-request' | 'no-connectors' | 'unsupported-capability' | 'connector-discovery-failed' | 'authorization-required' | 'authorization-denied' | 'invalid-candidate' | 'unsafe-playback-url';
export interface ProviderOffer {
    provider: Provider;
    region: string;
    accessType: 'subscription' | 'free' | 'ads' | 'rent' | 'buy' | 'unknown';
    availability: 'available' | 'unknown' | 'unavailable';
    entitlementRequired?: boolean;
    /** Official provider deep link, when supplied by the integration. Not a media URL. */
    deepLink?: string;
}
export interface TrackLanguage {
    language?: string;
    label: string;
}
export interface SubtitleTrackCandidate extends TrackLanguage {
    url: string;
    format: SubtitleFormat;
}
/** Server-side discovery material. `url` and headers must never enter public output. */
export interface PlaybackCandidate {
    id: string;
    provider: Provider;
    manifest: {
        url: string;
        protocol: PlaybackProtocol;
    };
    audioTracks: readonly AudioTrack[];
    subtitleTracks: readonly SubtitleTrackCandidate[];
    dimensions?: {
        width?: number;
        height?: number;
    };
    bitrate?: number;
    codecs?: readonly string[];
    regions?: readonly string[];
    /** Request headers the provider explicitly permits Kinora to use server-side. */
    serverRequestHeaders?: Readonly<Record<string, string>>;
}
/** Public authorization facts only. Tokens, cookies, headers, and opaque handles are excluded. */
export interface PlaybackAuthorization {
    status: 'authorized';
    method: 'none' | 'provider-session' | 'signed-playback' | 'partner-entitlement';
    checkedAt: string;
    expiresAt?: string;
    refreshable: boolean;
}
export type AuthorizationOutcome = {
    status: 'authorized';
    authorization: PlaybackAuthorization;
    clientPlaybackUrl: string;
} | {
    status: 'required';
    reason: string;
} | {
    status: 'denied';
    reason: string;
};
export interface AuthorizedPlayback {
    candidate: PlaybackCandidate;
    authorization: PlaybackAuthorization;
    /** Kinora-controlled or otherwise safe URL suitable for the existing client contract. */
    clientPlaybackUrl: string;
}
export type ConnectorResult = {
    status: 'unavailable';
    reason?: string;
    offers?: readonly ProviderOffer[];
    diagnostics?: readonly ResolutionDiagnostic[];
} | {
    status: 'availability-only';
    offers: readonly ProviderOffer[];
    diagnostics?: readonly ResolutionDiagnostic[];
} | {
    status: 'candidates';
    candidates: readonly PlaybackCandidate[];
    offers?: readonly ProviderOffer[];
    diagnostics?: readonly ResolutionDiagnostic[];
};
export interface NormalizedPlaybackSource {
    id: string;
    url: string;
    protocol: PlaybackProtocol;
    provider: Provider;
    authorization: PlaybackAuthorization;
    region: string;
    audioTracks: readonly AudioTrack[];
    subtitles: readonly SubtitleTrackCandidate[];
    dimensions?: {
        width?: number;
        height?: number;
    };
    bitrate?: number;
    codecs?: readonly string[];
    quality: string;
}
export interface ResolutionResult {
    status: 'completed' | 'partial' | 'unavailable';
    identity: MediaRequest;
    offers: readonly ProviderOffer[];
    sources: readonly NormalizedPlaybackSource[];
    diagnostics: readonly ResolutionDiagnostic[];
}
export interface CompatibilityAdapter {
    toProviderResult(result: ResolutionResult): ProviderResult;
    toSourceResponse(result: ResolutionResult, options?: {
        responseId?: string;
        expiresAt?: string;
    }): SourceResponse;
}
export interface SourceResolverOptions {
    compatibilityAdapter?: CompatibilityAdapter;
}
//# sourceMappingURL=types.d.ts.map