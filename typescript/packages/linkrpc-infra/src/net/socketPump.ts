import type { Socket } from "node:net";
import { type PumpFrame, TCP_MAX_FRAME_BYTES, TCP_RECEIVE_WINDOW_BYTES } from "./interface";

/**
 * Why the local socket closed: `closed` after a graceful exchange of both
 * half-closes, `aborted` after {@link SocketPump.close}.
 */
export type PumpCloseReason = "closed" | "aborted" | "protocolError" | "error";

export interface PumpResult {
	readonly reason: PumpCloseReason;
	readonly message?: string;
	readonly bytesSent: number;
	readonly bytesReceived: number;
}

/**
 * Moves bytes between a local socket and a peer that speaks the `linkrpc.net.tcp`
 * pump frames. Both ends of a connection run one pump, so the protocol is
 * symmetric once the connection is established:
 *
 *  - socket bytes leave as `data` frames, limited by the credit the peer granted;
 *  - received `data` is written to the socket, then acknowledged with `credit`;
 *  - `end` is forwarded both ways as a TCP half-close.
 *
 * The socket must be created with `allowHalfOpen: true` and should be paused
 * until {@link start} is called.
 */
export class SocketPump {
	private readonly _outboundCredit = new ByteCredit(TCP_RECEIVE_WINDOW_BYTES);
	private _finishOutbound!: () => void;
	private _inboundCredit = TCP_RECEIVE_WINDOW_BYTES;
	private _input = Promise.resolve();
	private _started = false;
	private _finished = false;
	private _peerEnded = false;
	private _closeRequested = false;
	private _protocolError: Error | undefined;
	private _socketError: Error | undefined;
	private _bytesSent = 0;
	private _bytesReceived = 0;

	/**
	 * Resolves once the socket has closed, every byte read from it has been
	 * sent to the peer, and every received byte has been written.
	 */
	public readonly closed: Promise<PumpResult>;

	constructor(
		private readonly _socket: Socket,
		private readonly _send: (frame: PumpFrame) => void | Promise<void>,
	) {
		const outboundFinished = new Promise<void>((resolve) => {
			this._finishOutbound = resolve;
		});
		this._socket.on("error", (error) => this._abort({ socketError: error }));
		const socketClosed = new Promise<void>((resolve) => {
			this._socket.once("close", () => {
				if (!this._started) this._finishOutbound();
				resolve();
			});
		});
		this.closed = (async () => {
			await socketClosed;
			await outboundFinished;
			await this._input;
			this._finished = true;
			return this._result();
		})();
	}

	/** Starts reading the socket. Call once the peer is ready to receive frames. */
	start(): void {
		this._started = true;
		void this._pumpOutbound().finally(() => this._finishOutbound());
	}

	handleFrame(frame: PumpFrame): void {
		switch (frame.type) {
			case "credit":
				if (!this._outboundCredit.add(frame.bytes))
					this.failProtocol("Peer granted credit beyond the receive window");
				return;
			case "end":
				this._appendInput(async () => {
					if (this._peerEnded) throw new ProtocolError("Received duplicate end frame");
					this._peerEnded = true;
					this._socket.end();
				});
				return;
			case "data": {
				const data = Buffer.from(frame.dataBase64, "base64");
				if (data.byteLength > TCP_MAX_FRAME_BYTES) {
					this.failProtocol(`Data frame exceeds ${TCP_MAX_FRAME_BYTES} bytes`);
					return;
				}
				if (data.byteLength > this._inboundCredit) {
					this.failProtocol("Peer exceeded its receive credit");
					return;
				}
				this._inboundCredit -= data.byteLength;
				this._appendInput(async () => {
					if (this._peerEnded) throw new ProtocolError("Received data after end");
					if (this._socket.destroyed) return;
					if (!this._socket.write(data)) await drainOrClose(this._socket);
					this._bytesReceived += data.byteLength;
					this._inboundCredit += data.byteLength;
					if (data.byteLength > 0) await this._send({ type: "credit", bytes: data.byteLength });
				});
				return;
			}
		}
	}

	/** The peer abandoned the connection; drop it without a graceful half-close. No-op once finished. */
	close(): void {
		if (this._finished) return;
		this._closeRequested = true;
		this._abort({});
	}

	failProtocol(message: string): void {
		this._abort({ protocolError: new ProtocolError(message) });
	}

	private async _pumpOutbound(): Promise<void> {
		try {
			// `destroyOnReturn: false` keeps half-open sockets writable on Node 22 after the readable side ends.
			for await (const chunk of this._socket.iterator({ destroyOnReturn: false })) {
				const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				let offset = 0;
				while (offset < data.byteLength) {
					const bytes = await this._outboundCredit.take(
						Math.min(TCP_MAX_FRAME_BYTES, data.byteLength - offset),
					);
					const frame = data.subarray(offset, offset + bytes);
					offset += bytes;
					this._bytesSent += bytes;
					await this._send({ type: "data", dataBase64: frame.toString("base64") });
				}
			}
			if (this._socket.readableEnded) await this._send({ type: "end" });
		} catch (error) {
			this._abort({ socketError: error instanceof Error ? error : new Error(String(error)) });
		}
	}

	private _appendInput(action: () => Promise<void>): void {
		this._input = this._input.then(action).catch((error: unknown) => {
			if (error instanceof ProtocolError) this._abort({ protocolError: error });
			else this._abort({ socketError: error instanceof Error ? error : new Error(String(error)) });
		});
	}

	/** Ends the connection abnormally: pending credit waits fail and the socket is destroyed. */
	private _abort(cause: { readonly protocolError?: Error; readonly socketError?: Error }): void {
		this._protocolError ??= cause.protocolError;
		this._socketError ??= cause.socketError;
		this._outboundCredit.close(cause.protocolError ?? cause.socketError ?? new Error("TCP connection aborted"));
		this._socket.destroy();
	}

	private _result(): PumpResult {
		const stats = { bytesSent: this._bytesSent, bytesReceived: this._bytesReceived };
		if (this._protocolError) return { reason: "protocolError", message: this._protocolError.message, ...stats };
		if (this._closeRequested) return { reason: "aborted", ...stats };
		if (this._socketError) return { reason: "error", message: this._socketError.message, ...stats };
		return { reason: "closed", ...stats };
	}
}

function drainOrClose(socket: Socket): Promise<void> {
	return new Promise((resolve) => {
		const done = (): void => {
			socket.off("drain", done);
			socket.off("close", done);
			resolve();
		};
		socket.once("drain", done);
		socket.once("close", done);
	});
}

class ProtocolError extends Error {}

/** Bytes the peer is currently willing to receive; `take` waits until credit arrives. */
class ByteCredit {
	private _waiter: { resolve(): void; reject(error: Error): void } | undefined;
	private _closedError: Error | undefined;

	constructor(private _available: number) {}

	add(bytes: number): boolean {
		if (this._closedError) return true;
		if (this._available + bytes > TCP_RECEIVE_WINDOW_BYTES) return false;
		this._available += bytes;
		this._waiter?.resolve();
		this._waiter = undefined;
		return true;
	}

	async take(maxBytes: number): Promise<number> {
		while (this._available === 0) {
			if (this._closedError) throw this._closedError;
			await new Promise<void>((resolve, reject) => {
				this._waiter = { resolve, reject };
			});
		}
		const bytes = Math.min(maxBytes, this._available);
		this._available -= bytes;
		return bytes;
	}

	close(error: Error): void {
		if (this._closedError) return;
		this._closedError = error;
		this._waiter?.reject(error);
		this._waiter = undefined;
	}
}
