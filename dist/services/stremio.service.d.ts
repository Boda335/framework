import type { StremioAddonConfig, ProviderMediaObject, ProviderResult } from '../core/types/index.js';
import { ProxyService } from './proxy.service.js';
export declare class StremioService {
    private addons;
    private proxyService;
    constructor(addons: StremioAddonConfig[] | undefined, proxyService: ProxyService);
    hasEnabledAddons(): boolean;
    getMovieSources(media: ProviderMediaObject): Promise<ProviderResult>;
    getTVSources(media: ProviderMediaObject): Promise<ProviderResult>;
    private buildStremioId;
    private fetchStreams;
    private fetchAddonStreams;
    private inferSourceType;
    private inferQuality;
}
//# sourceMappingURL=stremio.service.d.ts.map