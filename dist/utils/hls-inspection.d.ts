export interface HlsManifestInspection {
    playlistType: 'master' | 'media' | 'unknown';
    variants: Array<{
        resolution: string | null;
        width: number | null;
        height: number | null;
        bandwidth: number | null;
        averageBandwidth: number | null;
        codecs: string | null;
        uri: string | null;
    }>;
    media: Array<{
        type: string | null;
        groupId: string | null;
        name: string | null;
        language: string | null;
        uri: string | null;
        default: boolean;
        autoselect: boolean;
    }>;
    keys: Array<{
        method: string | null;
        keyFormat: string | null;
        hasUri: boolean;
        ivPresent: boolean;
    }>;
    references: {
        segments: number;
        initializationSegments: number;
        subtitles: number;
        keys: number;
        playlists: number;
        unknown: number;
    };
}
export declare function inspectHlsManifest(manifest: string, baseUrl: string): HlsManifestInspection;
//# sourceMappingURL=hls-inspection.d.ts.map