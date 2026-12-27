import { randomUUID } from 'node:crypto'
import type { AudioTrack, Diagnostic, ProviderResult, Source, SourceResponse, Subtitle } from '../core/types/index.js'
import type { CompatibilityAdapter, NormalizedPlaybackSource, ResolutionDiagnostic, ResolutionResult } from './types.js'

function toSource(source: NormalizedPlaybackSource): Source {
    return {
        url: source.url,
        type: source.protocol,
        quality: source.quality,
        audioTracks: source.audioTracks.map(track => ({ language: track.language, label: track.label })) as AudioTrack[],
        provider: { ...source.provider },
    }
}

function toSubtitle(source: NormalizedPlaybackSource['subtitles'][number]): Subtitle {
    return { url: source.url, label: source.label, format: source.format }
}

function toDiagnostic(item: ResolutionDiagnostic): Diagnostic {
    const code: Diagnostic['code'] = item.severity === 'error' ? 'PROVIDER_ERROR' : 'PARTIAL_SCRAPE'
    return { code, message: `[${item.connectorId}] ${item.message}`, field: item.connectorId, severity: item.severity }
}

/** Maps already-authorized resolver output to the existing OMSS response types. */
export class OmssCompatibilityAdapter implements CompatibilityAdapter {
    toProviderResult(result: ResolutionResult): ProviderResult {
        const sources = result.sources.map(toSource)
        const subtitlesByUrl = new Map<string, Subtitle>()
        for (const source of result.sources) for (const subtitle of source.subtitles) {
            if (!subtitlesByUrl.has(subtitle.url)) subtitlesByUrl.set(subtitle.url, toSubtitle(subtitle))
        }
        return { sources, subtitles: [...subtitlesByUrl.values()], diagnostics: result.diagnostics.map(toDiagnostic) }
    }

    toSourceResponse(result: ResolutionResult, options: { responseId?: string; expiresAt?: string } = {}): SourceResponse {
        const mapped = this.toProviderResult(result)
        return {
            responseId: options.responseId ?? randomUUID(),
            expiresAt: options.expiresAt ?? new Date(Date.now() + 5 * 60 * 1000).toISOString(),
            sources: mapped.sources,
            subtitles: mapped.subtitles,
            diagnostics: mapped.diagnostics,
        }
    }
}
