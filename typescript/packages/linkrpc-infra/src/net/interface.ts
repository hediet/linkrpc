import { applicationError, defineInterface, requestType } from "@hediet/linkrpc";
import { z } from "zod";

/**
 * Receive window each side grants its peer per connection. A sender may have
 * at most this many unacknowledged bytes in flight; the receiver returns
 * `credit` once bytes are written to its socket. Part of the contract.
 */
export const TCP_RECEIVE_WINDOW_BYTES = 256 * 1024;
/** Upper bound for the decoded payload of one `data` frame. */
export const TCP_MAX_FRAME_BYTES = 64 * 1024;
/** Upper bound for concurrently open connections in one `multiplex` session. */
export const TCP_MAX_MULTIPLEXED_CONNECTIONS = 32;

const zBase64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);
const zConnectionId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const zCredit = z.number().int().min(1).max(TCP_RECEIVE_WINDOW_BYTES);

const zTarget = z.object({
	host: z.string().min(1).max(253),
	port: z.number().int().min(1).max(65_535),
});
export type TcpTarget = z.infer<typeof zTarget>;

/** Frames both directions exchange once a connection is established. */
const zPumpFrames = [
	z.object({ type: z.literal("data"), dataBase64: zBase64 }),
	z.object({ type: z.literal("end") }),
	z.object({ type: z.literal("credit"), bytes: zCredit }),
] as const;

const zConnectClientFrame = z.discriminatedUnion("type", [...zPumpFrames]);
const zConnectServerFrame = z.discriminatedUnion("type", [
	z.object({ type: z.literal("ready"), targetAddress: z.string() }),
	...zPumpFrames,
]);

const zCloseReason = z.enum(["remoteClosed", "clientClosed", "protocolError", "error"]);

const zMultiplexClientFrame = z.discriminatedUnion("type", [
	z.object({ type: z.literal("open"), connectionId: zConnectionId }),
	z.object({ type: z.literal("close"), connectionId: zConnectionId }),
	...zPumpFrames.map((frame) => frame.extend({ connectionId: zConnectionId })),
]);
const zMultiplexServerFrame = z.discriminatedUnion("type", [
	z.object({ type: z.literal("ready"), maxConnections: z.number().int().min(1) }),
	z.object({ type: z.literal("opened"), connectionId: zConnectionId, targetAddress: z.string() }),
	z.object({
		type: z.literal("closed"),
		connectionId: zConnectionId,
		reason: zCloseReason.or(z.literal("limit")),
		message: z.string().optional(),
	}),
	...zPumpFrames.map((frame) => frame.extend({ connectionId: zConnectionId })),
]);

export type PumpFrame = z.infer<(typeof zPumpFrames)[number]>;
export type ConnectClientFrame = z.infer<typeof zConnectClientFrame>;
export type ConnectServerFrame = z.infer<typeof zConnectServerFrame>;
export type MultiplexClientFrame = z.infer<typeof zMultiplexClientFrame>;
export type MultiplexServerFrame = z.infer<typeof zMultiplexServerFrame>;
export type TcpCloseReason = z.infer<typeof zCloseReason>;

export const tcpTargetDenied = applicationError("TargetDenied", {
	message: "The TCP target is not allowed by this endpoint's policy",
	data: z.object({ reason: z.string() }),
});

export const tcpInterface = defineInterface(
	{
		id: "linkrpc.net.tcp",
		description: [
			"Raw duplex TCP byte streams to targets reachable from the serving endpoint, subject to its target policy.",
			"Bytes travel as base64 `data` frames of at most 64 KiB. Each side may have at most 256 KiB unacknowledged",
			"in flight per connection and returns `credit` after writing received bytes. `end` half-closes the sender's side.",
		].join(" "),
	},
	{
		/** One connection per call. The result arrives once the target socket has closed. */
		connect: requestType(zTarget, z.object({ reason: zCloseReason, message: z.string().optional() }))
			.withErrors([tcpTargetDenied] as const)
			.withStream({ client: zConnectClientFrame, server: zConnectServerFrame }),
		/** Many connections to one target over a single call, keyed by caller-chosen connection IDs. */
		multiplex: requestType(zTarget, z.object({ reason: z.literal("cancelled") }))
			.withErrors([tcpTargetDenied] as const)
			.withStream({ client: zMultiplexClientFrame, server: zMultiplexServerFrame }),
	},
);
