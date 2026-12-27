import { BaseProvider } from './base-provider.js'
import * as fs from 'fs/promises'
import * as path from 'path'
import { pathToFileURL } from 'url'
import { OMSSConfig } from '../core/types/index.js'

export interface ProviderRegistryConfig {
    proxyBaseUrl?: string
    host?: string
    port?: number
    protocol?: 'http' | 'https'
    proxyConfig?: OMSSConfig['proxyConfig']
}

export class ProviderRegistry {
    private providers: Map<string, BaseProvider> = new Map()
    private readonly discoveredEntries = new Set<string>()
    private readonly discoveredClasses = new WeakSet<Function>()

    constructor(config?: ProviderRegistryConfig) {
        // Set proxy configuration for all providers
        if (config) {
            BaseProvider.setProxyConfig({
                baseUrl: config.proxyBaseUrl,
                host: config.host,
                port: config.port,
                protocol: config.protocol,
                proxyConfig: config.proxyConfig,
            })

            if (config.proxyConfig) {
                BaseProvider.setGlobalProxyConfig(config.proxyConfig)
            }
        }
    }

    /**
     * Register a provider instance
     */
    register(provider: BaseProvider): void {
        if (this.providers.has(provider.id)) {
            throw new Error(`Provider with id '${provider.id}' is already registered`)
        }
        this.providers.set(provider.id, provider)
        console.log(`[ProviderRegistry] Registered provider: ${provider.name} (${provider.id})`)
    }

    /**
     * Unregister a provider
     */
    unregister(providerId: string): boolean {
        return this.providers.delete(providerId)
    }
    /** Load provider classes exported from a single entry module. */
    private async loadProviderEntry(filePath: string): Promise<void> {
        const absolutePath = path.resolve(filePath)
        if (this.discoveredEntries.has(absolutePath)) return
        this.discoveredEntries.add(absolutePath)

        try {
            const module = await import(pathToFileURL(absolutePath).href)
            const seenInModule = new Set<Function>()
            for (const [name, exported] of Object.entries(module)) {
                if (typeof exported !== 'function' || !exported.prototype) continue
                if (!BaseProvider.prototype.isPrototypeOf(exported.prototype)) continue
                if (seenInModule.has(exported) || this.discoveredClasses.has(exported)) continue
                seenInModule.add(exported)
                this.discoveredClasses.add(exported)

                try {
                    this.register(new (exported as { new (): BaseProvider })())
                } catch (error) {
                    console.error(`[ProviderRegistry] Failed to instantiate ${name} from ${absolutePath}:`, error)
                }
            }
        } catch (error) {
            console.error(`[ProviderRegistry] Failed to load provider from ${absolutePath}:`, error)
        }
    }

    /** Auto-discover providers recursively, treating package index files as the sole entrypoint. */
    async discoverProviders(directory: string): Promise<void> {
        const absoluteDir = path.resolve(directory)
        let entries: import('fs').Dirent[]
        try {
            entries = await fs.readdir(absoluteDir, { withFileTypes: true })
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                console.warn(`[ProviderRegistry] Directory does not exist: ${absoluteDir}`)
            } else {
                console.error(`[ProviderRegistry] Failed to discover providers in ${absoluteDir}:`, error)
            }
            return
        }

        const usable = (name: string) =>
            (name.endsWith('.js') || name.endsWith('.ts')) &&
            !name.includes('.test.') && !name.includes('.spec.') &&
            !name.endsWith('.d.ts')

        // Provider packages expose one public entrypoint. Never descend into
        // parsers/utils once an index module identifies the package boundary.
        const indexFile = ['index.js', 'index.ts'].find((name) => entries.some((entry) => entry.isFile() && entry.name === name))
        if (indexFile) {
            await this.loadProviderEntry(path.join(absoluteDir, indexFile))
            return
        }

        for (const entry of entries) {
            const fullPath = path.join(absoluteDir, entry.name)
            if (entry.isDirectory()) {
                await this.discoverProviders(fullPath)
            } else if (entry.isFile() && usable(entry.name)) {
                await this.loadProviderEntry(fullPath)
            }
        }
    }

    /**
     * Get all providers
     */
    getProviders(): BaseProvider[] {
        return Array.from(this.providers.values())
    }

    /**
     * Get provider by ID
     */
    getProvider(id: string): BaseProvider | undefined {
        return this.providers.get(id)
    }

    /**
     * Get enabled providers only
     */
    getEnabledProviders(): BaseProvider[] {
        return this.getProviders().filter((p) => p.enabled)
    }

    /**
     * Check if a provider exists
     */
    hasProvider(id: string): boolean {
        return this.providers.has(id)
    }

    /**
     * Get provider count
     */
    get count(): number {
        return this.providers.size
    }

    /**
     * Health check all providers
     */
    async healthCheckAll(): Promise<Map<string, boolean>> {
        const results = new Map<string, boolean>()

        for (const provider of this.providers.values()) {
            try {
                const healthy = await provider.healthCheck()
                results.set(provider.id, healthy)
            } catch (error) {
                results.set(provider.id, false)
            }
        }

        return results
    }

    /**
     * List all registered provider IDs
     */
    listProviders(): string[] {
        return Array.from(this.providers.keys())
    }

    /**
     * Clear all providers
     */
    clear(): void {
        this.providers.clear()
        console.log('[ProviderRegistry] Cleared all providers')
    }
}
