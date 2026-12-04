import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { TcpTarget } from "./interface";

/** A policy-approved target: always a literal IP, so later DNS answers cannot redirect the connection. */
export interface ResolvedTcpTarget {
	readonly address: string;
	readonly port: number;
}

export type TcpPolicyDecision = { readonly allowed: ResolvedTcpTarget } | { readonly denied: string };

export interface TcpTargetPolicy {
	resolve(target: TcpTarget): Promise<TcpPolicyDecision>;
}

export type AddressRange = { readonly address: string; readonly prefix: number };

export const LOOPBACK_RANGES: readonly AddressRange[] = [
	{ address: "127.0.0.0", prefix: 8 },
	{ address: "::1", prefix: 128 },
];

/** RFC 1918, IPv4 link-local, IPv6 unique-local and link-local ranges. */
export const PRIVATE_NETWORK_RANGES: readonly AddressRange[] = [
	{ address: "10.0.0.0", prefix: 8 },
	{ address: "172.16.0.0", prefix: 12 },
	{ address: "192.168.0.0", prefix: 16 },
	{ address: "169.254.0.0", prefix: 16 },
	{ address: "fc00::", prefix: 7 },
	{ address: "fe80::", prefix: 10 },
];

/**
 * Allows targets whose resolved address lies in one of `ranges`, optionally
 * restricted to `ports`. Host names are resolved once; the first allowed
 * address is returned and used for the connection.
 */
export function addressRangePolicy(options: {
	readonly ranges: readonly AddressRange[];
	readonly ports?: readonly number[];
	readonly description: string;
}): TcpTargetPolicy {
	const blockList = new BlockList();
	for (const range of options.ranges) {
		blockList.addSubnet(range.address, range.prefix, isIP(range.address) === 6 ? "ipv6" : "ipv4");
	}
	const ports = options.ports && new Set(options.ports);
	return {
		async resolve(target) {
			if (ports && !ports.has(target.port)) {
				return { denied: `Port ${target.port} is not allowed (${options.description})` };
			}
			const addresses = await resolveAddresses(target.host);
			const allowed = addresses.find((address) =>
				blockList.check(address, isIP(address) === 6 ? "ipv6" : "ipv4"),
			);
			if (!allowed) {
				return {
					denied: `${target.host} (${addresses.join(", ") || "unresolved"}) is outside ${options.description}`,
				};
			}
			return { allowed: { address: allowed, port: target.port } };
		},
	};
}

export function loopbackPolicy(ports?: readonly number[]): TcpTargetPolicy {
	return addressRangePolicy({ ranges: LOOPBACK_RANGES, ports, description: "loopback" });
}

/** Parses a comma-separated list such as `192.168.178.0/24, fd00::/8`. */
export function parseAddressRanges(list: string): AddressRange[] {
	return list
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
		.map((entry) => {
			const [address, prefixText] = entry.split("/");
			const family = isIP(address ?? "");
			const prefix = Number(prefixText);
			if (!family || !Number.isInteger(prefix) || prefix < 0 || prefix > (family === 6 ? 128 : 32)) {
				throw new Error(`Invalid CIDR range '${entry}'`);
			}
			return { address, prefix };
		});
}

export function privateNetworkPolicy(options: { readonly includeLoopback?: boolean } = {}): TcpTargetPolicy {
	return addressRangePolicy({
		ranges: options.includeLoopback ? [...LOOPBACK_RANGES, ...PRIVATE_NETWORK_RANGES] : PRIVATE_NETWORK_RANGES,
		description: options.includeLoopback ? "loopback and private networks" : "private networks",
	});
}

async function resolveAddresses(host: string): Promise<string[]> {
	const literal = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	if (isIP(literal)) return [unmapIpv4(literal)];
	try {
		return (await lookup(literal, { all: true, verbatim: true })).map((entry) => unmapIpv4(entry.address));
	} catch {
		return [];
	}
}

function unmapIpv4(address: string): string {
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
	return mapped ? mapped[1] : address;
}
