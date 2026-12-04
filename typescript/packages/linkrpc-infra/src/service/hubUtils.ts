import {
    ChannelConnector,
    capabilityFreshAt,
    type Identity,
    type InterfaceMemberRef,
    jcsCanonicalize,
    LinkRpcConnection,
    type Permission,
    type PrincipalWithStore,
    permissionMatchesTarget,
    SigningSender,
} from '@hediet/linkrpc';
import { hubFromConnection } from '@hediet/linkrpc/hub/client';
import { hubAccessManifestInterface } from '@hediet/linkrpc/hub/common';
import type { ParticipantDescriptor, ParticipantDescriptorSource } from '@hediet/linkrpc/inspection';
import { createManagedPrincipal, openHubChannel } from '@hediet/linkrpc/node';
import { array, object, record, string } from 'zod/mini';
import { discardInvalidCapabilities } from './capabilities';
import { type IKeyValueStorage, readValidated } from './keyValueStorage';
import { ManifestController, type ResolvedSlots } from './manifestController';

export interface ServiceDebuggerExit {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
}

export interface ServiceDebuggerHandle {
    readonly metadata: Readonly<Record<string, unknown>>;
    readonly closed: Promise<ServiceDebuggerExit>;
    dispose(): Promise<void>;
}

export interface ServiceDebuggerProvider {
    start(args: {
        readonly parentServiceId: string;
        readonly parentProcessLabel: string;
        readonly log: (message: string) => void;
    }): Promise<ServiceDebuggerHandle>;
}

export interface ManagedIdentityContext {
    connection: LinkRpcConnection;
    hub: ReturnType<typeof hubFromConnection>;
    nodeId: string;
    serviceId: string;
    identity: Identity;
    signal: AbortSignal;
    principal: PrincipalWithStore;
}

export interface ServiceParticipantOptions {
    readonly descriptor?: Omit<ParticipantDescriptor, 'processId' | 'processType'>;
    /** Optional debugger helper provider (e.g. from `@hediet/linkrpc-node-debugger`). */
    readonly debuggerProvider?: ServiceDebuggerProvider;
}

export function enableNodeParticipantInspection(
    connection: LinkRpcConnection,
    descriptor: Omit<ParticipantDescriptor, 'processId' | 'processType'>,
): void {
    connection.enableInspection([
        {
            source: 'self' as const,
            descriptor: {
                ...descriptor,
                processId: process.pid,
                processType: 'node',
            },
        },
    ] satisfies readonly ParticipantDescriptorSource[]);
}

export type AccessDuration = 'once' | 'shortLived' | 'longLived' | 'persistent';

export interface AccessDependency {
    readonly interfaces: readonly string[];
    readonly members: readonly InterfaceMemberRef[];
    readonly acceptableRootIds?: readonly string[];
}

export interface RequestServiceAccessArgs {
    readonly connection: LinkRpcConnection;
    readonly principal: PrincipalWithStore;
    readonly consumer: { readonly name: string; readonly purpose: string };
    readonly dependencies: Readonly<Record<string, AccessDependency>>;
    readonly duration?: AccessDuration;
}

export interface RequestDirectAccessArgs {
    readonly connection: LinkRpcConnection;
    readonly principal: PrincipalWithStore;
    readonly consumer: { readonly name: string; readonly purpose: string };
    readonly requestId: string;
    readonly permissions: readonly Permission[];
    readonly duration?: AccessDuration;
    readonly acceptableRootIds?: readonly string[];
}

const controllerByConnection = new WeakMap<LinkRpcConnection, ManifestController>();

export function requestServiceAccess(args: RequestServiceAccessArgs): Promise<ResolvedSlots> {
    const controller = controllerByConnection.get(args.connection);
    if (!controller) {
        throw new Error(
            'requestServiceAccess: no manifest controller for this connection — '
            + 'call it from inside registerServicesToHubWithManagedIdentity',
        );
    }
    return controller.declareDiscover(
        args.consumer,
        Object.fromEntries(
            Object.entries(args.dependencies).map(([slot, dep]) => [
                slot,
                {
                    interfaces: requestedInterfaces(dep),
                    members: dep.members.map((m) => ({
                        interfaceId: m.interfaceId,
                        member: m.member,
                    })),
                    ...(dep.acceptableRootIds !== undefined ? { acceptableRootIds: dep.acceptableRootIds } : {}),
                },
            ]),
        ),
        args.duration,
    );
}

export async function requestDirectAccess(args: RequestDirectAccessArgs): Promise<void> {
    if (args.permissions.length === 0) {
        throw new Error('requestDirectAccess: at least one permission is required');
    }
    if (args.acceptableRootIds === undefined && directPermissionsAlreadyGranted(args)) {
        return;
    }
    const controller = controllerByConnection.get(args.connection);
    if (!controller) {
        throw new Error(
            'requestDirectAccess: no manifest controller for this connection — '
            + 'call it from inside registerServicesToHubWithManagedIdentity',
        );
    }
    await controller.declareDirect(
        args.consumer,
        args.requestId,
        args.permissions,
        args.duration,
        args.acceptableRootIds,
    );
}

function directPermissionsAlreadyGranted(args: RequestDirectAccessArgs): boolean {
    const usablePermissions = args.principal.capBag.capabilities
        .filter(
            (capability) =>
                capability.audience === args.principal.identity.principal
                && capabilityFreshAt(capability, Date.now(), CAP_FRESHNESS_MARGIN_MS),
        )
        .flatMap((capability) => capability.permissions);
    return args.permissions.every((requested) =>
        usablePermissions.some((granted) => permissionsEqual(granted, requested)),
    );
}

function permissionsEqual(left: Permission, right: Permission): boolean {
    return jcsCanonicalize(left) === jcsCanonicalize(right);
}

function requestedInterfaces(dependency: AccessDependency): { id: string; hash?: string }[] {
    return dependency.interfaces.map((id) => {
        const hashes = new Set(
            dependency.members.filter((member) => member.interfaceId === id).map((member) => member.interfaceHash),
        );
        if (hashes.size > 1) {
            throw new Error(`dependency interface '${id}' has conflicting schema hashes`);
        }
        const hash = hashes.values().next().value;
        return hash === undefined ? { id } : { id, hash };
    });
}

function slotSatisfiesInterfaces(
    slot: ResolvedSlots[string] | undefined,
    dependency: AccessDependency,
): slot is ResolvedSlots[string] {
    return (
        slot !== undefined
        && dependency.interfaces.every((interfaceId) => slot.satisfiedInterfaces.includes(interfaceId))
    );
}

function memberPermission(serviceId: string, member: InterfaceMemberRef): Permission {
    return {
        target: {
            serviceId: { exact: serviceId },
            interfaceId: { exact: member.interfaceId },
            interfaceHash: member.interfaceHash,
            members: [{ exact: member.member }],
        },
        canInvoke: true,
    };
}

function permissionAlreadyGranted(
    serviceId: string,
    member: InterfaceMemberRef,
    caps: PrincipalWithStore['capBag']['capabilities'],
    nowMs: number,
): boolean {
    const target = {
        serviceId,
        interfaceId: member.interfaceId,
        interfaceHash: member.interfaceHash,
        member: member.member,
    };
    return caps
        .filter((cap) => capabilityFreshAt(cap, nowMs, CAP_FRESHNESS_MARGIN_MS))
        .some((cap) =>
            cap.permissions.some(
                (permission) =>
                    permission.canInvoke === true
                    && permission.params === undefined
                    && permission.callBind === undefined
                    && permissionMatchesTarget(target, permission),
            ),
        );
}

const zResolvedSlots = record(
    string(),
    object({
        serviceId: string(),
        satisfiedInterfaces: array(string()),
    }),
);

const ACCESS_CACHE_KEY = 'hubrpc/serviceAccess.v1';
const CAP_FRESHNESS_MARGIN_MS = 60_000;

function cachedSlotsUsable(
    cached: ResolvedSlots,
    dependencies: RequestServiceAccessArgs['dependencies'],
    caps: PrincipalWithStore['capBag']['capabilities'],
    nowMs: number,
    onWarn?: (message: string) => void,
): boolean {
    const freshCaps = caps.filter((cap) => capabilityFreshAt(cap, nowMs, CAP_FRESHNESS_MARGIN_MS));
    return Object.entries(dependencies).every(([slotName, dependency]) => {
        const slot = cached[slotName];
        if (!slot) {
            onWarn?.(`cached service access is missing slot '${slotName}'; re-requesting`);
            return false;
        }
        const missingInterface = dependency.interfaces.find(
            (interfaceId) => !slot.satisfiedInterfaces.includes(interfaceId),
        );
        if (missingInterface !== undefined) {
            onWarn?.(
                `cached service access for '${slot.serviceId}' does not satisfy interface '${missingInterface}'; re-requesting`,
            );
            return false;
        }
        if (dependency.acceptableRootIds !== undefined) {
            onWarn?.(
                `cached service access for '${slot.serviceId}' cannot prove an acceptable capability root; re-requesting`,
            );
            return false;
        }
        for (const member of dependency.members) {
            if (!permissionAlreadyGranted(slot.serviceId, member, freshCaps, nowMs)) {
                onWarn?.(
                    `cached service access for '${slot.serviceId}' does not grant '${member.interfaceId}::${member.member}'; re-requesting`,
                );
                return false;
            }
        }
        return true;
    });
}

export interface RequestServiceAccessPersistentArgs extends RequestServiceAccessArgs {
    readonly storage: IKeyValueStorage;
    readonly cacheKey?: string;
    readonly onWarn?: (message: string) => void;
}

export async function requestServiceAccessPersistent(
    args: RequestServiceAccessPersistentArgs,
): Promise<ResolvedSlots> {
    const cacheKey = args.cacheKey === undefined ? ACCESS_CACHE_KEY : `${ACCESS_CACHE_KEY}/${args.cacheKey}`;
    const cached = await readValidated(args.storage, cacheKey, zResolvedSlots, args.onWarn);
    const coversAllSlots =
        cached !== undefined && Object.keys(args.dependencies).every((slot) => cached[slot] !== undefined);
    if (
        cached !== undefined
        && coversAllSlots
        && cachedSlotsUsable(cached, args.dependencies, args.principal.capBag.capabilities, Date.now(), args.onWarn)
    ) {
        return cached;
    }

    const resolved: ResolvedSlots = {};
    const dependenciesToDiscover: Record<string, AccessDependency> = {};
    for (const [slotName, dependency] of Object.entries(args.dependencies)) {
        const slot = cached?.[slotName];
        if (!slotSatisfiesInterfaces(slot, dependency)) {
            dependenciesToDiscover[slotName] = dependency;
            continue;
        }

        const membersToRequest =
            dependency.acceptableRootIds !== undefined
                ? dependency.members
                : dependency.members.filter(
                    (member) =>
                        !permissionAlreadyGranted(
                            slot.serviceId,
                            member,
                            args.principal.capBag.capabilities,
                            Date.now(),
                        ),
                );
        if (membersToRequest.length > 0) {
            await requestDirectAccess({
                connection: args.connection,
                principal: args.principal,
                consumer: args.consumer,
                requestId: `${cacheKey}/${slotName}`,
                permissions: membersToRequest.map((member) => memberPermission(slot.serviceId, member)),
                ...(args.duration !== undefined ? { duration: args.duration } : {}),
                ...(dependency.acceptableRootIds !== undefined
                    ? { acceptableRootIds: dependency.acceptableRootIds }
                    : {}),
            });
        }
        resolved[slotName] = slot;
    }

    if (Object.keys(dependenciesToDiscover).length > 0) {
        Object.assign(
            resolved,
            await requestServiceAccess({
                ...args,
                dependencies: dependenciesToDiscover,
            }),
        );
    }
    await args.storage.set(cacheKey, resolved);
    return resolved;
}

export async function registerServicesToHubWithManagedIdentity(
    register: (ctx: ManagedIdentityContext) => void | Promise<void>,
    options: ServiceParticipantOptions = {},
): Promise<void> {
    const processKeepAlive = setInterval(() => undefined, 60_000);
    let debuggerDisposal = Promise.resolve();
    try {
        await ChannelConnector.expBackoff(() => openHubChannel()).keepConnected(
            async ({ channel: unsignedChannel }) => {
                const connectionAbort = new AbortController();
                let debuggerHelper: ServiceDebuggerHandle | undefined;
                try {
                    unsignedChannel.onClose(() => {
                        connectionAbort.abort(new Error('Hub connection closed'));
                    });
                    const principal = await createManagedPrincipal(unsignedChannel.sender);
                    await discardInvalidCapabilities(principal, {
                        onWarn: (message) => console.warn(`[linkrpc-service] ${message}`),
                    });
                    const connection = new LinkRpcConnection(SigningSender.wrapChannel(unsignedChannel, { principal }));
                    const hub = hubFromConnection(connection);

                    const whoami = await hub.getConnectionInfo();
                    const nodeId = principal.identity.publicSigningIdentity.principal;
                    const serviceId = whoami.grantedServiceIdNamespace;
                    await debuggerDisposal;
                    if (options.debuggerProvider) {
                        try {
                            debuggerHelper = await options.debuggerProvider.start({
                                parentServiceId: serviceId,
                                parentProcessLabel: options.descriptor?.label ?? humanizeServiceId(serviceId),
                                log: (message) => console.log(`[linkrpc-service] ${message}`),
                            });
                        } catch (error) {
                            console.error(
                                `[linkrpc-service] debugger helper unavailable (argv[1]=${process.argv[1]}, cwd=${process.cwd()}); continuing without debugger:`,
                                error,
                            );
                        }
                    }
                    const disposeDebugger = () => {
                        const helper = debuggerHelper;
                        if (!helper) return;
                        debuggerHelper = undefined;
                        debuggerDisposal = helper.dispose().catch((error: unknown) => {
                            console.error(`[linkrpc-service] debugger helper shutdown failed: ${String(error)}`);
                        });
                    };
                    connectionAbort.signal.addEventListener('abort', disposeDebugger, { once: true });
                    const optionMetadata = options.descriptor?.metadata;
                    const { metadata: _metadata, ...optionDescriptor } = options.descriptor ?? {};
                    const publishDescriptor = (helper?: ServiceDebuggerHandle) => {
                        const descriptor: Omit<ParticipantDescriptor, 'processId' | 'processType'> = {
                            type: 'service',
                            label: humanizeServiceId(serviceId),
                            ...optionDescriptor,
                            metadata: {
                                serviceId,
                                ...optionMetadata,
                                ...(helper ? helper.metadata : {}),
                            },
                        };
                        enableNodeParticipantInspection(connection, descriptor);
                    };
                    const activeDebuggerHelper = debuggerHelper;
                    publishDescriptor(activeDebuggerHelper);
                    if (activeDebuggerHelper) {
                        void activeDebuggerHelper.closed.then(({ code, signal }) => {
                            if (connectionAbort.signal.aborted) return;
                            if (debuggerHelper === activeDebuggerHelper) debuggerHelper = undefined;
                            publishDescriptor();
                            console.error(
                                `[linkrpc-service] debugger helper exited unexpectedly (code=${code}, signal=${signal}); continuing without debugger`,
                            );
                        });
                    }

                    const controller = new ManifestController(principal);
                    controllerByConnection.set(connection, controller);
                    connection.register(
                        hubAccessManifestInterface,
                        {
                            getDesired: () => controller.getDesired(),
                            getCurrent: () => controller.getCurrent(),
                            setCurrent: (params) => controller.setCurrent(params),
                            watchDesired: (_params, _ctx, stream) => controller.watchDesired(stream),
                            watchCurrent: (_params, _ctx, stream) => controller.watchCurrent(stream),
                        },
                        { serviceId },
                    );

                    connection.enableReflection({ serviceId });
                    await hub.registerServiceIdNamespace(serviceId, { requestPermissionIfDenied: true });

                    await register({
                        connection,
                        hub,
                        nodeId,
                        serviceId,
                        identity: principal.identity,
                        principal,
                        signal: connectionAbort.signal,
                    });
                } catch (e) {
                    const connectionWasOpen = !connectionAbort.signal.aborted;
                    if (connectionWasOpen) connectionAbort.abort(e);
                    await debuggerDisposal;
                    if (connectionWasOpen) {
                        console.error(e);
                    }
                    throw e;
                }
            },
        ).done;
    } finally {
        clearInterval(processKeepAlive);
    }
}

function humanizeServiceId(serviceId: string): string {
    const name = serviceId.split('/').filter(Boolean).at(-1) ?? serviceId;
    const humanized = name.replace(/[-_]+/g, ' ').trim();
    return humanized.length === 0 ? serviceId : `${humanized[0].toUpperCase()}${humanized.slice(1)}`;
}
