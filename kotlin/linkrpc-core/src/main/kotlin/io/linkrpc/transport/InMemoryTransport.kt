package io.linkrpc.transport

import io.linkrpc.protocol.JsonRpcMessage
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ClosedSendChannelException
import kotlinx.coroutines.channels.ReceiveChannel
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Bidirectional in-memory [MessageTransport] pair for tests and in-process connections.
 */
class InMemoryTransport private constructor(
    override val incoming: ReceiveChannel<JsonRpcMessage>,
    private val outgoing: Channel<JsonRpcMessage>,
    private val peerClose: () -> Unit,
) : MessageTransport {

    private val isClosed = AtomicBoolean(false)
    override val closed: CompletableDeferred<Throwable?> = CompletableDeferred()

    override suspend fun send(message: JsonRpcMessage) {
        if (isClosed.get()) throw TransportClosedException()
        try {
            outgoing.send(message)
        } catch (e: ClosedSendChannelException) {
            throw TransportClosedException("Peer closed", e)
        }
    }

    override fun close() {
        if (isClosed.compareAndSet(false, true)) {
            outgoing.close()
            closed.complete(null)
            peerClose()
        }
    }

    private fun closeFromPeer() {
        if (isClosed.compareAndSet(false, true)) {
            outgoing.close()
            closed.complete(null)
        }
    }

    companion object {
        @JvmStatic
        @JvmOverloads
        fun createPair(capacity: Int = Channel.UNLIMITED): Pair<InMemoryTransport, InMemoryTransport> {
            val aToB = Channel<JsonRpcMessage>(capacity)
            val bToA = Channel<JsonRpcMessage>(capacity)
            lateinit var a: InMemoryTransport
            lateinit var b: InMemoryTransport
            a = InMemoryTransport(incoming = bToA, outgoing = aToB, peerClose = { b.closeFromPeer() })
            b = InMemoryTransport(incoming = aToB, outgoing = bToA, peerClose = { a.closeFromPeer() })
            return a to b
        }
    }
}
