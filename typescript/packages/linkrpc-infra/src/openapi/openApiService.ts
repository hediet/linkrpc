import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import {
    InterfaceDefinition, requestType, RpcError, schemaToZod,
    type LinkRpcInterfaceSchema, type LinkRpcJsonSchema, type MemberMap,
} from '@hediet/linkrpc';
import { z } from 'zod';
import type { Catalog } from './catalog';
import { enabledBySchema, httpError, openApiCatalogInterface } from './interface';
import { HttpHostError, HttpOperationError, invokeOperation, type OpenApiAdapter } from './httpOperation';
import type { InterfaceIndexEntry } from './catalogFormat';

/** Where the service can register interfaces: one hub connection (e.g. `ParticipantServices`). */
export interface InterfaceRegistry {
    register(definition: InterfaceDefinition<MemberMap>, handlers: Record<string, unknown>): { dispose(): void };
}

interface CatalogState {
    readonly enabled: readonly string[];
    readonly disabled: readonly string[];
}

interface LoadedInterface {
    readonly definition: InterfaceDefinition<MemberMap>;
    readonly handlers: Record<string, unknown>;
}

/**
 * Serves a {@link Catalog}: `openapi.catalog` always, generated interfaces while they are enabled.
 * Persistent choices live in a small JSON state file, so they survive restarts and redeployments.
 */
export class OpenApiService {
    /** `adapterFor` picks the transport per interface, e.g. by the token audience in `entry.transport`. */
    static async create(options: {
        readonly catalog: Catalog;
        readonly adapterFor: (entry: InterfaceIndexEntry) => OpenApiAdapter;
        readonly statePath: string;
    }): Promise<OpenApiService> {
        const state = await readState(options.statePath);
        const service = new OpenApiService(options.catalog, options.adapterFor, options.statePath, state);
        for (const id of [...state.enabled, ...state.disabled]) {
            if (options.catalog.get(id) === undefined) console.error(`openapi: ignoring unknown interface ${id} in ${options.statePath}`);
        }
        return service;
    }

    private readonly _sessionEnabled = new Set<string>();
    private readonly _sessionDisabled = new Set<string>();
    private readonly _loaded = new Map<string, Promise<LoadedInterface>>();
    private readonly _attachments = new Set<Attachment>();

    private constructor(
        private readonly _catalog: Catalog,
        private readonly _adapterFor: (entry: InterfaceIndexEntry) => OpenApiAdapter,
        private readonly _statePath: string,
        private _state: CatalogState,
    ) { }

    /** Registers `openapi.catalog` and every enabled interface on a connection, and keeps it in sync until disposed. */
    async attach(registry: InterfaceRegistry): Promise<{ dispose(): void }> {
        const attachment = new Attachment(registry);
        attachment.add('openapi.catalog', registry.register(openApiCatalogInterface as unknown as InterfaceDefinition<MemberMap>, {
            search: async ({ text, limit }: { text: string; limit?: number }) => ({
                methods: this._catalog.search(text, limit ?? 50).map(hit => ({ ...hit, enabled: this.enabledBy(hit.interfaceId) !== undefined })),
            }),
            listInterfaces: async ({ enabledOnly }: { enabledOnly?: boolean }) => ({
                interfaces: this._catalog.index.interfaces.flatMap(entry => {
                    const enabledBy = this.enabledBy(entry.id);
                    if (enabledOnly === true && enabledBy === undefined) return [];
                    return [{
                        id: entry.id,
                        ...(entry.title === undefined ? {} : { title: entry.title }),
                        version: entry.version,
                        methodCount: entry.methods.length,
                        ...(enabledBy === undefined ? {} : { enabledBy }),
                    }];
                }),
            }),
            describe: async ({ interfaceId }: { interfaceId: string }) => ({ schema: (await this._load(interfaceId)).definition.toSchema() }),
            enable: async ({ interfaceIds, persist }: { interfaceIds: string[]; persist?: boolean }) => ({ enabled: await this.enable(interfaceIds, persist ?? false) }),
            disable: async ({ interfaceIds, persist }: { interfaceIds: string[]; persist?: boolean }) => ({ disabled: await this.disable(interfaceIds, persist ?? false) }),
        }));
        this._attachments.add(attachment);
        for (const id of this.enabledIds()) await this._register(attachment, id);
        return {
            dispose: () => {
                this._attachments.delete(attachment);
                attachment.dispose();
            },
        };
    }

    enabledBy(interfaceId: string): z.infer<typeof enabledBySchema> | undefined {
        if (this._catalog.get(interfaceId) === undefined) return undefined;
        if (this._sessionDisabled.has(interfaceId)) return undefined;
        if (this._sessionEnabled.has(interfaceId)) return 'session';
        if (this._state.disabled.includes(interfaceId)) return undefined;
        if (this._state.enabled.includes(interfaceId)) return 'persistent';
        if (this._catalog.index.load === 'all') return 'all';
        return this._catalog.index.defaultEnabled.includes(interfaceId) ? 'default' : undefined;
    }

    enabledIds(): string[] {
        return this._catalog.index.interfaces.map(entry => entry.id).filter(id => this.enabledBy(id) !== undefined);
    }

    async enable(interfaceIds: readonly string[], persist: boolean): Promise<string[]> {
        this._assertKnown(interfaceIds);
        await Promise.all(interfaceIds.map(id => this._load(id)));
        for (const id of interfaceIds) {
            this._sessionDisabled.delete(id);
            if (persist) this._sessionEnabled.delete(id);
            else if (this.enabledBy(id) === undefined) this._sessionEnabled.add(id);
        }
        if (persist) {
            await this._saveState({
                enabled: unique([...this._state.enabled, ...interfaceIds.filter(id => !this._isEnabledWithoutState(id))]),
                disabled: this._state.disabled.filter(id => !interfaceIds.includes(id)),
            });
        }
        for (const attachment of this._attachments) {
            for (const id of interfaceIds) await this._register(attachment, id);
        }
        return this.enabledIds();
    }

    async disable(interfaceIds: readonly string[], persist: boolean): Promise<string[]> {
        this._assertKnown(interfaceIds);
        for (const id of interfaceIds) {
            this._sessionEnabled.delete(id);
            if (!persist) this._sessionDisabled.add(id);
        }
        if (persist) {
            for (const id of interfaceIds) this._sessionDisabled.delete(id);
            await this._saveState({
                enabled: this._state.enabled.filter(id => !interfaceIds.includes(id)),
                disabled: unique([...this._state.disabled, ...interfaceIds.filter(id => this._isEnabledWithoutState(id))]),
            });
        }
        for (const attachment of this._attachments) {
            for (const id of interfaceIds) attachment.remove(id);
        }
        return [...interfaceIds];
    }

    private _isEnabledWithoutState(interfaceId: string): boolean {
        return this._catalog.index.load === 'all' || this._catalog.index.defaultEnabled.includes(interfaceId);
    }

    private _assertKnown(interfaceIds: readonly string[]): void {
        const unknown = interfaceIds.filter(id => this._catalog.get(id) === undefined);
        if (unknown.length > 0) throw new RpcError(`Unknown interfaces: ${unknown.join(', ')}. Find them with search or listInterfaces.`, -32602);
    }

    private async _register(attachment: Attachment, interfaceId: string): Promise<void> {
        if (attachment.has(interfaceId) || this.enabledBy(interfaceId) === undefined) return;
        const loaded = await this._load(interfaceId);
        if (attachment.has(interfaceId) || !this._attachments.has(attachment)) return;
        attachment.add(interfaceId, attachment.registry.register(loaded.definition, loaded.handlers));
    }

    private _load(interfaceId: string): Promise<LoadedInterface> {
        let loaded = this._loaded.get(interfaceId);
        if (loaded === undefined) {
            loaded = this._catalog.expand(interfaceId).then(({ schema, bindings }) => ({
                definition: definitionFromSchema(schema),
                handlers: this._handlers(schema, bindings),
            }));
            loaded.catch(() => this._loaded.delete(interfaceId));
            this._loaded.set(interfaceId, loaded);
        }
        return loaded;
    }

    private _handlers(schema: LinkRpcInterfaceSchema, bindings: Awaited<ReturnType<Catalog['expand']>>['bindings']): Record<string, unknown> {
        const adapter = this._adapterFor(this._catalog.get(schema.id)!);
        const handlers: Record<string, unknown> = {};
        for (const name of Object.keys(schema.methods)) {
            const binding = bindings[name]!;
            handlers[name] = async (params: Record<string, unknown>, _context: unknown, stream: { signal: AbortSignal; send(message: unknown): Promise<void> }) => {
                try {
                    return await invokeOperation(adapter, binding, params, {
                        signal: stream.signal,
                        ...(binding.lro === undefined ? {} : {
                            onProgress: progress => {
                                stream.send(progress).catch(() => { /* the caller went away */ });
                            },
                        }),
                    });
                } catch (error) {
                    if (error instanceof HttpOperationError) return httpError.create(error.data);
                    if (error instanceof HttpHostError) throw new RpcError(error.message, -32602);
                    throw error;
                }
            };
        }
        return handlers;
    }

    private async _saveState(state: CatalogState): Promise<void> {
        await mkdir(path.dirname(this._statePath), { recursive: true });
        const temporary = `${this._statePath}.${process.pid}.tmp`;
        await writeFile(temporary, `${JSON.stringify(state, undefined, 4)}\n`);
        await rename(temporary, this._statePath);
        this._state = state;
    }
}

/** The registrations of one connection. */
class Attachment {
    private readonly _registrations = new Map<string, { dispose(): void }>();

    constructor(readonly registry: InterfaceRegistry) { }

    has(id: string): boolean {
        return this._registrations.has(id);
    }

    add(id: string, registration: { dispose(): void }): void {
        this._registrations.set(id, registration);
    }

    remove(id: string): void {
        this._registrations.get(id)?.dispose();
        this._registrations.delete(id);
    }

    dispose(): void {
        for (const registration of this._registrations.values()) registration.dispose();
        this._registrations.clear();
    }
}

/**
 * Like `interfaceFromSchema`, but validates params: each method's validator is compiled on first use,
 * from only the components its params reach. (`interfaceFromSchema` checks all components once per
 * declared error, which is quadratic for interfaces with hundreds of methods.)
 */
export function definitionFromSchema(schema: LinkRpcInterfaceSchema): InterfaceDefinition<MemberMap> {
    const components = schema.components?.schemas ?? {};
    const members: MemberMap = {};
    for (const [name, method] of Object.entries(schema.methods)) {
        const params = z.lazy(() => schemaToZod(method.params, reachableComponents(method.params, components)));
        const member = requestType(params, z.unknown()).withErrors([httpError]);
        members[name] = method.serverStream === undefined ? member : member.withStream({ server: z.unknown() });
    }
    return new InterfaceDefinition(
        { id: schema.id, ...(schema.description === undefined ? {} : { description: schema.description }) },
        members,
        { frozenSchema: schema },
    );
}

function reachableComponents(root: LinkRpcJsonSchema, components: Readonly<Record<string, LinkRpcJsonSchema>>): Record<string, LinkRpcJsonSchema> {
    const result: Record<string, LinkRpcJsonSchema> = {};
    const visit = (value: unknown) => {
        if (Array.isArray(value)) {
            value.forEach(visit);
        } else if (value !== null && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) {
                if (key === '$ref' && typeof child === 'string' && child.startsWith('#/components/schemas/')) {
                    const name = child.slice('#/components/schemas/'.length);
                    if (Object.hasOwn(result, name) || !Object.hasOwn(components, name)) continue;
                    result[name] = components[name]!;
                    visit(result[name]);
                } else {
                    visit(child);
                }
            }
        }
    };
    visit(root);
    return result;
}

async function readState(statePath: string): Promise<CatalogState> {
    let text: string;
    try {
        text = await readFile(statePath, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { enabled: [], disabled: [] };
        throw error;
    }
    const parsed = z.object({ enabled: z.array(z.string()).default([]), disabled: z.array(z.string()).default([]) }).parse(JSON.parse(text));
    return parsed;
}

function unique<T>(values: readonly T[]): T[] {
    return [...new Set(values)];
}
