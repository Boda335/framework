export class MCPController {
    sourceService;
    constructor(sourceService) {
        this.sourceService = sourceService;
    }
    async handle(request, reply) {
        const body = request.body;
        if (!body || !body.method) {
            return reply.code(400).send({
                jsonrpc: '2.0',
                id: body?.id ?? request.id,
                error: { code: 400, message: 'Invalid MCP request' },
            });
        }
        if (!('id' in body) || body.id === undefined) {
            if (body.method === 'notifications/initialized') {
                return reply.code(204).send();
            }
            return reply.code(204).send();
        }
        switch (body.method) {
            case 'initialize':
                return this.handleInitialize(body, reply);
            case 'tools/list':
                return this.handleToolsList(body, reply);
            case 'tools/call':
                return this.handleToolsCall(body, reply);
            default:
                return reply.code(400).send({
                    jsonrpc: '2.0',
                    id: body.id ?? request.id,
                    error: { code: 400, message: `Unsupported method: ${body.method}` },
                });
        }
    }
    async handleInitialize(req, reply) {
        const res = {
            jsonrpc: '2.0',
            id: req.id ?? null,
            result: {
                protocolVersion: '2025-06-18',
                capabilities: {
                    tools: {
                        listChanged: true,
                    },
                },
                serverInfo: {
                    name: 'omss-mcp',
                    version: '1.0.0',
                },
            },
        };
        return reply.send(res);
    }
    async handleToolsList(req, reply) {
        const tools = [
            {
                name: 'omss_get_sources',
                description: 'Fetches streaming sources for a movie or TV episode by TMDB id using the OMSS backend.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        tmdbId: { type: 'string', description: 'TMDB id (stringified number).' },
                        mediaType: {
                            type: 'string',
                            enum: ['movie', 'tv'],
                            description: 'Type of media to fetch sources for.',
                        },
                        season: {
                            type: 'integer',
                            description: 'Season number (required for tv).',
                        },
                        episode: {
                            type: 'integer',
                            description: 'Episode number (required for tv).',
                        },
                    },
                    required: ['tmdbId', 'mediaType'],
                },
            },
        ];
        const res = {
            jsonrpc: '2.0',
            id: req.id,
            result: { tools },
        };
        return reply.send(res);
    }
    async handleToolsCall(req, reply) {
        const params = req.params;
        if (!params || !params.name) {
            return reply.code(400).send({
                jsonrpc: '2.0',
                id: req.id,
                error: { code: 400, message: 'Missing tool name in params' },
            });
        }
        if (params.name !== 'omss_get_sources') {
            return reply.code(400).send({
                jsonrpc: '2.0',
                id: req.id,
                error: { code: 400, message: `Unknown tool: ${params.name}` },
            });
        }
        const args = params.arguments;
        if (!args?.tmdbId || !args?.mediaType) {
            return reply.code(400).send({
                jsonrpc: '2.0',
                id: req.id,
                error: {
                    code: 400,
                    message: 'tmdbId and mediaType are required',
                },
            });
        }
        try {
            let result;
            if (args.mediaType === 'movie') {
                result = await this.sourceService.getMovieSources(args.tmdbId);
            }
            else {
                if (typeof args.season !== 'number' || typeof args.episode !== 'number') {
                    return reply.code(400).send({
                        jsonrpc: '2.0',
                        id: req.id,
                        error: {
                            code: 400,
                            message: 'season and episode are required for mediaType=tv',
                        },
                    });
                }
                result = await this.sourceService.getTVSources(args.tmdbId, args.season, args.episode);
            }
            const res = {
                jsonrpc: '2.0',
                id: req.id,
                result,
            };
            return reply.send(res);
        }
        catch (err) {
            const res = {
                jsonrpc: '2.0',
                id: req.id,
                error: {
                    code: 500,
                    message: 'Failed to fetch sources from OMSS',
                    data: { message: err?.message ?? String(err) },
                },
            };
            return reply.code(500).send(res);
        }
    }
}
//# sourceMappingURL=mcp.controller.js.map