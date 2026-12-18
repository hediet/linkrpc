import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createMemoryPrincipal, directoryInterface, ErrorCode, issueCapability } from '@hediet/linkrpc';
import { walkHub } from '@hediet/linkrpc/hub/common';
import { connectToHub, formatEndpointUri } from '@hediet/linkrpc/node';
import { HubConfigSchema, runHub } from '@hediet/linkrpc-hub';
import { createApprovalClient } from '@hediet/linkrpc-infra/approval';
import { loggingInterface } from '@hediet/linkrpc-infra/logging';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CallRecord, connectToHubManagement, connectToLocalHub, type DaemonStatus, type ServiceStatus } from './client';
import { HubDaemon } from './daemon';
import { cliScript } from './packageInfo';
import { HubHome } from './paths';
import { AlreadyRunningError } from './singleInstance';
import { bridgeStdioToLocalHub } from './stdioBridge';
// @ts-expect-error -- plain ESM test fixture without declarations
import { echoInterface } from './test/echoInterface.mjs';

const echoService = fileURLToPath(new URL('./test/echoService.mjs', import.meta.url));

function service(env: Record<string, string>, extra: object = {}): object {
    return { command: [process.execPath, echoService], env, ...extra };
}

async function waitFor<T>(probe: () => T | undefined | false | Promise<T | undefined | false>, what: string, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await probe();
        if (value !== undefined && value !== false) return value;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`timed out waiting for ${what}`);
}

describe('HubDaemon', () => {
    let dir: string;
    let home: HubHome;
    let daemon: HubDaemon | undefined;

    const serviceStatus = (name: string): ServiceStatus | undefined =>
        daemon!.status().services.find(s => s.name === name);
    const running = (name: string) => waitFor(() => {
        const status = serviceStatus(name);
        return status?.state === 'running' ? status : undefined;
    }, `${name} to run`);
    const writeConfig = (config: object) => fs.writeFileSync(home.configFile, JSON.stringify(config, null, 4));
    const echo = async (name: string): Promise<{ text: string; pid: number; }> => {
        const hub = await connectToLocalHub({ home });
        try {
            return await hub.connection.service(`hub/${name}`).get(echoInterface).echo({ text: 'hi' });
        } finally {
            hub.close();
        }
    };
    /**
     * Running and answering calls. A service is `running` once it connected,
     * which can be before it claimed `hub/<name>`; until then such calls reach
     * the hub's own `hub` services and fail with "Method not found".
     */
    const serving = async (name: string): Promise<ServiceStatus> => {
        const status = await running(name);
        await waitFor(() => echo(name).then(() => true, () => false), `${name} to answer calls`);
        return status;
    };

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lrh-'));
        home = HubHome.at(dir);
        daemon = await HubDaemon.start({ home });
    });

    afterEach(async () => {
        await daemon?.shutdown();
        daemon = undefined;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('starts configured services, lets applications call them, and restarts only what changed', async () => {
        writeConfig({ services: { a: service({ ECHO_PREFIX: 'a:' }), b: service({ ECHO_PREFIX: 'b:' }) } });
        const a = await serving('a');
        const b = await serving('b');
        expect(await echo('a')).toEqual({ text: 'a:hi', pid: a.pid });
        expect(await echo('b')).toEqual({ text: 'b:hi', pid: b.pid });

        writeConfig({ services: { a: service({ ECHO_PREFIX: 'a:' }), b: service({ ECHO_PREFIX: 'B:' }) } });
        const restartedB = await waitFor(() => {
            const status = serviceStatus('b');
            return status?.state === 'running' && status.pid !== b.pid ? status : undefined;
        }, 'b to restart');
        await serving('b');
        expect(await echo('b')).toEqual({ text: 'B:hi', pid: restartedB.pid });
        expect(serviceStatus('a')?.pid).toBe(a.pid);

        writeConfig({ services: { a: service({ ECHO_PREFIX: 'a:' }) } });
        await waitFor(() => serviceStatus('b') === undefined, 'b to be removed');
        expect(serviceStatus('a')?.pid).toBe(a.pid);
    });

    it('keeps the running configuration when the file becomes invalid', async () => {
        writeConfig({ services: { a: service({}) } });
        const a = await running('a');
        fs.appendFileSync(home.configFile, '\n}}');
        const error = await waitFor(() => daemon!.status().config.error, 'the config error');
        expect(error).toMatch(/invalid JSON/);
        expect(serviceStatus('a')).toMatchObject({ state: 'running', pid: a.pid });
    });

    it('applies restart policies and start timeouts', async () => {
        writeConfig({
            services: {
                never: service({ ECHO_FAIL_AT_START: '1' }, { restart: 'never' }),
                retried: service({ ECHO_FAIL_AT_START: '1' }),
                silent: { command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], startTimeoutMs: 300, restart: 'never' },
                spawned: { command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], readiness: 'spawned', stopTimeoutMs: 200 },
            },
        });
        expect(await waitFor(() => serviceStatus('never')?.state === 'failed' && serviceStatus('never'), 'never to fail'))
            .toMatchObject({ error: 'exited with code 7', lastExit: { code: 7 } });
        await waitFor(() => (serviceStatus('retried')?.restarts ?? 0) >= 1, 'retried to restart');
        expect(await waitFor(() => serviceStatus('silent')?.state === 'failed' && serviceStatus('silent'), 'silent to fail'))
            .toMatchObject({ error: 'did not connect to the hub within 300 ms' });
        await running('spawned');
    });

    it('passes arguments verbatim and keeps exited one-shot services down on in-place edits', async () => {
        const printArgs = ['node', '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'a b', 'x&echo INJECTED', '%PATH%'];
        writeConfig({ services: { once: { command: printArgs, readiness: 'spawned', restart: 'never' } } });
        const exited = await waitFor(() => serviceStatus('once')?.state === 'stopped' && serviceStatus('once'), 'once to exit');
        expect(daemon!.status().services[0]!.lastExit?.code).toBe(0);
        const connection = await connectToHubManagement(home);
        try {
            const { lines } = await connection.management.getServiceLogs({ name: 'once' });
            expect(lines.filter(line => line.stream === 'stdout').map(line => line.text))
                .toEqual([JSON.stringify(['a b', 'x&echo INJECTED', '%PATH%'])]);
        } finally {
            connection.close();
        }

        writeConfig({ services: { once: { command: printArgs, readiness: 'spawned', restart: 'never', description: 'edited' } } });
        await waitFor(() => serviceStatus('once')?.description === 'edited', 'the description to apply');
        expect(serviceStatus('once')).toMatchObject({ state: 'stopped', lastExit: exited.lastExit });
    });

    it('bridges handshake-free stdio JSON-RPC to the hub unchanged', async () => {
        writeConfig({ services: { a: service({ ECHO_PREFIX: 'a:' }) } });
        const { pid } = await serving('a');
        const input = new PassThrough();
        const output = new PassThrough();
        const bridged = bridgeStdioToLocalHub({ home, input, output });
        const response = new Promise<unknown>(resolve => {
            let buffered = '';
            output.on('data', (chunk: Buffer) => {
                buffered += chunk.toString('utf8');
                const newline = buffered.indexOf('\n');
                if (newline >= 0) resolve(JSON.parse(buffered.slice(0, newline)));
            });
        });
        input.write(JSON.stringify({ jsonrpc: '2.0', id: 'vscode-1', method: 'hub/a::test.echo::echo', params: { text: 'hi' } }) + '\n');
        expect(await response).toEqual({ jsonrpc: '2.0', id: 'vscode-1', result: { text: 'a:hi', pid } });
        input.end();
        await bridged;
    });

    it('connects an endpoint service that serves another hub under the granted namespace, including streams', async () => {
        const innerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lrh-inner-'));
        const innerHome = HubHome.at(innerDir);
        fs.writeFileSync(innerHome.configFile, JSON.stringify({ hubServiceId: 'hub/vm', services: { a: service({ ECHO_PREFIX: 'vm:' }) } }));
        const inner = await HubDaemon.start({ home: innerHome });
        try {
            await waitFor(() => inner.status().services[0]?.state === 'running', 'the inner service to run');
            const bridge = formatEndpointUri({
                kind: 'cmd-stdio',
                command: { argv: [process.execPath, cliScript(), '--home', innerDir, 'bridge-stdio'] },
            });
            writeConfig({ services: { vm: { endpoint: bridge, serviceId: 'hub/vm', managedIdentity: false } } });
            expect((await running('vm')).sharing).toBeUndefined();
            const hub = await connectToLocalHub({ home });
            try {
                const vm = hub.connection.service('hub/vm/a').get(echoInterface);
                const call = () => vm.echo({ text: 'hi' }).then((result: { text: string; }) => result, () => undefined);
                expect(await waitFor(call, 'a call through the endpoint')).toMatchObject({ text: 'vm:hi' });
                const ticks: number[] = [];
                expect(await vm.ticks({ count: 3 }, { onMessage: ({ tick }: { tick: number; }) => ticks.push(tick) }))
                    .toEqual({ done: true });
                expect(ticks).toEqual([0, 1, 2]);

                const connection = await connectToHubManagement(home);
                try {
                    await connection.management.restartService({ name: 'vm' });
                    await running('vm');
                    expect(await waitFor(call, 'a call after restarting the endpoint')).toMatchObject({ text: 'vm:hi' });
                    expect((await connection.management.getServiceLogs({ name: 'vm' })).lines.map(line => line.text))
                        .toContain('restart requested');
                } finally {
                    connection.close();
                }
            } finally {
                hub.close();
            }
        } finally {
            await daemon?.shutdown();
            daemon = undefined;
            await inner.shutdown();
            fs.rmSync(innerDir, { recursive: true, force: true });
        }
    });

    it('shares only the local subtree with a nested Hub over a separate protected connection', async () => {
        const root = await createMemoryPrincipal();
        const reader = await createMemoryPrincipal();
        await reader.capBag.add(await issueCapability(root.identity, {
            audience: reader.identity.publicSigningIdentity,
            permissions: [{
                target: { serviceId: { prefix: '' }, interfaceId: { exact: 'hubrpc.directory' }, members: [{ prefix: '' }] },
                canInvoke: true,
            }],
        }));
        const checks = { forwardChecking: true, rootPrincipalIds: [root.id], consentApprover: false };
        const channel = home.allocEndpoint('nested');
        const global = await runHub({
            identityStoreDir: path.join(dir, 'global'),
            config: HubConfigSchema.parse({
                ...checks, hubServiceId: 'global',
                listeners: [
                    { type: 'websocket', port: 0, handlers: [{ token: 'anonymous' }] },
                    { type: 'socket', path: channel, handlers: [{ token: 'anonymous', grantedServiceId: 'global/child' }] },
                ],
            }),
        });
        const child = await runHub({
            identityStoreDir: path.join(dir, 'child'),
            config: HubConfigSchema.parse({
                ...checks, hubServiceId: 'global/child',
                endpoints: [{ kind: 'socket', path: channel, claimServiceIds: ['global/child'], defaultRoute: true }],
            }),
        });
        const services = {
            uplink: { endpoint: global.listeners[0]!.address, serviceId: 'global' },
            a: service({ ECHO_REFLECTION: '1' }),
            other: service({ ECHO_REFLECTION: '1' }, { serviceId: 'machine-other/b' }),
        };
        const config = { ...checks, hubServiceId: 'machine', services };
        writeConfig(config);
        await running('uplink');
        await running('a');
        await running('other');
        const local = await connectToHub({ endpoint: daemon!.status().endpoint, principal: root });
        const approver = await createApprovalClient({ connection: local.connection, principal: root });
        const socket = await child.openParticipantSocket({ provision: {} });
        const remote = await connectToHub({ endpoint: socket.path, token: socket.token, principal: reader });
        const control = await connectToHubManagement(home);
        const sharing = () => serviceStatus('uplink')!.sharing!;
        const list = () => remote.connection.service('machine').get(directoryInterface).list({});
        const connections = () => global.hub.getTopologyGraph('test').links
            .filter(link => link.transport?.type === 'websocket').map(link => link.from.portId);
        try {
            const original = connections();
            expect(original).toHaveLength(1);
            expect(sharing()).toMatchObject({ prefix: 'machine', state: 'off' });
            await expect(list()).rejects.toThrow(/no route/);
            await expect(control.management.setUplinkSharing({ name: 'a', action: 'start' })).rejects.toThrow(/not a Hub connection/);
            const before = Date.now();
            await control.management.setUplinkSharing({ name: 'uplink', action: 'start' });
            const start = sharing().expiresAtMs!;
            expect(start).toBeGreaterThanOrEqual(before + 3_600_000);
            expect(start).toBeLessThanOrEqual(Date.now() + 3_600_000);
            const request = await waitFor(async () => {
                await approver.refresh();
                return approver.snapshot.get().requests[0];
            }, 'claim approval');
            expect(request.request).toMatchObject({ permissions: [{
                target: { serviceId: { exact: 'global' }, interfaceId: { exact: 'hubServiceIdRegistry' }, members: [{ exact: 'registerServiceId' }] },
                params: { requestedPrefix: { exact: 'machine' } },
            }] });
            expect(global.hub.claimedPrefixes()).not.toContain('machine');
            await approver.approve(request.id);
            await waitFor(() => sharing().state !== 'pending', 'registration');
            expect(sharing()).toMatchObject({ state: 'active', expiresAtMs: start });
            const both = connections();
            expect(both).toHaveLength(2);
            expect(both).toContain(original[0]);
            await expect(local.connection.service('global').get(directoryInterface).list({})).resolves.toHaveProperty('items');
            const page = await list();
            expect(page.items.map(i => i.serviceId)).toContain('machine/a');
            expect(page.items.every(i => i.serviceId === '' || i.serviceId === 'machine' || i.serviceId.startsWith('machine/'))).toBe(true);
            expect(page.items.find(i => i.serviceId === 'machine/a')?.reachableServiceIds).toEqual([{ prefix: 'machine/a' }]);
            const walk = async () => (await walkHub(remote.connection.channel)).map(i => i.serviceId);
            const discovered = await walk();
            expect(discovered).toContain('machine/a');
            expect(discovered).not.toContain('machine-other/b');
            await expect(remote.connection.service('machine/a').get(echoInterface).echo({ text: 'hi' }))
                .rejects.toMatchObject({ code: ErrorCode.permissionRequired });
            await reader.capBag.add(await issueCapability(root.identity, {
                audience: reader.identity.publicSigningIdentity,
                permissions: [{
                    target: { serviceId: { exact: 'machine/a' }, interfaceId: { exact: 'test.echo' }, members: [{ exact: 'ticks' }] },
                    canInvoke: true,
                }],
            }));
            const ticks: number[] = [];
            await remote.connection.service('machine/a').get(echoInterface).ticks({ count: 3 }, {
                onMessage: ({ tick }: { tick: number }) => ticks.push(tick),
            });
            expect(ticks).toEqual([0, 1, 2]);

            await control.management.setUplinkSharing({ name: 'uplink', action: 'extend' });
            expect(sharing()).toMatchObject({ state: 'active', expiresAtMs: start + 3_600_000 });
            expect(connections()).toEqual(both);
            writeConfig({ ...config, services: { ...services, late: service({ ECHO_REFLECTION: '1' }) } });
            await running('late');
            await waitFor(async () => (await list()).items.some(i => i.serviceId === 'machine/late'), 'newly registered service');
            writeConfig(config);
            await waitFor(async () => !(await list()).items.some(i => i.serviceId === 'machine/late'), 'service removal');

            const watch = remote.connection.service('machine').get(directoryInterface).watch({});
            const ended = expect(watch).rejects.toMatchObject({ code: ErrorCode.peerDisconnected });
            await waitFor(() => global.hub.pendingRequests().some(r => r.method === 'machine::hubrpc.directory::watch'), 'reverse stream');
            await control.management.setUplinkSharing({ name: 'uplink', action: 'stop' });
            await ended;
            expect(connections()).toEqual(original);
            await expect(list()).rejects.toThrow(/no route/);
            expect(await walk()).not.toContain('machine/a');
            expect(serviceStatus('uplink')).toMatchObject({ state: 'running', restarts: 0, sharing: { state: 'off' } });
            await expect(local.connection.service('global').get(directoryInterface).list({})).resolves.toHaveProperty('items');
        } finally {
            control.close();
            remote.close();
            socket.dispose();
            approver.dispose();
            local.close();
            await daemon!.shutdown();
            daemon = undefined;
            child.dispose();
            global.dispose();
        }
    });

    async function startSharingPeer() {
        const root = await createMemoryPrincipal();
        const checks = { forwardChecking: true, rootPrincipalIds: [root.id], consentApprover: false };
        const peer = await runHub({
            identityStoreDir: path.join(dir, 'global'),
            config: HubConfigSchema.parse({
                ...checks, hubServiceId: 'global',
                listeners: [{ type: 'websocket', port: 0, handlers: [{ token: 'anonymous' }] }],
            }),
        });
        writeConfig({
            ...checks, hubServiceId: 'machine',
            services: { uplink: { endpoint: peer.listeners[0]!.address, serviceId: 'global' } },
        });
        await running('uplink');
        const local = await connectToHub({ endpoint: daemon!.status().endpoint, principal: root });
        const approver = await createApprovalClient({ connection: local.connection, principal: root });
        const control = await connectToHubManagement(home);
        return {
            peer, approver, control, local,
            dispose() {
                control.close();
                approver.dispose();
                local.close();
                peer.dispose();
            },
        };
    }

    it('closes a pending export on cancellation or denial, without affecting the import', async () => {
        const { peer, approver, control, local, dispose } = await startSharingPeer();
        const request = async () => (await approver.requests())[0];
        try {
            await control.management.setUplinkSharing({ name: 'uplink', action: 'start' });
            await waitFor(request, 'pending consent');
            expect(serviceStatus('uplink')).toMatchObject({ connections: 2, sharing: { state: 'pending' } });
            await control.management.setUplinkSharing({ name: 'uplink', action: 'stop' });
            await waitFor(async () => !(await request()), 'consent withdrawal');
            await control.management.setUplinkSharing({ name: 'uplink', action: 'start' });
            await approver.deny((await waitFor(request, 'fresh consent')).id);
            await waitFor(() => serviceStatus('uplink')!.sharing!.state === 'off', 'denial');
            expect(serviceStatus('uplink')!.sharing!.error).toMatch(/permission/i);
            expect(peer.hub.claimedPrefixes()).not.toContain('machine');
            await expect(local.connection.service('global').get(directoryInterface).list({})).resolves.toHaveProperty('items');
        } finally {
            dispose();
        }
    });

    it('withdraws an idle export after an hour with no management client or incoming calls', async () => {
        const { peer, approver, control, dispose } = await startSharingPeer();
        try {
            vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldClearNativeTimers: true });
            try {
                await control.management.setUplinkSharing({ name: 'uplink', action: 'start' });
                await vi.waitFor(async () => expect(await approver.requests()).toHaveLength(1));
                await approver.approve((await approver.requests())[0]!.id);
                await vi.waitFor(() => expect(serviceStatus('uplink')!.sharing!.state).toBe('active'));
                control.close();
                const remaining = serviceStatus('uplink')!.sharing!.expiresAtMs! - Date.now();
                vi.advanceTimersByTime(remaining - 1);
                expect(peer.hub.claimedPrefixes()).toContain('machine');
                vi.advanceTimersByTime(1);
            } finally {
                vi.useRealTimers();
            }
            await waitFor(() => !peer.hub.claimedPrefixes().includes('machine'), 'idle expiry');
            expect(serviceStatus('uplink')).toMatchObject({ connections: 1, sharing: { state: 'off' } });
        } finally {
            dispose();
        }
    });

    it('reconnects the export only for the remainder of the original hour and rejects traffic queued during sleep', async () => {
        const root = await createMemoryPrincipal();
        const checks = { forwardChecking: true, rootPrincipalIds: [root.id], consentApprover: false };
        const channel = home.allocEndpoint('global');
        const startPeer = () => runHub({
            identityStoreDir: path.join(dir, 'global'),
            config: HubConfigSchema.parse({
                ...checks, hubServiceId: 'global',
                listeners: [{ type: 'socket', path: channel, handlers: [{ token: 'anonymous' }] }],
            }),
        });
        let peer = await startPeer();
        writeConfig({
            ...checks, hubServiceId: 'machine',
            services: { uplink: { endpoint: formatEndpointUri({ kind: 'socket', path: channel }), serviceId: 'global' } },
        });
        await running('uplink');
        const local = await connectToHub({ endpoint: daemon!.status().endpoint, principal: root });
        const approver = await createApprovalClient({ connection: local.connection, principal: root });
        const control = await connectToHubManagement(home);
        const sharing = () => serviceStatus('uplink')!.sharing!;
        const request = async () => {
            await approver.refresh();
            return approver.snapshot.get().requests[0];
        };
        const approve = async () => {
            await approver.approve((await waitFor(request, 'claim approval')).id);
            await waitFor(() => sharing().state !== 'pending', 'signed claim');
            expect(sharing().state).toBe('active');
        };
        const now = Date.now;
        const clock = vi.spyOn(Date, 'now');
        try {
            await control.management.setUplinkSharing({ name: 'uplink', action: 'start' });
            await approve();
            const deadline = sharing().expiresAtMs;
            peer.dispose();
            await waitFor(() => serviceStatus('uplink')?.state === 'backoff' && sharing().state === 'pending', 'uplink disconnect');
            expect(sharing()).toMatchObject({ state: 'pending', expiresAtMs: deadline });
            peer = await startPeer();
            await running('uplink');
            await approve();
            expect(sharing().expiresAtMs).toBe(deadline);
            expect(peer.hub.claimedPrefixes()).toContain('machine');

            const caller = await connectToHub({ endpoint: channel, token: '', principal: root });
            try {
                clock.mockImplementation(() => now() + 3_600_000);
                await expect(caller.connection.service('machine').get(directoryInterface).list({}))
                    .rejects.toMatchObject({ code: ErrorCode.peerDisconnected });
            } finally {
                caller.close();
            }
            await waitFor(() => sharing().state === 'off' && !peer.hub.claimedPrefixes().includes('machine'), 'expiry on both Hubs');
            expect(serviceStatus('uplink')?.state).toBe('running');
            await expect(local.connection.service('global').get(directoryInterface).list({})).resolves.toHaveProperty('items');
        } finally {
            clock.mockRestore();
            control.close();
            approver.dispose();
            local.close();
            peer.dispose();
        }
    });

    it('serves the management API', async () => {
        writeConfig({ services: { a: service({}) } });
        await running('a');
        const connection = await connectToHubManagement(home);
        try {
            const { management } = connection;
            const updates: DaemonStatus[] = [];
            const watch = management.watchStatus({}, { onMessage: status => updates.push(status) });
            const watchEnded = Promise.resolve(watch).catch(() => undefined);

            await management.setServiceEnabled({ name: 'a', enabled: false });
            expect(serviceStatus('a')?.state).toBe('disabled');
            expect(fs.readFileSync(home.configFile, 'utf8')).toContain('"enabled": false');
            await waitFor(() => updates.some(u => u.services[0]?.state === 'disabled'), 'a streamed status update');

            await management.setServiceEnabled({ name: 'a', enabled: true });
            await running('a');
            const before = serviceStatus('a')!.pid;
            await management.restartService({ name: 'a' });
            expect((await running('a')).pid).not.toBe(before);
            expect((await management.getServiceLogs({ name: 'a' })).lines.map(l => l.text))
                .toContain(`echo service ${before} starting`);

            const document = await management.getConfig({});
            await expect(management.setConfig({ text: '{ "services": 1 }', expectedRevision: document.revision })).rejects.toThrow();
            await expect(management.setConfig({ text: '{}', expectedRevision: 'stale' })).rejects.toThrow(/changed since/);
            await management.setConfig({ text: '{}', expectedRevision: document.revision });
            expect(daemon!.status().services).toEqual([]);
            watch.cancel();
            await watchEnded;
        } finally {
            connection.close();
        }
    });

    it('answers management calls for services that are stopping during shutdown', async () => {
        writeConfig({ services: { a: service({ ECHO_EXIT_DELAY_MS: '1000' }) } });
        // Running only means connected; stopping a service still claiming its namespace fails
        // its startup, and it exits without lingering.
        await serving('a');
        const connection = await connectToHubManagement(home);
        try {
            const shutdown = daemon!.shutdown();
            await waitFor(() => serviceStatus('a') === undefined, 'a to be stopping');
            await expect(connection.management.getServiceLogs({ name: 'a' })).rejects.toThrow('the hub daemon is shutting down');
            await shutdown;
        } finally {
            connection.close();
        }
    });

    it('records calls once enabled, without restarting the hub, and serves them to management and hub clients', async () => {
        writeConfig({ services: { a: service({ ECHO_PREFIX: 'a:' }) } });
        await serving('a');
        const hubStartedAt = daemon!.status().hub.startedAt;
        await echo('a');
        const connection = await connectToHubManagement(home);
        try {
            const { management } = connection;
            const live: CallRecord[] = [];
            const watch = management.watchCalls({ filter: { text: 'test.echo' } }, { onMessage: record => live.push(record) });
            const watchEnded = Promise.resolve(watch).catch(() => undefined);

            await management.setCallLogLevel({ level: 'info' });
            expect(daemon!.status()).toMatchObject({
                hub: { startedAt: hubStartedAt },
                callLog: { level: 'info', directory: home.callLogDir, serviceId: 'hub/daemon' },
            });
            expect(fs.readFileSync(home.configFile, 'utf8')).toContain('"level": "info"');

            await echo('a');
            const { calls } = await waitFor(async () => {
                const result = await management.queryCalls({ filter: { text: 'test.echo' } });
                return result.calls.length > 0 && result;
            }, 'the recorded call');
            expect(calls).toHaveLength(1);
            const { id: _id, at: _at, durationMs: _duration, ...record } = calls[0]!;
            const masked = JSON.parse(JSON.stringify(record)
                .replace(/"label":"e\d+"/g, '"label":"e<n>"')
                .replace(/"transport":"[^"]*"/g, '"transport":"<transport>"')
                .replace(/"pid":\d+/g, '"pid":"<pid>"'));
            expect(masked).toMatchInlineSnapshot(`
              {
                "from": {
                  "label": "e<n>",
                  "transport": "<transport>",
                },
                "kind": "request",
                "level": "info",
                "method": "hub/a::test.echo::echo",
                "params": {
                  "text": "hi",
                },
                "paramsBytes": 13,
                "result": {
                  "pid": "<pid>",
                  "text": "a:hi",
                },
                "resultBytes": 27,
                "serviceId": "hub/a",
                "status": "completed",
                "to": {
                  "label": "hub/a",
                  "service": "a",
                  "transport": "<transport>",
                },
                "v": 1,
              }
            `);
            await waitFor(() => live.some(call => call.status === 'completed'), 'the live record');
            expect(fs.readdirSync(home.callLogDir)).toHaveLength(1);

            const hub = await connectToLocalHub({ home });
            try {
                const logging = hub.connection.service('hub/daemon').get(loggingInterface);
                const { document } = await logging.getLogSnapshot({});
                expect(document.entries.map(entry => entry.message).find(message => message.includes('test.echo')))
                    .toMatch(/^✓ e\d+ → hub\/a {2}hub\/a::test\.echo::echo\(\{"text":"hi"\}\) {2}→ \{"text":"a:hi","pid":\d+\} \(\d+ms\)$/);
                expect(await logging.getLogLevel({})).toEqual({ level: 'info' });
                await logging.setLogLevel({ level: 'off' });
            } finally {
                hub.close();
            }
            expect(daemon!.status().callLog.level).toBe('off');
            await echo('a');
            expect((await management.queryCalls({ filter: { text: 'test.echo' } })).calls).toHaveLength(1);
            expect(daemon!.status().hub.startedAt).toBe(hubStartedAt);
            watch.cancel();
            await watchEnded;
        } finally {
            connection.close();
        }
    });

    it('needs no token by default and enforces a configured one', async () => {
        writeConfig({ services: { a: service({ ECHO_PREFIX: 'a:' }) } });
        await serving('a');
        expect(JSON.parse(fs.readFileSync(home.discoveryFile, 'utf8')).token).toBeUndefined();
        const endpoint = daemon!.status().endpoint;
        const plain = await connectToHub({ endpoint, token: '' });
        try {
            expect((await plain.connection.service('hub/a').get(echoInterface).echo({ text: 'x' })).text).toBe('a:x');
        } finally {
            plain.close();
        }

        writeConfig({ localEndpoint: { token: 'secret' }, services: { a: service({ ECHO_PREFIX: 'a:' }) } });
        await waitFor(() => JSON.parse(fs.readFileSync(home.discoveryFile, 'utf8')).token === 'secret', 'the token to apply');
        await serving('a');
        await expect(connectToHub({ endpoint, token: '' })).rejects.toThrow();
        expect((await echo('a')).text).toBe('a:hi');
    });

    it('listens on a fixed endpoint that the config can change', async () => {
        expect(daemon!.status().endpoint).toBe(home.defaultAppEndpoint);
        const custom = process.platform === 'win32'
            ? `\\\\.\\pipe\\linkrpc-hub-test-${path.basename(dir)}`
            : path.join(home.runtimeDir, 'custom.sock');
        writeConfig({ localEndpoint: { path: custom }, services: { a: service({ ECHO_PREFIX: 'a:' }) } });
        await serving('a');
        expect(daemon!.status().endpoint).toBe(custom);
        expect(JSON.parse(fs.readFileSync(home.discoveryFile, 'utf8')).endpoint).toBe(custom);
        const hub = await connectToHub({ endpoint: custom, token: '' });
        try {
            expect((await hub.connection.service('hub/a').get(echoInterface).echo({ text: 'x' })).text).toBe('a:x');
        } finally {
            hub.close();
        }
    });

    it('owns its home exclusively and cleans up on shutdown', async () => {
        await expect(HubDaemon.start({ home })).rejects.toBeInstanceOf(AlreadyRunningError);
        writeConfig({ services: { a: service({}) } });
        const { pid } = await running('a');
        expect(fs.existsSync(home.discoveryFile)).toBe(true);

        await daemon!.shutdown();
        daemon = undefined;
        expect([fs.existsSync(home.discoveryFile), fs.existsSync(home.managementFile)]).toEqual([false, false]);
        await waitFor(() => {
            try {
                process.kill(pid!, 0);
                return undefined;
            } catch {
                return true;
            }
        }, 'the service process to exit');
        await expect(connectToLocalHub({ home })).rejects.toThrow(/not running/);
        daemon = await HubDaemon.start({ home });
    });
});
