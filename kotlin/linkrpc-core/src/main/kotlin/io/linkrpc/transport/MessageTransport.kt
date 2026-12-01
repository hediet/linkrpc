package io.linkrpc.transport

import io.linkrpc.protocol.JsonRpcMessage
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.ReceiveChannel

/**
 * Thrown when attempting to send over a closed [MessageTransport].
 */
class TransportClosedException(
    message: String = "Transport is closed",
    cause: Throwable? = null,
) : IllegalStateException(message, cause)

/**
 * Abstract bidirectional JSON-RPC message transport (spec ch. 02 §1).
 *
 * Guarantees whole-message delivery and per-direction ordering. When closed,
 * [incoming] closes and [closed] completes (with `null` for clean close or a [Throwable] for error).
 */
interface MessageTransport : AutoCloseable {
    /** Stream of inbound messages from the peer. Closes when the transport terminates. */
    val incoming: ReceiveChannel<JsonRpcMessage>

    /** Completes once the transport is closed (null on clean close, exception on failure). */
    val closed: CompletableDeferred<Throwable?>

    /** Sends a single discrete JSON-RPC message to the peer. */
    suspend fun send(message: JsonRpcMessage)

    /** Closes the transport and releases underlying resources. Idempotent. */
    override fun close()
}
