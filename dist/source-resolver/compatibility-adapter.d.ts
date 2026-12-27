import type { ProviderResult, SourceResponse } from '../core/types/index.js';
import type { CompatibilityAdapter, ResolutionResult } from './types.js';
/** Maps already-authorized resolver output to the existing OMSS response types. */
export declare class OmssCompatibilityAdapter implements CompatibilityAdapter {
    toProviderResult(result: ResolutionResult): ProviderResult;
    toSourceResponse(result: ResolutionResult, options?: {
        responseId?: string;
        expiresAt?: string;
    }): SourceResponse;
}
//# sourceMappingURL=compatibility-adapter.d.ts.map