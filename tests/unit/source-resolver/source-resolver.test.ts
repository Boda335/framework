import { describe, expect, it, vi } from 'vitest'
import { ConnectorRegistry, ConnectorRegistrationError } from '../../../src/source-resolver/connector-registry.js'
import { OmssCompatibilityAdapter } from '../../../src/source-resolver/compatibility-adapter.js'
import { SourceResolutionError, SourceResolver } from '../../../src/source-resolver/source-resolver.js'
import type { ConnectorDescriptor, PlaybackCandidate, ProviderConnector, ResolutionContext } from '../../../src/source-resolver/types.js'

const movie = { kind: 'movie' as const, tmdbId: '550' }
const context: ResolutionContext = { region: 'US' }

function connector(overrides: Partial<ProviderConnector> = {}, descriptorOverrides: Partial<ConnectorDescriptor> = {}): ProviderConnector {
  const descriptor: ConnectorDescriptor = {
    id: 'licensed-provider', name: 'Licensed Provider', version: '1', integration: 'documented-api',
    capabilities: { mediaKinds: ['movie', 'episode'], protocols: ['hls', 'dash'], regions: ['US'], audioTracks: true, subtitles: true },
    ...descriptorOverrides,
  }
  return {
    descriptor,
    discover: vi.fn(async () => ({ status: 'candidates' as const, candidates: [candidate()] })),
    authorize: vi.fn(async () => ({
      status: 'authorized' as const,
      authorization: { status: 'authorized' as const, method: 'partner-entitlement' as const, checkedAt: '2026-11-21T10:00:00.000Z', expiresAt: '2026-11-21T11:00:00.000Z', refreshable: true },
      clientPlaybackUrl: 'https://kinora.example/playback/opaque-id',
    })),
    ...overrides,
  }
}

function candidate(overrides: Partial<PlaybackCandidate> = {}): PlaybackCandidate {
  return {
    id: 'candidate-1',
    provider: { id: 'licensed-provider', name: 'Licensed Provider' },
    manifest: { url: 'https://upstream.example/master.m3u8', protocol: 'hls' },
    audioTracks: [{ language: 'en', label: 'English' }],
    subtitleTracks: [{ url: 'https://kinora.example/subtitles/sub-1', language: 'en', label: 'English', format: 'vtt' }],
    dimensions: { width: 1920, height: 1080 },
    bitrate: 4500000,
    codecs: ['avc1.640028', 'mp4a.40.2'],
    serverRequestHeaders: { Authorization: 'Bearer do-not-export', Cookie: 'private=1' },
    ...overrides,
  }
}

describe('ConnectorRegistry', () => {
  it('explicitly registers, lists, unregisters, and discovers connector capabilities', () => {
    const registry = new ConnectorRegistry()
    const movieOnly = connector({}, { capabilities: { mediaKinds: ['movie'], protocols: ['hls'], regions: ['US'], audioTracks: false, subtitles: false } })
    registry.register(movieOnly)
    expect(registry.get('licensed-provider')).toBe(movieOnly)
    expect(registry.descriptors()).toHaveLength(1)
    expect(registry.compatible(movie, 'US')).toEqual([movieOnly])
    expect(registry.compatible({ kind: 'episode', tmdbId: '1', season: 1, episode: 1 }, 'US')).toEqual([])
    expect(registry.compatible(movie, 'GB')).toEqual([])
    expect(registry.unregister('licensed-provider')).toBe(true)
    expect(registry.unregister('licensed-provider')).toBe(false)
  })

  it('rejects duplicate connector IDs', () => {
    const registry = new ConnectorRegistry()
    registry.register(connector())
    expect(() => registry.register(connector())).toThrow(ConnectorRegistrationError)
  })
})

describe('SourceResolver', () => {
  it('reports unsupported capabilities without calling unrelated connectors', async () => {
    const registry = new ConnectorRegistry()
    const discover = vi.fn()
    registry.register(connector({ discover }, { capabilities: { mediaKinds: ['episode'], protocols: ['hls'], regions: ['US'], audioTracks: false, subtitles: false } }))
    const result = await new SourceResolver(registry).resolve(movie, context)
    expect(discover).not.toHaveBeenCalled()
    expect(result.status).toBe('unavailable')
    expect(result.diagnostics[0].code).toBe('unsupported-capability')
  })

  it('handles a failed connector as partial when another connector returns an authorized source', async () => {
    const registry = new ConnectorRegistry()
    const failing = connector({ descriptor: { ...connector().descriptor, id: 'broken', name: 'Broken' }, discover: async () => { throw new Error('internal provider credentials must not leak') } })
    const working = connector()
    registry.register(failing)
    registry.register(working)
    const result = await new SourceResolver(registry).resolve(movie, context)
    expect(result.status).toBe('partial')
    expect(result.sources).toHaveLength(1)
    expect(result.diagnostics.some(item => item.code === 'connector-discovery-failed' && !item.message.includes('credentials'))).toBe(true)
  })

  it('does not normalize candidates unless authorization succeeds', async () => {
    const registry = new ConnectorRegistry()
    registry.register(connector({ authorize: async () => ({ status: 'required', reason: 'Sign in through provider' }) }))
    const result = await new SourceResolver(registry).resolve(movie, context)
    expect(result.sources).toEqual([])
    expect(result.diagnostics[0].code).toBe('authorization-required')
  })

  it('normalizes only the Kinora playback URL and preserves actual media metadata', async () => {
    const registry = new ConnectorRegistry()
    registry.register(connector())
    const result = await new SourceResolver(registry).resolve(movie, context)
    expect(result.status).toBe('completed')
    expect(result.sources[0]).toMatchObject({
      url: 'https://kinora.example/playback/opaque-id', protocol: 'hls', quality: '1080p',
      dimensions: { width: 1920, height: 1080 }, bitrate: 4500000,
      authorization: { status: 'authorized', method: 'partner-entitlement', refreshable: true },
    })
    const publicJson = JSON.stringify(result.sources)
    expect(publicJson).not.toContain('upstream.example')
    expect(publicJson).not.toContain('do-not-export')
    expect(publicJson).not.toContain('private=1')
  })

  it('keeps missing resolution metadata unknown and rejects credential-bearing client URLs', async () => {
    const registry = new ConnectorRegistry()
    registry.register(connector({
      discover: async () => ({ status: 'candidates', candidates: [candidate({ dimensions: undefined })] }),
      authorize: async () => ({
        status: 'authorized', authorization: { status: 'authorized', method: 'signed-playback', checkedAt: '2026-11-21T10:00:00.000Z', refreshable: false },
        clientPlaybackUrl: 'https://kinora.example/playback/opaque?token=secret',
      }),
    }))
    const result = await new SourceResolver(registry).resolve(movie, context)
    expect(result.sources).toEqual([])
    expect(result.diagnostics[0].code).toBe('unsafe-playback-url')

    const safeRegistry = new ConnectorRegistry()
    safeRegistry.register(connector({ discover: async () => ({ status: 'candidates', candidates: [candidate({ dimensions: undefined })] }) }))
    const safe = await new SourceResolver(safeRegistry).resolve(movie, context)
    expect(safe.sources[0].quality).toBe('Auto')
    expect(safe.sources[0].dimensions).toBeUndefined()
  })

  it('requires valid TMDB and episode identity', async () => {
    const resolver = new SourceResolver(new ConnectorRegistry())
    await expect(resolver.resolve({ kind: 'movie', tmdbId: 'x' }, context)).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(resolver.resolve({ kind: 'episode', tmdbId: '1', season: 1, episode: 0 }, context)).rejects.toBeInstanceOf(SourceResolutionError)
  })
})

describe('OMSS compatibility mapping', () => {
  it('maps authorized normalized playback into legacy ProviderResult and SourceResponse fields', async () => {
    const registry = new ConnectorRegistry()
    registry.register(connector())
    const resolver = new SourceResolver(registry, { compatibilityAdapter: new OmssCompatibilityAdapter() })
    const resolved = await resolver.resolve(movie, context)
    const providerResult = resolver.toProviderResult(resolved)
    expect(providerResult).toEqual({
      sources: [{
        url: 'https://kinora.example/playback/opaque-id', type: 'hls', quality: '1080p',
        audioTracks: [{ language: 'en', label: 'English' }],
        provider: { id: 'licensed-provider', name: 'Licensed Provider' },
      }],
      subtitles: [{ url: 'https://kinora.example/subtitles/sub-1', label: 'English', format: 'vtt' }],
      diagnostics: [],
    })
    const response = resolver.toSourceResponse(resolved, { responseId: 'legacy-id', expiresAt: '2026-11-21T11:00:00.000Z' })
    expect(response).toEqual({ responseId: 'legacy-id', expiresAt: '2026-11-21T11:00:00.000Z', ...providerResult })
  })

  it('keeps availability-only results out of legacy playable source arrays', async () => {
    const registry = new ConnectorRegistry()
    registry.register(connector({ discover: async () => ({ status: 'availability-only', offers: [{
      provider: { id: 'licensed-provider', name: 'Licensed Provider' }, region: 'US', accessType: 'subscription', availability: 'available', entitlementRequired: true,
      deepLink: 'https://provider.example/title/1',
    }] }) }))
    const result = await new SourceResolver(registry).resolve(movie, context)
    expect(result.offers).toHaveLength(1)
    expect(new OmssCompatibilityAdapter().toProviderResult(result).sources).toEqual([])
    expect(new OmssCompatibilityAdapter().toSourceResponse(result).sources).toEqual([])
  })

  it('sanitizes connector diagnostics, authorization reasons, offers, and subtitle URLs', async () => {
    const registry = new ConnectorRegistry()
    registry.register(connector({
      discover: async () => ({ status: 'candidates', candidates: [candidate({
        subtitleTracks: [
          { url: 'https://kinora.example/subtitles/safe', language: 'en', label: 'English', format: 'vtt' },
          { url: 'https://kinora.example/subtitles/private?token=secret', language: 'fr', label: 'French', format: 'vtt' },
        ],
      })], offers: [{
        provider: { id: 'untrusted', name: 'untrusted' }, region: 'US', accessType: 'subscription', availability: 'available',
        deepLink: 'https://provider.example/title?api_key=secret',
      }], diagnostics: [{ connectorId: 'spoofed', code: 'connector-discovery-failed', severity: 'error', message: 'token=secret' }] }),
      authorize: async () => ({ status: 'denied', reason: 'Bearer secret-token' }),
    }))
    const result = await new SourceResolver(registry).resolve(movie, context)
    expect(JSON.stringify(result)).not.toContain('secret')
    expect(result.offers[0].deepLink).toBeUndefined()
    expect(result.offers[0].provider).toEqual({ id: 'licensed-provider', name: 'Licensed Provider' })
    expect(result.diagnostics.every(item => item.connectorId === 'licensed-provider')).toBe(true)
    expect(result.diagnostics.map(item => item.message)).not.toContain('Bearer secret-token')
  })
})
