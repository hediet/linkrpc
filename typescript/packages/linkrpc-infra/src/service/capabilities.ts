import {
    base64UrlToBytes,
    capabilityFreshAt,
    crypto,
    type PrincipalWithStore,
    readSignature,
    resolveSigningKey,
    type SignedCapability,
    signedHash,
    signingInput,
} from '@hediet/linkrpc';

const MAX_CAPABILITY_CHAIN_DEPTH = 16;

type CapabilityPrincipal = Pick<PrincipalWithStore, 'identity' | 'capBag'>;

export interface DiscardInvalidCapabilitiesOptions {
    readonly nowMs?: number;
    readonly onWarn?: (message: string) => void;
}

export interface FilterValidCapabilitiesResult {
    readonly capabilities: SignedCapability[];
    readonly discarded: number;
}

interface CapabilityInfo {
    readonly cap: SignedCapability;
    hash?: string;
    invalidReason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPattern(value: unknown): boolean {
    if (!isRecord(value)) return false;
    const hasExact = 'exact' in value;
    const hasPrefix = 'prefix' in value;
    if (hasExact === hasPrefix) return false;
    return hasExact ? typeof value.exact === 'string' : typeof value.prefix === 'string';
}

function isParamMatcher(value: unknown): boolean {
    if (!isRecord(value)) return false;
    const variants = ['exact', 'enum', 'prefix', 'subsetOf', 'any'].filter((key) => key in value);
    if (variants.length !== 1) return false;
    switch (variants[0]) {
        case 'exact':
            return true;
        case 'enum':
            return Array.isArray(value.enum);
        case 'prefix':
            return typeof value.prefix === 'string';
        case 'subsetOf':
            return Array.isArray(value.subsetOf) && value.subsetOf.every((entry) => typeof entry === 'string');
        case 'any':
            return value.any === true;
        default:
            return false;
    }
}

function isPermission(value: unknown): boolean {
    if (!isRecord(value) || !isRecord(value.target)) return false;
    const target = value.target;
    if (
        !isPattern(target.serviceId)
        || !isPattern(target.interfaceId)
        || !Array.isArray(target.members)
        || !target.members.every(isPattern)
        || (target.interfaceHash !== undefined && typeof target.interfaceHash !== 'string')
        || (value.canInvoke !== undefined && typeof value.canInvoke !== 'boolean')
        || (value.canDelegate !== undefined && typeof value.canDelegate !== 'boolean')
    ) {
        return false;
    }
    if (value.params !== undefined && (!isRecord(value.params) || !Object.values(value.params).every(isParamMatcher))) {
        return false;
    }
    if (
        value.callBind !== undefined
        && (!isRecord(value.callBind) || value.callBind.alg !== 'sha256' || typeof value.callBind.payloadHash !== 'string')
    ) {
        return false;
    }
    return true;
}

function structuralError(value: unknown): string | undefined {
    if (!isRecord(value)) return 'malformed capability';
    const cap = value;
    if (
        typeof cap.issuer !== 'string'
        || typeof cap.audience !== 'string'
        || typeof cap.nonce !== 'string'
        || !Array.isArray(cap.permissions)
        || !cap.permissions.every(isPermission)
    ) {
        return 'malformed capability';
    }
    if (cap.expiresAtMs !== undefined && (typeof cap.expiresAtMs !== 'number' || !Number.isFinite(cap.expiresAtMs))) {
        return 'malformed expiration';
    }
    if (cap.parentHash !== undefined && typeof cap.parentHash !== 'string') return 'malformed parent hash';
    return undefined;
}

async function intrinsicError(cap: SignedCapability, nowMs: number): Promise<string | undefined> {
    const malformed = structuralError(cap);
    if (malformed !== undefined) return malformed;
    if (!capabilityFreshAt(cap, nowMs)) return 'expired';

    const signature = readSignature(cap, 'capability');
    if (signature === undefined) return 'missing or malformed signature';
    const issuerKey = resolveSigningKey({
        principal: cap.issuer,
        keyId: signature.keyId,
        timeMs: nowMs,
    });
    if (issuerKey === undefined) return 'unresolvable issuer key';

    let signatureBytes: Uint8Array;
    try {
        signatureBytes = base64UrlToBytes(signature.sig);
    } catch {
        return 'malformed signature';
    }

    try {
        return (await crypto.verify(issuerKey.publicKey, signingInput('capability', cap), signatureBytes))
            ? undefined
            : 'bad signature';
    } catch {
        return 'malformed signed content';
    }
}

export async function discardInvalidCapabilities(
    principal: CapabilityPrincipal,
    options: DiscardInvalidCapabilitiesOptions = {},
): Promise<number> {
    const caps = [...principal.capBag.capabilities];
    if (caps.length === 0) return 0;
    const filtered = await filterValidCapabilities(caps, principal.identity.principal, options);
    if (filtered.discarded === 0) return 0;

    await principal.capBag.clear();
    if (filtered.capabilities.length > 0) await principal.capBag.add(...filtered.capabilities);
    return filtered.discarded;
}

export async function filterValidCapabilities(
    capabilities: readonly SignedCapability[],
    principalId: string,
    options: DiscardInvalidCapabilitiesOptions = {},
): Promise<FilterValidCapabilitiesResult> {
    const nowMs = options.nowMs ?? Date.now();
    const uniqueCapabilities: SignedCapability[] = [];
    const seenHashes = new Set<string>();
    let malformedDuplicates = 0;
    for (const cap of capabilities) {
        let hash: string;
        try {
            hash = signedHash('capability', cap);
        } catch {
            uniqueCapabilities.push(cap);
            continue;
        }
        if (seenHashes.has(hash)) {
            malformedDuplicates++;
            options.onWarn?.('discarding persisted capability: duplicate');
            continue;
        }
        seenHashes.add(hash);
        uniqueCapabilities.push(cap);
    }

    const infos: CapabilityInfo[] = await Promise.all(
        uniqueCapabilities.map(async (cap) => {
            const info: CapabilityInfo = { cap };
            info.invalidReason = await intrinsicError(cap, nowMs);
            if (structuralError(cap) === undefined) {
                try {
                    info.hash = signedHash('capability', cap);
                } catch {
                    info.invalidReason ??= 'malformed signed content';
                }
            }
            return info;
        }),
    );

    const byHash = new Map<string, CapabilityInfo[]>();
    for (const info of infos) {
        if (info.hash === undefined) continue;
        const entries = byHash.get(info.hash) ?? [];
        entries.push(info);
        byHash.set(info.hash, entries);
    }

    const retained = new Set<CapabilityInfo>();
    const validateChain = (
        info: CapabilityInfo,
        expectedAudience: string,
        depth: number,
        path: ReadonlySet<string>,
    ): { ok: true; chain: CapabilityInfo[] } | { ok: false; reason: string } => {
        if (depth > MAX_CAPABILITY_CHAIN_DEPTH) return { ok: false, reason: 'chain too deep' };
        if (info.invalidReason !== undefined) return { ok: false, reason: info.invalidReason };
        if (info.cap.audience !== expectedAudience) return { ok: false, reason: 'audience mismatch' };
        if (info.cap.parentHash === undefined) return { ok: true, chain: [info] };
        if (path.has(info.cap.parentHash)) return { ok: false, reason: 'cyclic parent chain' };

        const parents = byHash.get(info.cap.parentHash);
        if (parents === undefined) return { ok: false, reason: 'parent capability not present' };
        const nextPath = new Set(path).add(info.cap.parentHash);
        let parentReason = 'parent capability is invalid';
        for (const parent of parents) {
            const result = validateChain(parent, info.cap.issuer, depth + 1, nextPath);
            if (result.ok) return { ok: true, chain: [info, ...result.chain] };
            parentReason = result.reason;
        }
        return { ok: false, reason: parentReason };
    };

    for (const info of infos) {
        if (info.cap.audience !== principalId) continue;
        const result = validateChain(info, principalId, 1, new Set(info.hash === undefined ? [] : [info.hash]));
        if (result.ok) {
            for (const entry of result.chain) retained.add(entry);
        } else {
            info.invalidReason ??= result.reason;
        }
    }

    const validCaps = infos.filter((info) => retained.has(info)).map((info) => info.cap);
    const discarded = infos.length - validCaps.length + malformedDuplicates;

    for (const info of infos) {
        if (retained.has(info)) continue;
        options.onWarn?.(`discarding persisted capability: ${info.invalidReason ?? 'not usable by this principal'}`);
    }
    return { capabilities: validCaps, discarded };
}
