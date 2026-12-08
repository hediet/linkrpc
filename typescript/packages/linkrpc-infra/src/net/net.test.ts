import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, type Server, type Socket } from "node:net";
import { type IMessageTransport, LinkRpcConnection, TransportPair } from "@hediet/linkrpc";
import { afterEach, describe, expect, test } from "vitest";
import { connectTcp, forwardLocalPort, type TcpClient, TcpConnectError, TcpMultiplexSession } from "./client";
import { type PumpFrame, TCP_RECEIVE_WINDOW_BYTES, tcpInterface } from "./interface";
import { loopbackPolicy, privateNetworkPolicy, type TcpTargetPolicy } from "./policy";
import { registerTcpService } from "./server";
import { SocketPump } from "./socketPump";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Delivers incoming messages after `delayMs`, all messages of one window in a
 * single synchronous batch, like a socket read containing several frames.
 */
function batched(transport: IMessageTransport, delayMs: number): IMessageTransport {
	return {
		send: (message) => transport.send(message),
		dispose: () => transport.dispose(),
		setListener(listener) {
			if (!listener) {
				transport.setListener(undefined);
				return;
			}
			const queue: Parameters<typeof listener>[0][] = [];
			let flushScheduled = false;
			transport.setListener((message) => {
				queue.push(message);
				if (flushScheduled) return;
				flushScheduled = true;
				setTimeout(() => {
					flushScheduled = false;
					for (const queued of queue.splice(0)) listener(queued);
				}, delayMs);
			});
		},
	};
}

function createLinkedClient(policy: TcpTargetPolicy, options: { readonly batchDelayMs?: number } = {}): TcpClient {
	const pair = new TransportPair();
	const wrap = (transport: IMessageTransport): IMessageTransport =>
		options.batchDelayMs === undefined ? transport : batched(transport, options.batchDelayMs);
	const server = LinkRpcConnection.fromTransport(wrap(pair.b));
	registerTcpService(server, { serviceId: "test.net", policy });
	const client = LinkRpcConnection.fromTransport(wrap(pair.a));
	cleanups.push(() => {
		client.close();
		server.close();
	});
	return client.service("test.net").get(tcpInterface);
}

async function listen(handler: (socket: Socket) => void): Promise<number> {
	const server: Server = createServer({ allowHalfOpen: true }, handler);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("not bound");
	return address.port;
}

const echo = (socket: Socket): void => {
	socket.pipe(socket);
};

/** Sends `payload`, half-closes, and collects everything until the peer closes. */
async function exchange(port: number, payload: Buffer): Promise<Buffer> {
	const socket = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
	await once(socket, "connect");
	const chunks: Buffer[] = [];
	socket.on("data", (chunk: Buffer) => chunks.push(chunk));
	socket.end(payload);
	await once(socket, "end");
	socket.end();
	return Buffer.concat(chunks);
}

describe("connect", () => {
	test("forwards a payload larger than the receive window in both directions", async () => {
		const targetPort = await listen(echo);
		const client = createLinkedClient(loopbackPolicy());
		const forward = await forwardLocalPort({
			client,
			target: { host: "127.0.0.1", port: targetPort },
			listen: { host: "127.0.0.1", port: 0 },
		});
		cleanups.push(() => forward.close());

		const payload = randomBytes(1024 * 1024);
		const received = await exchange(forward.address.port, payload);
		expect(received.equals(payload)).toBe(true);
	});

	test("delivers a response the target sends only after the client's half-close", async () => {
		const targetPort = await listen((socket) => {
			const chunks: Buffer[] = [];
			socket.on("data", (chunk: Buffer) => chunks.push(chunk));
			socket.on("end", () => socket.end(`got ${Buffer.concat(chunks).toString()}`));
		});
		const client = createLinkedClient(loopbackPolicy());
		const forward = await forwardLocalPort({
			client,
			target: { host: "127.0.0.1", port: targetPort },
			listen: { host: "127.0.0.1", port: 0 },
		});
		cleanups.push(() => forward.close());

		expect((await exchange(forward.address.port, Buffer.from("request"))).toString()).toBe("got request");
	});

	test("delivers the complete tail of a large response over a slow, batching link", async () => {
		const response = randomBytes(2 * 1024 * 1024);
		const targetPort = await listen((socket) => {
			socket.resume();
			socket.on("end", () => socket.end(response));
		});
		const client = createLinkedClient(loopbackPolicy(), { batchDelayMs: 10 });
		const forward = await forwardLocalPort({
			client,
			target: { host: "127.0.0.1", port: targetPort },
			listen: { host: "127.0.0.1", port: 0 },
		});
		cleanups.push(() => forward.close());

		for (let i = 0; i < 3; i++) {
			const received = await exchange(forward.address.port, Buffer.from("request"));
			expect(received.byteLength).toBe(response.byteLength);
			expect(received.equals(response)).toBe(true);
		}
	});

	test("rejects targets outside the policy without connecting", async () => {
		const targetPort = await listen(() => {
			throw new Error("must not be reached");
		});
		const client = createLinkedClient(privateNetworkPolicy());
		const [local] = await socketPair();
		await expect(connectTcp(client, { host: "127.0.0.1", port: targetPort }, local)).rejects.toThrow(
			/TargetDenied.*outside private networks/,
		);
		expect(local.destroyed).toBe(true);
	});

	test("reports unreachable targets", async () => {
		const unusedPort = await listen(() => undefined);
		await cleanups.pop()?.();
		const client = createLinkedClient(loopbackPolicy());
		const [local] = await socketPair();
		await expect(connectTcp(client, { host: "127.0.0.1", port: unusedPort }, local)).rejects.toBeInstanceOf(
			TcpConnectError,
		);
	});
});

describe("multiplex", () => {
	test("runs concurrent logical connections over one call", async () => {
		const targetPort = await listen(echo);
		const client = createLinkedClient(loopbackPolicy());
		const session = await TcpMultiplexSession.open(client, { host: "127.0.0.1", port: targetPort });
		cleanups.push(() => session.dispose());
		const entryPort = await listen((socket) => {
			void session.pipe(socket);
		});

		const payloads = [randomBytes(300 * 1024), randomBytes(10), randomBytes(70 * 1024)];
		const received = await Promise.all(payloads.map((payload) => exchange(entryPort, payload)));
		expect(received.map((buffer, i) => buffer.equals(payloads[i]))).toEqual([true, true, true]);
	});
});

test("multiplex delivers data that arrives in the same batch as `opened`", async () => {
	const targetPort = await listen((socket) => socket.end("BANNER"));
	const client = createLinkedClient(loopbackPolicy(), { batchDelayMs: 5 });
	const session = await TcpMultiplexSession.open(client, { host: "127.0.0.1", port: targetPort });
	cleanups.push(() => session.dispose());
	const entryPort = await listen((socket) => {
		void session.pipe(socket);
	});

	expect((await exchange(entryPort, Buffer.alloc(0))).toString()).toBe("BANNER");
});

test("pump sends everything it read even if the socket closes while it waits for credit", async () => {
	const [local, remote] = await socketPair();
	local.pause();
	const payload = randomBytes(TCP_RECEIVE_WINDOW_BYTES + 44 * 1024);
	remote.end(payload);
	const frames: PumpFrame[] = [];
	const pump = new SocketPump(local, (frame) => {
		frames.push(frame);
	});
	const sentBytes = (): number =>
		frames.reduce((sum, f) => sum + (f.type === "data" ? Buffer.from(f.dataBase64, "base64").byteLength : 0), 0);

	const socketClosed = once(local, "close");
	pump.handleFrame({ type: "end" });
	await new Promise((resolve) => setTimeout(resolve, 50));
	pump.start();
	while (sentBytes() < TCP_RECEIVE_WINDOW_BYTES) await new Promise((resolve) => setTimeout(resolve, 5));
	await socketClosed;
	pump.handleFrame({ type: "credit", bytes: TCP_RECEIVE_WINDOW_BYTES });

	expect((await pump.closed).reason).toBe("closed");
	expect({ sent: sentBytes(), last: frames.at(-1) }).toEqual({ sent: payload.byteLength, last: { type: "end" } });
});

describe("policy", () => {
	test("classifies addresses", async () => {
		const decide = async (policy: TcpTargetPolicy, host: string) => {
			const decision = await policy.resolve({ host, port: 5555 });
			return "allowed" in decision ? decision.allowed.address : "denied";
		};
		const lan = privateNetworkPolicy();
		const lanAndLoopback = privateNetworkPolicy({ includeLoopback: true });
		expect({
			lan: await decide(lan, "192.168.178.20"),
			mappedLan: await decide(lan, "::ffff:10.1.2.3"),
			publicAddress: await decide(lan, "8.8.8.8"),
			loopbackDenied: await decide(lan, "127.0.0.1"),
			loopbackAllowed: await decide(lanAndLoopback, "127.0.0.1"),
			wrongPort: await decide(loopbackPolicy([9222]), "127.0.0.1"),
		}).toMatchInlineSnapshot(`
			{
			  "lan": "192.168.178.20",
			  "loopbackAllowed": "127.0.0.1",
			  "loopbackDenied": "denied",
			  "mappedLan": "10.1.2.3",
			  "publicAddress": "denied",
			  "wrongPort": "denied",
			}
		`);
		expect(["127.0.0.1", "::1"]).toContain(await decide(lanAndLoopback, "localhost"));
	});
});

async function socketPair(): Promise<[Socket, Socket]> {
	let accepted!: (socket: Socket) => void;
	const remote = new Promise<Socket>((resolve) => {
		accepted = resolve;
	});
	const port = await listen((socket) => accepted(socket));
	const local = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
	await once(local, "connect");
	const other = await remote;
	cleanups.push(() => {
		local.destroy();
		other.destroy();
	});
	return [local, other];
}
