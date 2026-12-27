export interface HlsManifestInspection {
  playlistType: 'master' | 'media' | 'unknown'
  variants: Array<{ resolution: string | null; width: number | null; height: number | null; bandwidth: number | null; averageBandwidth: number | null; codecs: string | null; uri: string | null }>
  media: Array<{ type: string | null; groupId: string | null; name: string | null; language: string | null; uri: string | null; default: boolean; autoselect: boolean }>
  keys: Array<{ method: string | null; keyFormat: string | null; hasUri: boolean; ivPresent: boolean }>
  references: { segments: number; initializationSegments: number; subtitles: number; keys: number; playlists: number; unknown: number }
}

function attribute(line: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = line.match(new RegExp(`(?:^|[:,])\\s*${escaped}=(?:"([^"]*)"|([^,\\s]*))`, 'i'))
  return (match?.[1] ?? match?.[2])?.trim() || null
}

function numberAttribute(line: string, name: string): number | null {
  const value = attribute(line, name)
  if (value === null) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function safeReference(reference: string, baseUrl: string): string {
  try {
    const url = new URL(reference, baseUrl)
    return `${url.origin}${url.pathname}`
  } catch {
    return reference.split(/[?#]/, 1)[0] ?? ''
  }
}

export function inspectHlsManifest(manifest: string, baseUrl: string): HlsManifestInspection {
  const lines = manifest.split(/\r?\n/).map(line => line.trim())
  const variants: HlsManifestInspection['variants'] = []
  const media: HlsManifestInspection['media'] = []
  const keys: HlsManifestInspection['keys'] = []
  const references = { segments: 0, initializationSegments: 0, subtitles: 0, keys: 0, playlists: 0, unknown: 0 }
  let pendingVariant = false
  let expectingSegment = false
  let playlistType: HlsManifestInspection['playlistType'] = 'unknown'

  for (const line of lines) {
    if (!line) continue
    if (/^#EXT-X-STREAM-INF:/i.test(line)) {
      playlistType = 'master'
      pendingVariant = true
      const resolution = attribute(line, 'RESOLUTION')
      const dimensions = resolution?.match(/^(\d+)x(\d+)$/i)
      variants.push({ resolution, width: dimensions ? Number(dimensions[1]) : null, height: dimensions ? Number(dimensions[2]) : null, bandwidth: numberAttribute(line, 'BANDWIDTH'), averageBandwidth: numberAttribute(line, 'AVERAGE-BANDWIDTH'), codecs: attribute(line, 'CODECS'), uri: null })
      continue
    }
    if (/^#EXT-X-MEDIA:/i.test(line)) {
      const type = attribute(line, 'TYPE')
      const uri = attribute(line, 'URI')
      media.push({ type, groupId: attribute(line, 'GROUP-ID'), name: attribute(line, 'NAME'), language: attribute(line, 'LANGUAGE'), uri: uri ? safeReference(uri, baseUrl) : null, default: /(?:^|,)DEFAULT=YES(?:,|$)/i.test(line), autoselect: /(?:^|,)AUTOSELECT=YES(?:,|$)/i.test(line) })
      if (type?.toUpperCase() === 'SUBTITLES') references.subtitles++
      continue
    }
    if (/^#EXT-X-(?:SESSION-)?KEY:/i.test(line)) {
      keys.push({ method: attribute(line, 'METHOD'), keyFormat: attribute(line, 'KEYFORMAT'), hasUri: attribute(line, 'URI') !== null, ivPresent: attribute(line, 'IV') !== null })
      references.keys++
      continue
    }
    if (/^#EXT-X-MAP:/i.test(line)) { references.initializationSegments++; continue }
    if (/^#EXTINF:/i.test(line)) { playlistType = playlistType === 'master' ? 'master' : 'media'; expectingSegment = true; continue }
    if (line.startsWith('#')) continue
    if (pendingVariant) { variants[variants.length - 1]!.uri = safeReference(line, baseUrl); references.playlists++; pendingVariant = false }
    else if (expectingSegment) { references.segments++; expectingSegment = false }
    else references.unknown++
  }
  if (playlistType === 'unknown' && lines.some(line => /^#EXT-X-(?:TARGETDURATION|MEDIA-SEQUENCE|ENDLIST):?/i.test(line))) playlistType = 'media'
  return { playlistType, variants, media, keys, references }
}
