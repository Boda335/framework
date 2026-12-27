import { FastifyRequest, FastifyReply } from 'fastify';
import { ProxyService } from '../services/proxy.service.js';
import { ProxyDiagnosticsObserver } from '../core/types/index.js';
interface ProxyQuery {
    data: string;
}
export declare class ProxyController {
    private proxyService;
    private diagnosticsObserver?;
    constructor(proxyService: ProxyService, diagnosticsObserver?: ProxyDiagnosticsObserver | undefined);
    playerDiagnostics(request: FastifyRequest<{
        Body: {
            playbackSessionId?: string;
            event?: string;
            details?: Record<string, unknown>;
        };
    }>, reply: FastifyReply): Promise<FastifyReply>;
    /**
     * GET /v1/proxy
     */
    proxy(request: FastifyRequest<{
        Querystring: ProxyQuery;
    }>, reply: FastifyReply): Promise<FastifyReply>;
    private safeProxyPathPrefix;
}
export {};
//# sourceMappingURL=proxy.controller.d.ts.map