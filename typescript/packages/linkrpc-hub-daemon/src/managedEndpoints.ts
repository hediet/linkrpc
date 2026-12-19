import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { z } from 'zod';
import type { LinkRpcConnection, StreamApi } from '@hediet/linkrpc';
import { ConsoleHost, consoleHandlers, type ConsoleClientMessage, type ConsoleExit, type ConsoleSize } from '@hediet/linkrpc-infra/console';
import {
    endpointDefinition,
    managedEndpointsInterface,
    type EndpointAddress,
    type EndpointDefinition,
    type EndpointStatus,
    type RunEvent,
    type RunParams,
    type WatchEvent,
} from './endpointInterface';
import { ManagedServiceSchema, type ManagedService } from './config';
import { writePrivateJson } from './discovery';
import { endpointDescriptor } from './participantDescriptors';
import { processSignals } from './processIo';
import { ScreenHistory } from './screenHistory';
import { ServiceSupervisor, type ServiceHost } from './supervisor';
import { ConnectionSupervisor } from './connectionSupervisor';
import type { LogLine, ServiceStatus } from './managementInterface';

const storedEndpoints = z.array(z.object({ definition: endpointDefinition, desired: z.boolean() }));
const finishedStates = new Set(['failed', 'stopped', 'disabled']);

interface Entry {
    definition: EndpointDefinition;
    desired: boolean;
    readonly instanceId: string;
    /** Owned by a `run` call: it is never persisted or restored. */
    readonly owned: boolean;
    readonly supervisor: ServiceSupervisor | ConnectionSupervisor;
    readonly console: ConsoleHost | undefined;
    readonly listeners: Set<() => void>;
    expiryTimer?: ReturnType<typeof setTimeout>;
    restarting?: boolean;
    removed: boolean;
}

export interface ManagedEndpointsOptions {
    readonly file: string;
    /** Default published endpoint service IDs: `<servicePrefix>/<sha256(namespace)>/<id>`. */
    readonly servicePrefix: string;
    /** Hub namespace root; explicit `serviceId` values must be strictly under `<hubServiceId>/`. */
    readonly hubServiceId?: string;
    readonly host: ServiceHost;
    /** Returns true when `serviceId` is already claimed outside managed endpoints (e.g. static config). */
    readonly isServiceIdTaken?: (serviceId: string) => boolean;
    /** Called whenever managed endpoints are added, removed, or change runtime state. */
    readonly onDidChange?: () => void;
}

export class ManagedEndpoints {
    private readonly _entries = new Map<string, Entry>();
    private _ops = Promise.resolve();
    private _closing = false;

    constructor(private readonly _options: ManagedEndpointsOptions) {}

    snapshot(): { definition: EndpointDefinition; desired: boolean }[] {
        return [...this._entries.values()]
            .filter(entry => !entry.owned && (entry.definition.persistent || entry.definition.expiresAtMs === undefined))
            .map(entry => ({ definition: entry.definition, desired: entry.desired }));
    }

    async restore(snapshot?: ReturnType<ManagedEndpoints['snapshot']>): Promise<void> {
        if (snapshot !== undefined) {
            for (const { definition, desired } of snapshot) {
                await this._restoreEntrySafe(definition, desired);
            }
            return;
        }
        let text: string;
        try { text = fs.readFileSync(this._options.file, 'utf8'); }
        catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
            throw error;
        }
        let parsed: ReturnType<typeof storedEndpoints.parse>;
        try {
            parsed = storedEndpoints.parse(JSON.parse(text));
        } catch (error) {
            this._options.host.log('managed', `failed to read ${this._options.file}: ${error instanceof Error ? error.message : String(error)}`);
            return;
        }
        const live = parsed.filter(({ definition }) => !expired(definition));
        if (live.length !== parsed.length) {
            try { writePrivateJson(this._options.file, live); }
            catch (error) { this._options.host.log('managed', `failed to prune expired endpoints: ${error}`); }
        }
        for (const { definition, desired } of live) {
            await this._restoreEntrySafe(definition, desired && definition.restart !== 'never');
        }
    }

    private async _restoreEntrySafe(definition: EndpointDefinition, desired: boolean): Promise<void> {
        if (expired(definition)) return;
        try {
            await this._restoreEntry(definition, desired);
        } catch (error) {
            this._options.host.log(
                'managed',
                `failed to restore endpoint "${definition.id}" (${definition.namespace}): ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    private async _restoreEntry(definition: EndpointDefinition, desired: boolean): Promise<void> {
        if (this._entries.has(key(definition))) throw new Error('Duplicate persisted endpoint');
        const entry = this._add(definition, desired, { owned: false });
        if (entry.desired) await entry.supervisor.sync();
    }

    register(connection: LinkRpcConnection, serviceId?: string): { dispose(): void } {
        return connection.register(managedEndpointsInterface, {
            consoles: consoleHandlers(address => {
                const console = this._get(address).console;
                if (!console) throw new Error(`Endpoint "${address.id}" is a connection and has no console`);
                return console;
            }),
            info: () => ({ hostname: os.hostname(), platform: process.platform, cwd: process.cwd(), servicePrefix: this._options.servicePrefix }),
            list: ({ namespace }) => this.list(namespace),
            create: ({ replace, ...definition }) => this._serialize(async () =>
                this._status(await this._create(definition, { owned: false, replace: replace ?? false }))),
            run: (params, _context, stream) => this._run(params, stream),
            watch: async (address, _context, stream) => {
                await this._watch(this._get(address), stream);
                return {};
            },
            start: address => this._serialize(async () => {
                const entry = this._get(address);
                requireLive(entry.definition);
                this._setDesired(entry, true);
                await entry.supervisor.update({ ...entry.supervisor.service, enabled: true });
                await entry.supervisor.sync();
                return this._status(entry);
            }),
            stop: address => this._serialize(async () => {
                const entry = this._get(address);
                this._setDesired(entry, false);
                await entry.supervisor.update({ ...entry.supervisor.service, enabled: false });
                if (!entry.definition.persistent) this._removeEntry(entry);
                return {};
            }),
            remove: address => this._serialize(async () => {
                const entry = this._get(address);
                this._entries.delete(key(entry.definition));
                try { this._save(); } catch (error) { this._entries.set(key(entry.definition), entry); throw error; }
                await entry.supervisor.dispose();
                this._removeEntry(entry);
                return {};
            }),
            configure: params => this._serialize(async () => {
                const entry = this._get(params);
                requireLive(entry.definition);
                if (entry.owned && params.persistent) throw new Error('A foreground (owned) endpoint cannot be persistent');
                const definition = {
                    ...entry.definition,
                    ...(params.persistent === undefined ? {} : { persistent: params.persistent }),
                    ...(params.restart === undefined ? {} : { restart: params.restart }),
                    ...(params.expiresAtMs === undefined ? {} : { expiresAtMs: params.expiresAtMs }),
                };
                requireLive(definition);
                const previous = entry.definition;
                entry.definition = definition;
                try { this._save(); } catch (error) { entry.definition = previous; throw error; }
                this._scheduleExpiry(entry);
                await entry.supervisor.update({ ...entry.supervisor.service, restart: definition.restart });
                this._changed(entry);
                return this._status(entry);
            }),
        }, serviceId === undefined ? undefined : { serviceId });
    }

    list(namespace?: string): EndpointStatus[] {
        return [...this._entries.values()].filter(entry => namespace === undefined || entry.definition.namespace === namespace)
            .map(entry => this._status(entry));
    }

    /** Managed endpoints projected as {@link ServiceStatus} rows for daemon status / UIs. */
    serviceStatuses(): ServiceStatus[] {
        const idCounts = new Map<string, number>();
        for (const entry of this._entries.values()) {
            idCounts.set(entry.definition.id, (idCounts.get(entry.definition.id) ?? 0) + 1);
        }
        return [...this._entries.values()].map(entry => {
            const { namespace, id, persistent, expiresAtMs } = entry.definition;
            const displayName = (idCounts.get(id) ?? 0) > 1 ? `${namespace}/${id}` : id;
            const runtime = entry.supervisor.status();
            return {
                ...runtime,
                name: displayName,
                source: 'managed' as const,
                managed: { namespace, id, instanceId: entry.instanceId, persistent, expiresAtMs },
            };
        });
    }

    hasService(name: string): boolean {
        return this._findByServiceName(name) !== undefined;
    }

    async setServiceEnabled(name: string, enabled: boolean): Promise<void> {
        await this._serialize(async () => {
            const entry = this._findByServiceName(name);
            if (!entry) throw new Error(`unknown service '${name}'`);
            if (enabled) {
                requireLive(entry.definition);
                this._setDesired(entry, true);
                await entry.supervisor.update({ ...entry.supervisor.service, enabled: true });
            } else {
                this._setDesired(entry, false);
                await entry.supervisor.update({ ...entry.supervisor.service, enabled: false });
            }
            this._changed(entry);
        });
    }

    async restartService(name: string): Promise<void> {
        await this._serialize(async () => {
            const entry = this._findByServiceName(name);
            if (!entry) throw new Error(`unknown service '${name}'`);
            requireLive(entry.definition);
            entry.restarting = true;
            try {
                await entry.supervisor.restart();
            } finally {
                entry.restarting = false;
                this._changed(entry);
            }
        });
    }

    getServiceLogs(name: string, limit?: number): LogLine[] {
        const entry = this._findByServiceName(name);
        if (!entry) throw new Error(`unknown service '${name}'`);
        return entry.supervisor.logs(limit);
    }

    private _findByServiceName(name: string): Entry | undefined {
        for (const entry of this._entries.values()) {
            const { namespace, id } = entry.definition;
            if (`${namespace}/${id}` === name) return entry;
        }
        for (const entry of this._entries.values()) {
            if (entry.definition.id === name) return entry;
        }
        return undefined;
    }

    async dispose(options: { readonly preserveServices?: boolean } = {}): Promise<void> {
        this._closing = true;
        await this._ops;
        await Promise.all([...this._entries.values()].map(entry => {
            clearTimeout(entry.expiryTimer);
            return options.preserveServices && entry.definition.expiresAtMs === undefined && entry.supervisor instanceof ServiceSupervisor
                ? entry.supervisor.detach()
                : entry.supervisor.dispose();
        }));
        for (const entry of this._entries.values()) entry.console?.close();
    }

    private async _run(
        { definition, owner = false, replace = false, console: attach }: RunParams,
        stream: StreamApi<ConsoleClientMessage, RunEvent>,
    ): Promise<{ exit: ConsoleExit | null }> {
        if (owner && definition.persistent) throw new Error('A foreground (owned) endpoint cannot be persistent');
        const entry = await this._serialize(async () => {
            stream.signal.throwIfAborted();
            return this._create(definition, { owned: owner, replace, ...(attach.size ? { size: attach.size } : {}) });
        });
        const sendStatus = () => { stream.send({ t: 'status', status: this._status(entry) }).catch(() => {}); };
        entry.listeners.add(sendStatus);
        try {
            sendStatus();
            return await entry.console!.attach(attach, stream);
        } finally {
            entry.listeners.delete(sendStatus);
            // Shutdown already disposes every supervisor. Otherwise cleanup owns
            // this exact instance, never a replacement using the same name.
            if (owner && !this._closing) {
                await this._serialize(async () => {
                    await entry.supervisor.dispose();
                    this._removeEntry(entry);
                });
            }
        }
    }

    private async _create(
        definition: EndpointDefinition,
        options: { readonly owned: boolean; readonly replace: boolean; readonly size?: ConsoleSize },
    ): Promise<Entry> {
        requireLive(definition);
        const entryKey = key(definition);
        const targetServiceId = this._serviceIdFor(definition);
        for (const [otherKey, other] of this._entries) {
            if (otherKey !== entryKey && other.supervisor.service.serviceId === targetServiceId) {
                throw new Error(`Service ID "${targetServiceId}" is already in use by endpoint "${other.definition.id}" in ${other.definition.namespace}`);
            }
        }
        if (this._options.isServiceIdTaken?.(targetServiceId)) {
            throw new Error(`Service ID "${targetServiceId}" is already in use by a configured service`);
        }
        const existing = this._entries.get(entryKey);
        if (existing) {
            if (!options.replace) throw new Error(`Endpoint "${definition.id}" already exists in ${definition.namespace}`);
            existing.console?.notice('Replaced by a new launch of the same endpoint.');
            await existing.supervisor.dispose();
            this._removeEntry(existing);
            requireLive(definition);
        }
        const entry = this._add(definition, true, options);
        try {
            this._save();
            await entry.supervisor.sync();
            return entry;
        } catch (error) {
            await entry.supervisor.dispose();
            this._removeEntry(entry);
            throw error;
        }
    }

    private async _watch(entry: Entry, stream: Pick<StreamApi<never, WatchEvent>, 'signal' | 'send'>): Promise<void> {
        let dirty = true;
        let wake: (() => void) | undefined;
        const notify = () => { dirty = true; wake?.(); };
        entry.listeners.add(notify);
        stream.signal.addEventListener('abort', notify);
        try {
            while (!stream.signal.aborted) {
                dirty = false;
                if (entry.removed) {
                    await stream.send({ t: 'removed' });
                    return;
                }
                await stream.send({ t: 'status', status: this._status(entry) });
                if (!dirty) await new Promise<void>(resolve => { wake = resolve; if (dirty || stream.signal.aborted) resolve(); });
                wake = undefined;
            }
        } finally {
            entry.listeners.delete(notify);
            stream.signal.removeEventListener('abort', notify);
        }
    }

    private _serviceIdFor(definition: EndpointDefinition): string {
        if (definition.serviceId !== undefined) {
            const explicit = definition.serviceId;
            const segments = explicit.split('/');
            if (segments.some(segment => segment.length === 0 || segment === '.' || segment === '..')) {
                throw new Error(`Invalid service ID "${explicit}"`);
            }
            const root = this._options.hubServiceId;
            if (root !== undefined && !explicit.startsWith(`${root}/`) && !root.startsWith(`${explicit}/`)) {
                throw new Error(`Service ID "${explicit}" must be under "${root}/" or an ancestor of "${root}"`);
            }
            return explicit;
        }
        const digest = createHash('sha256').update(definition.namespace).digest('hex');
        return `${this._options.servicePrefix}/${digest}/${definition.id}`;
    }

    private _add(definition: EndpointDefinition, desired: boolean, options: { readonly owned: boolean; readonly size?: ConsoleSize }): Entry {
        const digest = createHash('sha256').update(definition.namespace).digest('hex');
        const name = `${digest.slice(0, 16)}-${definition.id}`;
        const serviceId = this._serviceIdFor(definition);
        const source = definition.source;
        const service: ManagedService = {
            ...ManagedServiceSchema.parse({
                ...(source.kind === 'process' ? {
                    command: source.command, env: source.env, cwd: source.cwd,
                    readiness: source.readiness, rpc: source.rpc, tty: source.tty,
                } : { endpoint: source.endpoint }),
                enabled: desired, restart: definition.restart, serviceId,
                ...(definition.identitySlot !== undefined ? { identitySlot: definition.identitySlot } : {}),
            }),
            serviceId,
        };
        let entry: Entry;
        const host: ServiceHost = {
            openSocket: (socketName, socketService, onConnectionCountChanged) => this._options.host.openSocket(
                socketName, socketService, onConnectionCountChanged,
                endpointDescriptor(definition.id, definition.namespace, serviceId),
            ),
            log: (...args) => this._options.host.log(...args),
            output: (_name, stream, data) => entry.console?.output(stream, data),
            notice: (_name, text) => entry.console?.notice(text),
            processStarted: (_name, pid) => entry.console?.started(pid),
            processExited: (_name, exit) => entry.console?.exited(exit),
            ...(this._options.host.spawnPipe ? { spawnPipe: this._options.host.spawnPipe } : {}),
        };
        let supervisor: ServiceSupervisor | ConnectionSupervisor;
        let console: Entry['console'];
        if (source.kind === 'process') {
            const processSupervisor = new ServiceSupervisor(name, service, host, () => this._changed(entry));
            const size = source.tty ? options.size ?? { cols: 80, rows: 24 } : undefined;
            if (size) processSupervisor.resize(size);
            const consoleHost = new ConsoleHost({
                mode: source.tty ? 'tty' : 'pipe',
                signals: processSignals(source.tty),
                backend: processSupervisor,
                ...(size ? { size, history: new ScreenHistory(size) } : {}),
            });
            if (!desired) consoleHost.finish();
            supervisor = processSupervisor;
            console = consoleHost;
        } else {
            supervisor = new ConnectionSupervisor(name, service, host, () => this._changed(entry));
        }
        entry = { definition, desired, owned: options.owned, supervisor, console, instanceId: randomUUID(), listeners: new Set(), removed: false };
        this._entries.set(key(definition), entry);
        this._scheduleExpiry(entry);
        this._options.onDidChange?.();
        return entry;
    }

    private _scheduleExpiry(entry: Entry): void {
        clearTimeout(entry.expiryTimer);
        const { expiresAtMs } = entry.definition;
        if (expiresAtMs === undefined) return;
        entry.expiryTimer = setTimeout(() => {
            if (entry.removed || this._closing) return;
            if (!expired(entry.definition)) return this._scheduleExpiry(entry);
            // Don't queue termination behind an unrelated, possibly slow, endpoint launch.
            void this._expire(entry).catch(error => this._options.host.log('management', `Failed to expire "${entry.definition.id}": ${error}`));
        }, Math.min(expiresAtMs - Date.now(), 0x7fffffff));
    }

    private async _expire(entry: Entry): Promise<void> {
        entry.console?.notice('Endpoint lifetime expired.');
        await entry.supervisor.dispose();
        this._removeEntry(entry);
        if (entry.definition.persistent) this._save();
    }

    private _changed(entry: Entry): void {
        for (const listener of entry.listeners) listener();
        this._options.onDidChange?.();
        if (entry.restarting || !finishedStates.has(entry.supervisor.status().state)) return;
        entry.console?.finish();
        if (!this._closing && !entry.removed && !entry.definition.persistent) this._removeEntry(entry);
    }

    private _removeEntry(entry: Entry): void {
        if (entry.removed) return;
        clearTimeout(entry.expiryTimer);
        if (this._entries.get(key(entry.definition)) === entry) this._entries.delete(key(entry.definition));
        entry.removed = true;
        entry.console?.close();
        for (const listener of entry.listeners) listener();
        this._options.onDidChange?.();
    }

    private _get(address: EndpointAddress & { expectedInstanceId?: string }): Entry {
        const entry = this._entries.get(key(address));
        if (!entry) throw new Error(`Endpoint "${address.id}" not found in ${address.namespace}`);
        if (address.expectedInstanceId !== undefined && entry.instanceId !== address.expectedInstanceId) {
            throw new Error(`Endpoint "${address.id}" has been replaced`);
        }
        return entry;
    }

    private _status(entry: Entry): EndpointStatus {
        const source = entry.definition.source;
        return {
            namespace: entry.definition.namespace, id: entry.definition.id, instanceId: entry.instanceId,
            serviceId: entry.supervisor.service.serviceId, persistent: entry.definition.persistent,
            expiresAtMs: entry.definition.expiresAtMs,
            restart: entry.definition.restart, desired: entry.desired, owned: entry.owned, sourceKind: source.kind,
            rpc: source.kind === 'connection' || source.rpc,
            ...(entry.console ? { console: { mode: entry.console.mode } } : {}),
            runtime: entry.supervisor.status(),
        };
    }

    private _save(): void {
        writePrivateJson(this._options.file, [...this._entries.values()].filter(entry => entry.definition.persistent)
            .map(entry => ({ definition: entry.definition, desired: entry.desired })));
    }

    private _setDesired(entry: Entry, desired: boolean): void {
        const previous = entry.desired;
        entry.desired = desired;
        try { this._save(); } catch (error) { entry.desired = previous; throw error; }
    }

    private _serialize<T>(operation: () => Promise<T>): Promise<T> {
        if (this._closing) return Promise.reject(new Error('Daemon is stopping'));
        const result = this._ops.then(operation);
        this._ops = result.then(() => {}, error => this._options.host.log('management', String(error)));
        return result;
    }
}

function key(address: EndpointAddress): string { return JSON.stringify([address.namespace, address.id]); }

function expired({ expiresAtMs }: EndpointDefinition): boolean {
    return expiresAtMs !== undefined && expiresAtMs <= Date.now();
}

function requireLive(definition: EndpointDefinition): void {
    if (expired(definition)) throw new Error(`Endpoint "${definition.id}" has expired`);
}
