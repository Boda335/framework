function attribute(line, name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = line.match(new RegExp(`(?:^|[:,])\\s*${escaped}=(?:"([^"]*)"|([^,\\s]*))`, 'i'));
    return (match?.[1] ?? match?.[2])?.trim() || null;
}
function numberAttribute(line, name) {
    const value = attribute(line, name);
    if (value === null)
        return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}
function safeReference(reference, baseUrl) {
    try {
        const url = new URL(reference, baseUrl);
        return `${url.origin}${url.pathname}`;
    }
    catch {
        return reference.split(/[?#]/, 1)[0] ?? '';
    }
}
export function inspectHlsManifest(manifest, baseUrl) {
    const lines = manifest.split(/\r?\n/).map(line => line.trim());
    const variants = [];
    const media = [];
    const keys = [];
    const references = { segments: 0, initializationSegments: 0, subtitles: 0, keys: 0, playlists: 0, unknown: 0 };
    let pendingVariant = false;
    let expectingSegment = false;
    let playlistType = 'unknown';
    for (const line of lines) {
        if (!line)
            continue;
        if (/^#EXT-X-STREAM-INF:/i.test(line)) {
            playlistType = 'master';
            pendingVariant = true;
            const resolution = attribute(line, 'RESOLUTION');
            const dimensions = resolution?.match(/^(\d+)x(\d+)$/i);
            variants.push({ resolution, width: dimensions ? Number(dimensions[1]) : null, height: dimensions ? Number(dimensions[2]) : null, bandwidth: numberAttribute(line, 'BANDWIDTH'), averageBandwidth: numberAttribute(line, 'AVERAGE-BANDWIDTH'), codecs: attribute(line, 'CODECS'), uri: null });
            continue;
        }
        if (/^#EXT-X-MEDIA:/i.test(line)) {
            const type = attribute(line, 'TYPE');
            const uri = attribute(line, 'URI');
            media.push({ type, groupId: attribute(line, 'GROUP-ID'), name: attribute(line, 'NAME'), language: attribute(line, 'LANGUAGE'), uri: uri ? safeReference(uri, baseUrl) : null, default: /(?:^|,)DEFAULT=YES(?:,|$)/i.test(line), autoselect: /(?:^|,)AUTOSELECT=YES(?:,|$)/i.test(line) });
            if (type?.toUpperCase() === 'SUBTITLES')
                references.subtitles++;
            continue;
        }
        if (/^#EXT-X-(?:SESSION-)?KEY:/i.test(line)) {
            keys.push({ method: attribute(line, 'METHOD'), keyFormat: attribute(line, 'KEYFORMAT'), hasUri: attribute(line, 'URI') !== null, ivPresent: attribute(line, 'IV') !== null });
            references.keys++;
            continue;
        }
        if (/^#EXT-X-MAP:/i.test(line)) {
            references.initializationSegments++;
            continue;
        }
        if (/^#EXTINF:/i.test(line)) {
            playlistType = playlistType === 'master' ? 'master' : 'media';
            expectingSegment = true;
            continue;
        }
        if (line.startsWith('#'))
            continue;
        if (pendingVariant) {
            variants[variants.length - 1].uri = safeReference(line, baseUrl);
            references.playlists++;
            pendingVariant = false;
        }
        else if (expectingSegment) {
            references.segments++;
            expectingSegment = false;
        }
        else
            references.unknown++;
    }
    if (playlistType === 'unknown' && lines.some(line => /^#EXT-X-(?:TARGETDURATION|MEDIA-SEQUENCE|ENDLIST):?/i.test(line)))
        playlistType = 'media';
    return { playlistType, variants, media, keys, references };
}
//# sourceMappingURL=hls-inspection.js.map