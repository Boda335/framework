import { ConnectorRegistry } from './connector-registry.js';
import type { MediaRequest, ResolutionContext, ResolutionErrorCode, ResolutionResult, SourceResolverOptions } from './types.js';
export declare class SourceResolutionError extends Error {
    readonly code: ResolutionErrorCode;
    constructor(code: ResolutionErrorCode, message: string);
}
/** Opt-in orchestration only; it is not wired into the existing SourceService. */
export declare class SourceResolver {
    private readonly registry;
    private readonly adapter;
    constructor(registry: ConnectorRegistry, options?: SourceResolverOptions);
    resolve(request: MediaRequest, context: ResolutionContext): Promise<ResolutionResult>;
    toProviderResult(result: ResolutionResult): import("../index.js").ProviderResult;
    toSourceResponse(result: ResolutionResult, options?: {
        responseId?: string;
        expiresAt?: string;
    }): import("../index.js").SourceResponse;
    private authorizeAndNormalize;
}
//# sourceMappingURL=source-resolver.d.ts.map