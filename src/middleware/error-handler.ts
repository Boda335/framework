import { FastifyError, FastifyRequest, FastifyReply } from 'fastify'
import { OMSSError } from '../core/errors.js'

export async function errorHandler(error: FastifyError | OMSSError, request: FastifyRequest, reply: FastifyReply) {
    const safeMessage = error.message
        .replace(/https?:\/\/[^\s"'<>]+/gi, raw => {
            try { const url = new URL(raw); return `${url.origin}${url.pathname}` } catch { return '[redacted-url]' }
        })
        .replace(/((?:token|api[_-]?token|api[_-]?key|key|authorization|cookie|vs|signature|sig|password)\s*[=:]\s*)[^&\s,;"'<>]+/gi, '$1[REDACTED]')
        .replace(/Bearer\s+[^\s]+/gi, 'Bearer [REDACTED]')
    // Log error for debugging
    // ProxyService emits a correlated [ProxyDiagnostic] for proxy-path failures.
    // Avoid adding a second, context-free error line for the same request.
    if (request.url.split('?', 1)[0] !== '/v1/proxy') {
        console.error('[ErrorHandler]', {
            url: request.url.split('?', 1)[0],
            method: request.method,
            error: safeMessage,
        })
    }

    // Handle OMSS-specific errors
    if (error instanceof OMSSError) {
        return reply.code(error.statusCode).send(error.toJSON())
    }

    // Handle Fastify validation errors
    if (error.validation) {
        return reply.code(400).send({
            error: {
                code: 'INVALID_PARAMETER',
                message: 'Request validation failed',
                details: error.validation,
            },
            traceId: request.id,
        })
    }

    // Handle 404 errors
    if (error.statusCode === 404) {
        return reply.code(404).send({
            error: {
                code: 'ENDPOINT_NOT_FOUND',
                message: 'The requested endpoint does not exist',
                details: {
                    path: request.url.split('?', 1)[0],
                    method: request.method,
                },
            },
            traceId: request.id,
        })
    }

    // Handle generic errors
    const statusCode = error.statusCode || 500
    return reply.code(statusCode).send({
        error: {
            code: 'INTERNAL_ERROR',
            message: process.env.NODE_ENV === 'production' ? 'An unexpected error occurred' : safeMessage,
            details:
                process.env.NODE_ENV === 'production'
                    ? undefined
                    : {
                          stack: undefined,
                      },
        },
        traceId: request.id,
    })
}
