import type { ConnectorDescriptor, MediaRequest, ProviderConnector } from './types.js'

export class ConnectorRegistrationError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'ConnectorRegistrationError'
    }
}

/** Explicit registry for resolver connectors; intentionally separate from BaseProvider discovery. */
export class ConnectorRegistry {
    private readonly connectors = new Map<string, ProviderConnector>()

    register(connector: ProviderConnector): void {
        const { id, name, version, capabilities } = connector.descriptor
        if (!id.trim() || !name.trim() || !version.trim()) throw new ConnectorRegistrationError('Connector id, name, and version are required')
        if (this.connectors.has(id)) throw new ConnectorRegistrationError(`Connector '${id}' is already registered`)
        if (!capabilities.mediaKinds.length || !capabilities.protocols.length) throw new ConnectorRegistrationError(`Connector '${id}' must declare media and protocol capabilities`)
        this.connectors.set(id, connector)
    }

    unregister(id: string): boolean { return this.connectors.delete(id) }
    get(id: string): ProviderConnector | undefined { return this.connectors.get(id) }
    list(): readonly ProviderConnector[] { return [...this.connectors.values()] }
    descriptors(): readonly ConnectorDescriptor[] { return this.list().map(connector => connector.descriptor) }

    supports(connector: ProviderConnector, request: MediaRequest, region: string): boolean {
        const { capabilities } = connector.descriptor
        return capabilities.mediaKinds.includes(request.kind)
            && (!capabilities.regions || capabilities.regions.includes(region.toUpperCase()))
    }

    compatible(request: MediaRequest, region: string): readonly ProviderConnector[] {
        return this.list().filter(connector => this.supports(connector, request, region))
    }
}
