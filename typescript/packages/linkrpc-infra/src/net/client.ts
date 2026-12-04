import { createServer, type Server, type Socket } from "node:net";
import { type InterfaceClient, isRpcFailure } from "@hediet/linkrpc";
import type { MultiplexServerFrame, PumpFrame, TcpTarget, tcpInterface } from "./interface";
import { type PumpResult, SocketPump } from "./socketPump";

export type TcpClient = InterfaceClient<typeof tcpInterface>;

/** How long a gracefully closed side waits for the other side to finish before cancelling. */
const SETTLE_GRACE_MS = 5_000;

export class TcpConnectError extends Error {}

/**
 * Pipes `socket` to `target` through one `connect` call. Resolves when the
 * local socket has closed; rejects with {@link TcpConnectError} when the
 * remote endpoint refuses or cannot reach the target.
 */
export async function connectTcp(client: TcpClient, target: TcpTarget, socket: Socket): Promise<PumpResult> {
	socket.pause();
	const early: PumpFrame[] = [];
	let pump: SocketPump | undefined;
	let onReady!: () => void;
	const ready = new Promise<void>((resolve) => {
		onReady = resolve;
	});
	const call = client.connect(target, {
		onMessage: (frame) => {
			if (frame.type === "ready") onReady();
			else if (pump) pump.handleFrame(frame);
			else early.push(frame);
		},
	});
	let settled = false;
	const outcome = call.then(
		(value) => {
			settled = true;
			return { value };
		},
		(error: unknown) => {
			settled = true;
			return { error };
		},
	);

	if ((await Promise.race([ready.then(() => "ready" as const), outcome])) !== "ready") {
		socket.destroy();
		throw new TcpConnectError(describeConnectFailure(await outcome, target));
	}

	const activePump = new SocketPump(socket, (frame) => call.send(frame));
	pump = activePump;
	for (const frame of early.splice(0)) activePump.handleFrame(frame);
	activePump.start();
	// Once the remote side is done, the local socket only needs to flush what it already received.
	void outcome.then(() => setTimeout(() => activePump.close(), SETTLE_GRACE_MS).unref());

	const result = await activePump.closed;
	if (!settled) {
		if (result.reason === "closed")
			setTimeout(() => void call.cancel().catch(() => undefined), SETTLE_GRACE_MS).unref();
		else void call.cancel().catch(() => undefined);
	}
	return result;
}

function describeConnectFailure(outcome: { value: unknown } | { error: unknown }, target: TcpTarget): string {
	const destination = `${target.host}:${target.port}`;
	if ("error" in outcome) {
		return `Cannot open ${destination}: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`;
	}
	if (isRpcFailure(outcome.value)) return `Cannot open ${destination}: ${JSON.stringify(outcome.value.error)}`;
	const result = outcome.value as { reason?: string; message?: string };
	return `Cannot open ${destination}: ${result.message ?? result.reason ?? "connection closed"}`;
}

/**
 * Many logical connections to one target over a single `multiplex` call.
 * Use {@link TcpMultiplexSession.open}; once {@link closed} settles, open a new session.
 */
export class TcpMultiplexSession {
	public static async open(client: TcpClient, target: TcpTarget): Promise<TcpMultiplexSession> {
		let session: TcpMultiplexSession | undefined;
		const early: MultiplexServerFrame[] = [];
		let onReady!: (maxConnections: number) => void;
		const ready = new Promise<number>((resolve) => {
			onReady = resolve;
		});
		const call = client.multiplex(target, {
			onMessage: (frame) => {
				if (frame.type === "ready") onReady(frame.maxConnections);
				else if (session) session._handle(frame);
				else early.push(frame);
			},
		});
		const closed = call.then(
			() => undefined,
			() => undefined,
		);
		const maxConnections = await Promise.race([
			ready,
			call.then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			),
		]);
		if (typeof maxConnections !== "number") {
			throw new TcpConnectError(describeConnectFailure(maxConnections, target));
		}
		session = new TcpMultiplexSession(call, closed, maxConnections);
		for (const frame of early.splice(0)) session._handle(frame);
		return session;
	}

	private readonly _connections = new Map<string, MultiplexClientEntry>();
	private _nextId = 0;

	private constructor(
		private readonly _call: ReturnType<TcpClient["multiplex"]>,
		public readonly closed: Promise<void>,
		public readonly maxConnections: number,
	) {
		void closed.then(() => {
			for (const entry of this._connections.values()) {
				if (entry.pump) entry.pump.close();
				else entry.socket.destroy();
			}
			this._connections.clear();
		});
	}

	/** Pipes `socket` through a new logical connection; resolves when the local socket has closed. */
	async pipe(socket: Socket): Promise<PumpResult> {
		socket.pause();
		const connectionId = `c${++this._nextId}`;
		const opened = new Promise<SocketPump>((resolve, reject) => {
			this._connections.set(connectionId, { socket, opened: resolve, failed: reject });
		});
		void this._send({ type: "open", connectionId });
		let pump: SocketPump;
		try {
			pump = await opened;
		} catch (error) {
			socket.destroy();
			throw error;
		}
		const result = await pump.closed;
		if (this._connections.get(connectionId)?.pump === pump && result.reason !== "closed") {
			void this._send({ type: "close", connectionId });
		}
		return result;
	}

	dispose(): void {
		void this._call.cancel().catch(() => undefined);
	}

	private _send(frame: Parameters<ReturnType<TcpClient["multiplex"]>["send"]>[0]): Promise<void> {
		return this._call.send(frame).catch(() => undefined);
	}

	private _handle(frame: MultiplexServerFrame): void {
		if (frame.type === "ready") return;
		const { connectionId } = frame;
		const entry = this._connections.get(connectionId);
		if (!entry) return;
		switch (frame.type) {
			case "opened": {
				// Created synchronously: frames dispatched right after `opened` must reach the pump.
				const pump = new SocketPump(entry.socket, (pumpFrame) => this._send({ ...pumpFrame, connectionId }));
				entry.pump = pump;
				pump.start();
				entry.opened(pump);
				return;
			}
			case "closed": {
				this._connections.delete(connectionId);
				const { pump } = entry;
				if (pump) {
					// The remote side has finished; let already-received bytes flush, then close.
					setTimeout(() => pump.close(), SETTLE_GRACE_MS).unref();
				} else {
					entry.failed(new TcpConnectError(frame.message ?? `Connection ${frame.reason}`));
				}
				return;
			}
			case "data":
				entry.pump?.handleFrame({ type: "data", dataBase64: frame.dataBase64 });
				return;
			case "end":
				entry.pump?.handleFrame({ type: "end" });
				return;
			case "credit":
				entry.pump?.handleFrame({ type: "credit", bytes: frame.bytes });
				return;
		}
	}
}

interface MultiplexClientEntry {
	readonly socket: Socket;
	readonly opened: (pump: SocketPump) => void;
	readonly failed: (error: Error) => void;
	pump?: SocketPump;
}

export interface LocalForward {
	/** The bound local address, useful when listening on port 0. */
	readonly address: { readonly host: string; readonly port: number };
	close(): Promise<void>;
}

/** Like `ssh -L`: every connection accepted on `listen` is piped to `target` via the remote endpoint. */
export async function forwardLocalPort(options: {
	readonly client: TcpClient;
	readonly target: TcpTarget;
	readonly listen: { readonly host: string; readonly port: number };
	readonly log?: (line: string) => void;
}): Promise<LocalForward> {
	const log = options.log ?? (() => undefined);
	const sockets = new Set<Socket>();
	const server: Server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
		sockets.add(socket);
		const peer = `${socket.remoteAddress}:${socket.remotePort}`;
		connectTcp(options.client, options.target, socket)
			.then(
				(result) =>
					log(`${peer}: ${result.reason} (sent ${result.bytesSent} B, received ${result.bytesReceived} B)`),
				(error: unknown) => log(`${peer}: ${error instanceof Error ? error.message : String(error)}`),
			)
			.finally(() => sockets.delete(socket));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.listen.port, options.listen.host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	const bound = server.address();
	if (!bound || typeof bound === "string") throw new Error("Local forward is not bound to a TCP address");
	return {
		address: { host: bound.address, port: bound.port },
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}
