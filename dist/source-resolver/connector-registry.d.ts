import type { ConnectorDescriptor, MediaRequest, ProviderConnector } from './types.js';
export declare class ConnectorRegistrationError extends Error {
    constructor(message: string);
}
/** Explicit registry for resolver connectors; intentionally separate from BaseProvider discovery. */
export declare class ConnectorRegistry {
    private readonly connectors;
    register(connector: ProviderConnector): void;
    unregister(id: string): boolean;
    get(id: string): ProviderConnector | undefined;
    list(): readonly ProviderConnector[];
    descriptors(): readonly ConnectorDescriptor[];
    supports(connector: ProviderConnector, request: MediaRequest, region: string): boolean;
    compatible(request: MediaRequest, region: string): readonly ProviderConnector[];
}
//# sourceMappingURL=connector-registry.d.ts.map