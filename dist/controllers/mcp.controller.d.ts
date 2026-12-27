import type { FastifyReply, FastifyRequest } from 'fastify';
import { SourceService } from '../services/source.service.js';
export declare class MCPController {
    private sourceService;
    constructor(sourceService: SourceService);
    handle(request: FastifyRequest, reply: FastifyReply): Promise<never>;
    private handleInitialize;
    private handleToolsList;
    private handleToolsCall;
}
//# sourceMappingURL=mcp.controller.d.ts.map