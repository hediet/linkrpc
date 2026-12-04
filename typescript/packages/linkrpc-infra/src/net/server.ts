import { createConnection, type Socket } from "node:net";
import type { LinkRpcConnection, StreamApi } from "@hediet/linkrpc";
import {
	type ConnectClientFrame,
	type ConnectServerFrame,
	type MultiplexClientFrame,
	type MultiplexServerFrame,
	type PumpFrame,
	TCP_MAX_MULTIPLEXED_CONNECTIONS,
	type TcpCloseReason,
	tcpInterface,
	tcpTargetDenied,
} from "./interface";
import type { ResolvedTcpTarget, TcpTargetPolicy } from "./policy";
import { type PumpCloseReason, SocketPump } from "./socketPump";

export interface TcpServiceOptions {
	readonly serviceId: string;
	readonly policy: TcpTargetPolicy;
	readonly log?: (line: string) => void;
}

/** Serves `linkrpc.net.tcp` on `connection`, connecting only to targets admitted by `policy`. */
export function registerTcpService(connection: LinkRpcConnection, options: TcpServiceOptions): void {
	const log = options.log ?? (() => undefined);
	connection.register(
		tcpInterface,
		{
			connect: async (target, _ctx, stream) => {
				const decision = await options.policy.resolve(target);
				if ("denied" in decision) {
					log(`tcp connect denied: ${decision.denied}`);
					return tcpTargetDenied.create({ reason: decision.denied });
				}
				return serveConnect(decision.allowed, stream, log);
			},
			multiplex: async (target, _ctx, stream) => {
				const decision = await options.policy.resolve(target);
				if ("denied" in decision) {
					log(`tcp multiplex denied: ${decision.denied}`);
					return tcpTargetDenied.create({ reason: decision.denied });
				}
				return new MultiplexSession(decision.allowed, stream, log).run();
			},
		},
		{ serviceId: options.serviceId },
	);
}

async function serveConnect(
	target: ResolvedTcpTarget,
	stream: StreamApi<ConnectClientFrame, ConnectServerFrame>,
	log: (line: string) => void,
): Promise<{ reason: TcpCloseReason; message?: string }> {
	const early: PumpFrame[] = [];
	let pump: SocketPump | undefined;
	stream.onMessage((frame) => (pump ? pump.handleFrame(frame) : early.push(frame)));

	const socket = openTargetSocket(target);
	try {
		await waitForConnect(socket, stream.signal);
	} catch (error) {
		socket.destroy();
		if (stream.signal.aborted) return { reason: "clientClosed" };
		const message = error instanceof Error ? error.message : String(error);
		log(`tcp connect to ${target.address}:${target.port} failed: ${message}`);
		return { reason: "error", message };
	}

	const activePump = new SocketPump(socket, (frame) => stream.send(frame));
	pump = activePump;
	const abort = (): void => activePump.close();
	stream.signal.addEventListener("abort", abort, { once: true });
	try {
		await stream.send({ type: "ready", targetAddress: describeRemote(socket, target) });
		for (const frame of early.splice(0)) activePump.handleFrame(frame);
		activePump.start();
	} catch {
		activePump.close();
	}
	const result = await activePump.closed;
	stream.signal.removeEventListener("abort", abort);
	return { reason: serverCloseReason(result.reason), ...(result.message ? { message: result.message } : {}) };
}

interface MultiplexEntry {
	readonly socket: Socket;
	readonly early: PumpFrame[];
	pump?: SocketPump;
}

class MultiplexSession {
	private readonly _connections = new Map<string, MultiplexEntry>();

	constructor(
		private readonly _target: ResolvedTcpTarget,
		private readonly _stream: StreamApi<MultiplexClientFrame, MultiplexServerFrame>,
		private readonly _log: (line: string) => void,
	) {}

	async run(): Promise<{ reason: "cancelled" }> {
		this._stream.onMessage((frame) => this._handle(frame));
		this._send({ type: "ready", maxConnections: TCP_MAX_MULTIPLEXED_CONNECTIONS });
		if (!this._stream.signal.aborted) {
			await new Promise<void>((resolve) =>
				this._stream.signal.addEventListener("abort", () => resolve(), { once: true }),
			);
		}
		for (const entry of this._connections.values()) {
			if (entry.pump) entry.pump.close();
			else entry.socket.destroy();
		}
		this._connections.clear();
		return { reason: "cancelled" };
	}

	private _handle(frame: MultiplexClientFrame): void {
		const { connectionId } = frame;
		if (frame.type === "open") {
			if (this._connections.has(connectionId)) {
				this._connections.get(connectionId)?.pump?.failProtocol("Duplicate connection ID");
				return;
			}
			if (this._connections.size >= TCP_MAX_MULTIPLEXED_CONNECTIONS) {
				this._send({ type: "closed", connectionId, reason: "limit" });
				return;
			}
			this._open(connectionId);
			return;
		}
		const entry = this._connections.get(connectionId);
		if (!entry) {
			if (frame.type !== "close") {
				this._send({ type: "closed", connectionId, reason: "protocolError", message: "Unknown connection ID" });
			}
			return;
		}
		if (frame.type === "close") {
			if (entry.pump) entry.pump.close();
			else entry.socket.destroy();
			return;
		}
		const pumpFrame = toPumpFrame(frame);
		if (entry.pump) entry.pump.handleFrame(pumpFrame);
		else entry.early.push(pumpFrame);
	}

	private _open(connectionId: string): void {
		const entry: MultiplexEntry = { socket: openTargetSocket(this._target), early: [] };
		this._connections.set(connectionId, entry);
		waitForConnect(entry.socket, this._stream.signal).then(
			() => {
				if (this._connections.get(connectionId) !== entry) return;
				const pump = new SocketPump(entry.socket, (frame) => this._send({ ...frame, connectionId }));
				entry.pump = pump;
				this._send({ type: "opened", connectionId, targetAddress: describeRemote(entry.socket, this._target) });
				for (const frame of entry.early.splice(0)) pump.handleFrame(frame);
				pump.start();
				void pump.closed.then((result) => {
					this._connections.delete(connectionId);
					this._send({
						type: "closed",
						connectionId,
						reason: serverCloseReason(result.reason),
						...(result.message ? { message: result.message } : {}),
					});
				});
			},
			(error: unknown) => {
				entry.socket.destroy();
				if (this._connections.get(connectionId) !== entry) return;
				this._connections.delete(connectionId);
				const message = error instanceof Error ? error.message : String(error);
				this._log(`tcp multiplex connect to ${this._target.address}:${this._target.port} failed: ${message}`);
				this._send({ type: "closed", connectionId, reason: "error", message });
			},
		);
	}

	private _send(frame: MultiplexServerFrame): Promise<void> {
		if (this._stream.signal.aborted) return Promise.resolve();
		return this._stream.send(frame).catch(() => undefined);
	}
}

function toPumpFrame(frame: Exclude<MultiplexClientFrame, { type: "open" | "close" }>): PumpFrame {
	switch (frame.type) {
		case "data":
			return { type: "data", dataBase64: frame.dataBase64 };
		case "end":
			return { type: "end" };
		case "credit":
			return { type: "credit", bytes: frame.bytes };
	}
}

function serverCloseReason(reason: PumpCloseReason): TcpCloseReason {
	switch (reason) {
		case "closed":
			return "remoteClosed";
		case "aborted":
			return "clientClosed";
		default:
			return reason;
	}
}

function openTargetSocket(target: ResolvedTcpTarget): Socket {
	const socket = createConnection({ host: target.address, port: target.port, allowHalfOpen: true });
	socket.pause();
	return socket;
}

function describeRemote(socket: Socket, target: ResolvedTcpTarget): string {
	return `${socket.remoteAddress ?? target.address}:${socket.remotePort ?? target.port}`;
}

export function waitForConnect(socket: Socket, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const cleanup = (): void => {
			socket.off("connect", onConnect);
			socket.off("error", onError);
			signal.removeEventListener("abort", onAbort);
		};
		const onConnect = (): void => {
			cleanup();
			resolve();
		};
		const onError = (error: Error): void => {
			cleanup();
			reject(error);
		};
		const onAbort = (): void => {
			cleanup();
			reject(new Error("Connection attempt cancelled"));
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		socket.once("connect", onConnect);
		socket.once("error", onError);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
