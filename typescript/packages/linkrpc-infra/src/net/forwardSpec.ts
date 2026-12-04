import type { TcpTarget } from "./interface";

export interface ForwardSpec {
	readonly listen: { readonly host: string; readonly port: number };
	readonly target: TcpTarget;
}

export function parseForwardSpec(spec: string): ForwardSpec {
	const parts = [...spec.matchAll(/\[([^\]]+)\]|([^:]+)/g)].map((match) => match[1] ?? match[2]);
	const [bindHost, bindPort, host, hostPort] = parts.length === 3 ? ["127.0.0.1", ...parts] : parts;
	if (parts.length < 3 || parts.length > 4 || !bindHost || !host) throw new Error(`Invalid forward spec '${spec}'`);
	return {
		listen: { host: bindHost, port: parsePort(bindPort, spec) },
		target: { host, port: parsePort(hostPort, spec) },
	};
}

function parsePort(value: string | undefined, spec: string): number {
	const port = Number(value);
	if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error(`Invalid port '${value}' in '${spec}'`);
	return port;
}
