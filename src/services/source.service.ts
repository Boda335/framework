import { ProviderRegistry } from '../providers/provider-registry.js'
import { CacheService } from '../core/cache.js'
import { SourceResponse, ProviderResult, ResponseIdMapping, ProviderMediaObject, Diagnostic, Subtitle, Source, ProxyData } from '../core/types/index.js'
import { createTMDBValidator } from '../middleware/validation.js'
import { OMSSErrors } from '../core/errors.js'
import { TMDBService } from '../services/tmdb.service.js'
import { StremioService } from './stremio.service.js'
import { ProxyService } from './proxy.service.js'

function sanitizeDiagnosticMessage(message: string): string {
    return message
        .replace(/https?:\/\/[^\s"'<>]+/gi, '[upstream URL]')
        .replace(/((?:token|access_token|api[_-]?key|secret|signature|sig|authorization|cookie|password)\s*[=:]\s*)[^\s&,;]+/gi, '$1[REDACTED]')
        .replace(/Bearer\s+[^\s]+/gi, 'Bearer [REDACTED]')
        .slice(0, 400)
}

function publicDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
    return diagnostics.map((diagnostic) => ({
        ...diagnostic,
        message: sanitizeDiagnosticMessage(diagnostic.message),
    }))
}

export class SourceService {
    private tmdbValidator: ReturnType<typeof createTMDBValidator>
    private responseIdMap: Map<string, ResponseIdMapping> = new Map()

    constructor(
        private registry: ProviderRegistry,
        private cache: CacheService,
        private tmdbService: TMDBService,
        private stremioService: StremioService,
        private cacheTTL = { sources: 7200, subtitles: 86400 }
    ) {
        setInterval(() => this.cleanupExpiredMappings(), 60 * 60 * 1000)
        this.tmdbValidator = createTMDBValidator(tmdbService)
    }

    /**
     * Get movie sources from all providers
     */
    async getMovieSources(tmdbId: string): Promise<SourceResponse> {
        await this.tmdbValidator.validateMovie(tmdbId)

        const cacheKey = `movie:${tmdbId}`

        // Check cache first
        const cached = await this.cache.get<SourceResponse>(cacheKey)
        if (cached) {
            console.log(`[SourceService] Cache HIT for ${cacheKey}`)
            return cached
        }

        console.log(`[SourceService] Cache MISS for ${cacheKey}`)

        // Build media object for providers
        const media = await this.tmdbService.getMediaObject('movie', tmdbId)

        // Try to get IMDB ID
        media.imdbId = (await this.tmdbService.getImdbId(tmdbId, 'movie')) ?? ''

        // Fetch from providers and Stremio addons concurrently
        const [providerResults, stremioResult] = await Promise.all([
            this.fetchFromProviders('movie', media),
            this.stremioService?.hasEnabledAddons()
                ? this.stremioService.getMovieSources(media).catch(
                      (err): ProviderResult => ({
                          sources: [],
                          subtitles: [],
                          diagnostics: [
                              {
                                  code: 'PROVIDER_ERROR',
                                  message: `Stremio integration failed: ${err instanceof Error ? err.message : 'Unknown error'}`,
                                  field: '',
                                  severity: 'error',
                              },
                          ],
                      })
                  )
                : Promise.resolve(null),
        ])

        const allResults: ProviderResult[] = [...providerResults]
        if (stremioResult) allResults.push(stremioResult)

        const response = this.buildResponse(allResults)

        // Throw error if no sources found
        if (response.sources.length === 0) {
            const error = OMSSErrors.noSourcesAvailable(tmdbId, this.registry.getEnabledProviders().length)
            error.details = { ...error.details, diagnostics: publicDiagnostics(response.diagnostics) }
            throw error
        }

        // Store responseId mapping
        this.storeResponseIdMapping(response.responseId, {
            cacheKey,
            type: 'movie',
            tmdbId,
            createdAt: Date.now(),
        })

        // Cache the response
        await this.cache.set(cacheKey, response, this.cacheTTL.sources)

        return response
    }

    /**
     * Get TV episode sources from all providers
     */
    async getTVSources(tmdbId: string, season: number, episode: number): Promise<SourceResponse> {
        await this.tmdbValidator.validateTVEpisode(tmdbId, season, episode)

        const cacheKey = `tv:${tmdbId}:s${season}:e${episode}`

        // Check cache
        const cached = await this.cache.get<SourceResponse>(cacheKey)
        if (cached) {
            console.log(`[SourceService] Cache HIT for ${cacheKey}`)
            return cached
        }

        console.log(`[SourceService] Cache MISS for ${cacheKey}`)

        // Build media object for providers
        const media = await this.tmdbService.getMediaObject('tv', tmdbId, season, episode)

        // Try to get IMDB ID
        media.imdbId = (await this.tmdbService.getImdbId(tmdbId, 'tv')) ?? ''

        // Fetch from providers and Stremio addons concurrently
        const [providerResults, stremioResult] = await Promise.all([
            this.fetchFromProviders('tv', media),
            this.stremioService?.hasEnabledAddons()
                ? this.stremioService.getTVSources(media).catch(
                      (err): ProviderResult => ({
                          sources: [],
                          subtitles: [],
                          diagnostics: [
                              {
                                  code: 'PROVIDER_ERROR',
                                  message: `Stremio integration failed: ${err instanceof Error ? err.message : 'Unknown error'}`,
                                  field: '',
                                  severity: 'error',
                              },
                          ],
                      })
                  )
                : Promise.resolve(null),
        ])

        const allResults: ProviderResult[] = [...providerResults]
        if (stremioResult) allResults.push(stremioResult)

        const response = this.buildResponse(allResults)

        // Throw error if no sources found
        if (response.sources.length === 0) {
            const error = OMSSErrors.noSourcesAvailable(`${tmdbId}/S${season}E${episode}`, this.registry.getEnabledProviders().length)
            error.details = { ...error.details, diagnostics: publicDiagnostics(response.diagnostics) }
            throw error
        }

        // Store responseId mapping
        this.storeResponseIdMapping(response.responseId, {
            cacheKey,
            type: 'tv',
            tmdbId,
            season,
            episode,
            createdAt: Date.now(),
        })

        // Cache the response
        await this.cache.set(cacheKey, response, this.cacheTTL.sources)

        return response
    }

    /**
     * Refresh cached sources by responseId
     */
    async refreshSource(responseId: string): Promise<void> {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(responseId)) {
            throw OMSSErrors.invalidResponseId(responseId)
        }

        const mapping = this.responseIdMap.get(responseId)

        if (!mapping) {
            console.warn(`[SourceService] No mapping found for responseId: ${responseId}`)
            throw OMSSErrors.responseIdNotFound(responseId)
        }

        console.log(`[SourceService] Refreshing cache for ${mapping.cacheKey} (responseId: ${responseId})`)

        await this.cache.delete(mapping.cacheKey)
        this.responseIdMap.delete(responseId)

        console.log(`[SourceService] Successfully refreshed cache for ${mapping.cacheKey}`)
    }

    /**
     * Store responseId to cacheKey mapping
     */
    private storeResponseIdMapping(responseId: string, mapping: ResponseIdMapping): void {
        this.responseIdMap.set(responseId, mapping)
        console.log(`[SourceService] Stored mapping: ${responseId} -> ${mapping.cacheKey}`)
    }

    /**
     * Cleanup expired responseId mappings
     */
    private cleanupExpiredMappings(): void {
        const now = Date.now()
        const maxAge = this.cacheTTL.sources * 1000
        let cleaned = 0

        for (const [responseId, mapping] of this.responseIdMap.entries()) {
            if (now - mapping.createdAt > maxAge) {
                this.responseIdMap.delete(responseId)
                cleaned++
            }
        }

        if (cleaned > 0) {
            console.log(`[SourceService] Cleaned up ${cleaned} expired responseId mapping(s)`)
        }
    }

    private async validateSourceUrl(proxyData: ProxyData, timeoutMs = 3000): Promise<{ valid: true } | { valid: false; reason: string }> {
        if (process.env.INTERNAL_DEBUG === 'true') {
            return { valid: true }
        }

        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), timeoutMs)

        try {
            const res = await fetch(proxyData.url, {
                method: 'GET',
                headers: proxyData.headers ?? {},
                signal: controller.signal,
            })

            if (!res.ok) {
                await res.body?.cancel()
                return { valid: false, reason: `HTTP_${res.status}` }
            }
            await res.body?.cancel()
            return { valid: true }
        } catch (error) {
            const cause = error instanceof Error && 'cause' in error ? error.cause : undefined
            const causeCode = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : ''
            if (error instanceof Error && error.name === 'AbortError') {
                return { valid: false, reason: 'TIMEOUT' }
            }
            if (/CERT|TLS|SSL/i.test(causeCode)) {
                return { valid: false, reason: 'TLS_ERROR' }
            }
            if (/ENOTFOUND|EAI_AGAIN|ENODATA/i.test(causeCode)) {
                return { valid: false, reason: 'DNS_ERROR' }
            }
            return { valid: false, reason: causeCode ? `NETWORK_ERROR_${causeCode}` : 'NETWORK_ERROR' }
        } finally {
            clearTimeout(timeout)
        }
    }

    /**
     * Fetch results from all providers concurrently
     */
    private async fetchFromProviders(type: 'movie' | 'tv', media: ProviderMediaObject): Promise<ProviderResult[]> {
        const providers = this.registry.getProviders()

        if (providers.length === 0) {
            console.warn('[SourceService] No providers registered')
            return [{
                sources: [],
                subtitles: [],
                diagnostics: [{
                    code: 'PROVIDER_UNAVAILABLE',
                    message: 'No providers are registered',
                    field: 'provider_registry',
                    severity: 'error',
                }],
            }]
        }

        // Filter providers by capability
        const supportedProviders = providers.filter((p) => p.capabilities.supportedContentTypes.includes(type === 'movie' ? 'movies' : 'tv')).filter((p) => p.enabled)

        if (supportedProviders.length === 0) {
            const enabledProviders = providers.filter((provider) => provider.enabled)
            const code = enabledProviders.length === 0 ? 'PROVIDER_UNAVAILABLE' : 'UNSUPPORTED_CONTENT'
            const message = enabledProviders.length === 0
                ? 'No enabled providers are available'
                : `No enabled provider supports ${type} content`
            return [{
                sources: [],
                subtitles: [],
                diagnostics: [{ code, message, field: type, severity: 'error' }],
            }]
        }

        console.log(`[SourceService] Fetching from ${supportedProviders.length} provider(s) ` + `(${providers.length - supportedProviders.length} filtered out)`)

        const promises = supportedProviders.map(async (provider) => {
            try {
                const startTime = Date.now()
                let result: ProviderResult

                if (type === 'movie') {
                    result = await provider.getMovieSources(media)
                } else {
                    result = await provider.getTVSources(media)
                }

                if (result.sources.length === 0 && result.diagnostics.length === 0) {
                    result.diagnostics.push({
                        code: 'PROVIDER_NO_RESULTS',
                        message: `Provider '${provider.name}' completed without returning a source`,
                        field: 'source_discovery',
                        severity: 'warning',
                    })
                }

                if (process.env.NODE_ENV?.toLowerCase() !== 'test') {
                    // lightweight parallel validation
                    const validationDiagnostics: ProviderResult['diagnostics'] = []
                    const validatedSources = await Promise.all(
                        result.sources.map(async (source) => {
                            try {
                                const urlObj = new URL(source.url)
                                const data = urlObj.searchParams.get('data')
                                if (!data) {
                                    validationDiagnostics.push({
                                        code: 'INVALID_PROXY_DATA',
                                        message: `Provider '${provider.name}' returned a source without proxy data`,
                                        field: 'proxy_envelope',
                                        severity: 'error',
                                    })
                                    return null
                                }

                                const proxyData = ProxyService.decodeProxyData(data)

                                const validation = await this.validateSourceUrl(proxyData)

                                if (!validation.valid) {
                                    validationDiagnostics.push({
                                        code: 'SOURCE_VALIDATION_ERROR',
                                        message: `Provider '${provider.name}' source preflight failed (${validation.reason})`,
                                        field: 'upstream_preflight',
                                        severity: 'error',
                                    })
                                    return null
                                }
                                return source
                            } catch (error) {
                                const reason = error && typeof error === 'object' && 'code' in error && error.code === 'INVALID_PARAMETER'
                                    ? 'proxy data could not be decoded'
                                    : 'proxy URL is invalid'
                                validationDiagnostics.push({
                                    code: 'INVALID_PROXY_DATA',
                                    message: `Provider '${provider.name}' source ${reason}`,
                                    field: 'proxy_envelope',
                                    severity: 'error',
                                })
                                return null
                            }
                        })
                    )

                    result.sources = validatedSources.filter((source): source is Source => source !== null)
                    result.diagnostics.push(...validationDiagnostics)
                }

                const duration = Date.now() - startTime
                console.log(`[SourceService] Provider '${provider.name}' returned ${result.sources.length} source(s) in ${duration}ms`)

                return result
            } catch (error) {
                console.error(`[SourceService] Provider '${provider.name}' failed:`, error)

                return {
                    sources: [],
                    subtitles: [],
                    diagnostics: [
                        {
                            code: 'PROVIDER_ERROR' as const,
                            message: `Provider '${provider.name}' failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
                            field: '',
                            severity: 'error' as const,
                        },
                    ],
                }
            }
        })

        const results = await Promise.allSettled(promises)

        return results.filter((r): r is PromiseFulfilledResult<ProviderResult> => r.status === 'fulfilled').map((r) => r.value)
    }

    /**
     * Build final response from provider results
     * Deduplicates sources and subtitles by URL
     */
    private buildResponse(results: ProviderResult[]): SourceResponse {
        const allSourcesMap = new Map<string, Source>()
        const allSubtitlesMap = new Map<string, Subtitle>()
        const allDiagnostics: Diagnostic[] = []

        // Deduplicate sources by URL
        results.forEach((r) => {
            r.sources.forEach((source) => {
                try {
                    const urlObj = new URL(source.url)
                    const data = urlObj.searchParams.get('data')
                    if (!data) throw new Error('Missing data parameter in source URL')

                    const proxyData = ProxyService.decodeProxyData(data)

                    // Use upstream URL as dedup key, but store the original source (with proxy URL)
                    if (!allSourcesMap.has(proxyData.url)) {
                        allSourcesMap.set(proxyData.url, source)
                    }
                } catch (error) {
                    console.warn('[SourceService] Failed to decode source proxy URL')
                    // Fallback: dedup by proxy URL itself
                    if (!allSourcesMap.has(source.url)) {
                        allSourcesMap.set(source.url, source)
                    }
                }
            })

            // Deduplicate subtitles by URL
            r.subtitles.forEach((subtitle) => {
                try {
                    const urlObj = new URL(subtitle.url)
                    const data = urlObj.searchParams.get('data')
                    if (!data) throw new Error('Missing data parameter in subtitle URL')

                    const proxyData = ProxyService.decodeProxyData(data)

                    if (!allSubtitlesMap.has(proxyData.url)) {
                        allSubtitlesMap.set(proxyData.url, subtitle)
                    }
                } catch (error) {
                    console.warn('[SourceService] Failed to decode subtitle proxy URL')
                    if (!allSubtitlesMap.has(subtitle.url)) {
                        allSubtitlesMap.set(subtitle.url, subtitle)
                    }
                }
            })

            // Collect all diagnostics
            allDiagnostics.push(...r.diagnostics)
        })

        const uniqueSources = Array.from(allSourcesMap.values())
        const uniqueSubtitles = Array.from(allSubtitlesMap.values())

        const failedProviders = results.filter((r) => r.sources.length === 0).length
        if (failedProviders > 0 && uniqueSources.length > 0) {
            allDiagnostics.push({
                code: 'PARTIAL_SCRAPE',
                message: `Only ${results.length - failedProviders} of ${results.length} providers returned results`,
                field: '',
                severity: 'warning',
            })
        }

        const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()

        return {
            responseId: crypto.randomUUID(),
            expiresAt,
            sources: uniqueSources,
            subtitles: uniqueSubtitles,
            diagnostics: allDiagnostics,
        }
    }

    /**
     * Get mapping info for debugging
     */
    getMappingInfo(responseId: string): ResponseIdMapping | undefined {
        return this.responseIdMap.get(responseId)
    }

    /**
     * Get all mappings count
     */
    getMappingsCount(): number {
        return this.responseIdMap.size
    }

    /**
     * Cleanup on service shutdown
     */
    destroy(): void {
        this.responseIdMap.clear()
        console.log('[SourceService] Destroyed and cleared all mappings')
    }
}
