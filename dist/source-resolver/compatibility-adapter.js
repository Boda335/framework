import { randomUUID } from 'node:crypto';
function toSource(source) {
    return {
        url: source.url,
        type: source.protocol,
        quality: source.quality,
        audioTracks: source.audioTracks.map(track => ({ language: track.language, label: track.label })),
        provider: { ...source.provider },
    };
}
function toSubtitle(source) {
    return { url: source.url, label: source.label, format: source.format };
}
function toDiagnostic(item) {
    const code = item.severity === 'error' ? 'PROVIDER_ERROR' : 'PARTIAL_SCRAPE';
    return { code, message: `[${item.connectorId}] ${item.message}`, field: item.connectorId, severity: item.severity };
}
/** Maps already-authorized resolver output to the existing OMSS response types. */
export class OmssCompatibilityAdapter {
    toProviderResult(result) {
        const sources = result.sources.map(toSource);
        const subtitlesByUrl = new Map();
        for (const source of result.sources)
            for (const subtitle of source.subtitles) {
                if (!subtitlesByUrl.has(subtitle.url))
                    subtitlesByUrl.set(subtitle.url, toSubtitle(subtitle));
            }
        return { sources, subtitles: [...subtitlesByUrl.values()], diagnostics: result.diagnostics.map(toDiagnostic) };
    }
    toSourceResponse(result, options = {}) {
        const mapped = this.toProviderResult(result);
        return {
            responseId: options.responseId ?? randomUUID(),
            expiresAt: options.expiresAt ?? new Date(Date.now() + 5 * 60 * 1000).toISOString(),
            sources: mapped.sources,
            subtitles: mapped.subtitles,
            diagnostics: mapped.diagnostics,
        };
    }
}
//# sourceMappingURL=compatibility-adapter.js.map