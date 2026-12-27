import { Readable } from 'node:stream';
import { ProxyData, ProxyDiagnosticsObserver } from '../core/types/index.js';
export interface ProxyResponse {
    data: Buffer | string;
    contentType: string;
    statusCode: number;
    headers?: Record<string, string>;
}
export interface StreamingProxyResponse {
    stream: Readable;
    contentType: string;
    statusCode: number;
    headers: Record<string, string>;
}
export interface ProxyRequestOptions {
    signal?: AbortSignal;
}
export type ProxyResult = ProxyResponse | StreamingProxyResponse;
export declare function isStreamingResponse(response: ProxyResult): response is StreamingProxyResponse;
export declare class ProxyService {
    private isProd;
    private streamPatterns;
    private diagnosticsObserver?;
    private readonly diagnosticHmacSecrets;
    private readonly diagnosedErrors;
    constructor(streamPatterns?: RegExp[], diagnosticsObserver?: ProxyDiagnosticsObserver);
    /**
     * Proxy a request to an upstream provider
     * Returns either buffered response or streaming response based on file type
     */
    proxyRequest(encodedData: string, options?: ProxyRequestOptions): Promise<ProxyResult>;
    private emit;
    private safeUrlInfo;
    private safePath;
    private classifyTransportError;
    private errorChainText;
    private transportDiagnosis;
    private redactDiagnosticText;
    private emitFailure;
    private responseClassification;
    private responseDiagnostics;
    private debugEnabled;
    private queryNames;
    private hmacFingerprint;
    private debugQueryFingerprint;
    private debugDenialIndicator;
    private safeRequestHeaderDiagnostics;
    private safeContentType;
    private safeNumericHeader;
    private safeContentRange;
    private safeAcceptRanges;
    private safeUpstreamHeaders;
    private resourceLabel;
    private diagnosticBodyPreview;
    /**
     * Extract a bounded, credential-scrubbed summary from an HTML error page.
     * Only a bounded prefix is inspected; the full response body is never retained.
     */
    private htmlDiagnosticPreview;
    private htmlDenialIndicators;
    private logDiagnostic;
    private reportHttpFailure;
    private safeLength;
    private reportPlaylistValidationFailure;
    private reportHtmlPayloadValidationFailure;
    private reportContentTypeMismatch;
    private isTextLike;
    private hasHtmlSignature;
    private expectsNonHtmlPayload;
    private isHtmlResponse;
    reportLocalRejection(requestId: string, proxyData: ProxyData | undefined, method: string, reason: string, status: number): Promise<void>;
    /**
     * Propagate stream authentication from the parent playlist
     * to child playlists, segments and encryption keys.
     */
    private inheritStreamAuth;
    /**
     * Determine if a URL should be streamed based on file type
     */
    private shouldStream;
    /**
     * Fetch helper with timeout
     */
    private fetchWithTimeout;
    private timeoutForHeaders;
    private idleTimeout;
    /**
     * Handle streaming request for large files
     */
    private handleStreamingRequest;
    /**
     * Handle buffered request for small files
     */
    private handleBufferedRequest;
    /**
     * Determine MIME type from URL or content
     */
    private getMimeType;
    /**
     * Decode proxy data parameter
     */
    static decodeProxyData(encodedData: string): ProxyData;
    /**
     * Check if the response is a manifest file that needs rewriting.
     * Makes sure that it is text based, but NOT a subtitle file.
     */
    private isManifestFile;
    /**
     * Rewrite manifest file URLs to go through proxy
     */
    private rewriteManifest;
    private hasUriAttribute;
    private rewriteTagAttributes;
    private classifyTagResource;
    private classifyTagRole;
    private segmentRole;
    private resourceTypeForRole;
    private recordRewriteDiagnostic;
    private childProxyData;
    private isUrlLine;
    private resolveUrl;
    /**
     * Create a proxy URL for a given upstream URL
     * ALWAYS includes headers from the original request
     */
    createProxyUrl(url: string, headers?: Record<string, string>, context?: Pick<ProxyData, 'playbackSessionId' | 'parentRequestId' | 'resourceType' | 'resourceRole' | 'proxyPathPrefix' | 'providerName' | 'authorizationContext'>): string;
}
//# sourceMappingURL=proxy.service.d.ts.map