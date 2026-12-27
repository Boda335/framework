export class ConnectorRegistrationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ConnectorRegistrationError';
    }
}
/** Explicit registry for resolver connectors; intentionally separate from BaseProvider discovery. */
export class ConnectorRegistry {
    connectors = new Map();
    register(connector) {
        const { id, name, version, capabilities } = connector.descriptor;
        if (!id.trim() || !name.trim() || !version.trim())
            throw new ConnectorRegistrationError('Connector id, name, and version are required');
        if (this.connectors.has(id))
            throw new ConnectorRegistrationError(`Connector '${id}' is already registered`);
        if (!capabilities.mediaKinds.length || !capabilities.protocols.length)
            throw new ConnectorRegistrationError(`Connector '${id}' must declare media and protocol capabilities`);
        this.connectors.set(id, connector);
    }
    unregister(id) { return this.connectors.delete(id); }
    get(id) { return this.connectors.get(id); }
    list() { return [...this.connectors.values()]; }
    descriptors() { return this.list().map(connector => connector.descriptor); }
    supports(connector, request, region) {
        const { capabilities } = connector.descriptor;
        return capabilities.mediaKinds.includes(request.kind)
            && (!capabilities.regions || capabilities.regions.includes(region.toUpperCase()));
    }
    compatible(request, region) {
        return this.list().filter(connector => this.supports(connector, request, region));
    }
}
//# sourceMappingURL=connector-registry.js.map