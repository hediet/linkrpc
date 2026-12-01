package io.linkrpc.connection

import io.linkrpc.protocol.JsonRpcError
import io.linkrpc.protocol.JsonRpcId
import io.linkrpc.protocol.JsonRpcMessage
import io.linkrpc.transport.MessageTransport
import io.linkrpc.transport.TransportClosedException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Handler for inbound JSON-RPC requests and notifications arriving on an [RpcChannel].
 */
interface RequestHandler {
    suspend fun handleRequest(
        method: String,
        params: JsonObject,
        context: ServerCallContext,
    ): JsonElement

    suspend fun handleNotification(
        method: String,
        params: JsonObject,
    ) {}
}

/**
 * Bidirectional JSON-RPC + streaming channel over a [MessageTransport].
 */
interface RpcChannel : AutoCloseable {
    /** Completes when the channel closes. */
    val closed: CompletableDeferred<Throwable?>

    /** Sends a JSON-RPC request and awaits its result, throwing [RpcException] on failure. */
    suspend fun request(
        method: String,
        params: JsonObject = JsonObject(emptyMap()),
        timeoutMs: Long? = null,
    ): JsonElement

    /** Opens a streaming request handle for bidirectional `$stream::send` messages. */
    fun requestStream(
        method: String,
        params: JsonObject = JsonObject(emptyMap()),
    ): ClientStreamCall

    /** Sends a JSON-RPC notification (fire-and-forget, never answered). */
    suspend fun notify(
        method: String,
        params: JsonObject = JsonObject(emptyMap()),
    )

    /** Sets or replaces the inbound request/notification handler. */
    fun setHandler(handler: RequestHandler)

    override fun close()
}

/**
 * Default [RpcChannel] implementation over a [MessageTransport], implementing:
 * - JSON-RPC 2.0 request/response correlation (ch. 01)
 * - LinkRPC `$stream::send` payloads, `cancel`, and `ping`/`pong` (ch. 03)
 * - `peerDisconnected` failure of all in-flight calls on transport close (ch. 02 §1)
 */
class JsonRpcChannel @JvmOverloads constructor(
    private val transport: MessageTransport,
    parentScope: CoroutineScope? = null,
) : RpcChannel {

    private val scope = CoroutineScope(
        SupervisorJob(parentScope?.coroutineContext?.get(Job)) + Dispatchers.Default
    )
    private val nextId = AtomicLong(1)
    private val isClosed = AtomicBoolean(false)

    @Volatile
    private var handler: RequestHandler? = null

    private val pendingOutgoing = ConcurrentHashMap<JsonRpcId, PendingOutgoing>()
    private val activeInbound = ConcurrentHashMap<JsonRpcId, ActiveInbound>()

    override val closed: CompletableDeferred<Throwable?> = CompletableDeferred()

    private class PendingOutgoing(
        val id: JsonRpcId,
        val result: CompletableDeferred<JsonElement>,
        val incoming: Channel<JsonElement>,
        val requestSent: CompletableDeferred<Unit> = CompletableDeferred(),
        val pongs: ConcurrentHashMap<String, CompletableDeferred<String>> = ConcurrentHashMap(),
    )

    private class ActiveInbound(
        val id: JsonRpcId,
        val incoming: Channel<JsonElement>,
        val cancelled: CompletableDeferred<String?>,
        val pongs: ConcurrentHashMap<String, CompletableDeferred<String>> = ConcurrentHashMap(),
    )

    init {
        scope.launch {
            try {
                for (msg in transport.incoming) {
                    dispatchInbound(msg)
                }
            } finally {
                @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
                val cause = if (transport.closed.isCompleted) {
                    runCatching { transport.closed.getCompleted() }.getOrNull()
                } else {
                    null
                }
                failAllAndClose(cause)
            }
        }
    }

    override fun setHandler(handler: RequestHandler) {
        this.handler = handler
    }

    override suspend fun request(
        method: String,
        params: JsonObject,
        timeoutMs: Long?,
    ): JsonElement {
        val call = requestStream(method, params)
        return if (timeoutMs != null) {
            try {
                withTimeout(timeoutMs) { call.result.await() }
            } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
                runCatching { call.cancel("idleTimeout") }
                throw RpcException(
                    RpcCallError.Remote(JsonRpcError.requestTimeout("Request timed out after ${timeoutMs}ms")),
                    e,
                )
            }
        } else {
            call.result.await()
        }
    }

    override fun requestStream(
        method: String,
        params: JsonObject,
    ): ClientStreamCall {
        val id = JsonRpcId.Num(nextId.getAndIncrement())
        val resultDeferred = CompletableDeferred<JsonElement>()
        val incomingChan = Channel<JsonElement>(Channel.UNLIMITED)
        val pending = PendingOutgoing(id, resultDeferred, incomingChan)

        if (isClosed.get()) {
            val err = RpcException(RpcCallError.Transport("Transport is closed"))
            resultDeferred.completeExceptionally(err)
            pending.requestSent.completeExceptionally(err)
            incomingChan.close()
        } else {
            pendingOutgoing[id] = pending
            scope.launch {
                try {
                    transport.send(JsonRpcMessage.Request(id = id, method = method, params = params))
                    pending.requestSent.complete(Unit)
                } catch (e: Throwable) {
                    if (pendingOutgoing.remove(id, pending)) {
                        val rpcEx = RpcException(
                            RpcCallError.Transport(e.message ?: "Failed to send request", e),
                            e,
                        )
                        pending.requestSent.completeExceptionally(rpcEx)
                        resultDeferred.completeExceptionally(rpcEx)
                        incomingChan.close()
                        pending.pongs.values.forEach { it.completeExceptionally(rpcEx) }
                    }
                }
            }
        }

        return object : ClientStreamCall {
            override val requestId: JsonRpcId = id
            override val incoming: ReceiveChannel<JsonElement> = incomingChan
            override val result: Deferred<JsonElement> = resultDeferred

            override suspend fun send(payload: JsonElement) {
                pending.requestSent.await()
                if (!pendingOutgoing.containsKey(id)) {
                    throw RpcException(RpcCallError.Local("Cannot send stream payload: request $id is not in flight"))
                }
                val msg = StreamMessage(
                    requestId = id,
                    dir = StreamDirection.TO_CALLEE,
                    payload = payload,
                    hasPayload = true,
                )
                sendStreamNotification(msg)
            }

            override suspend fun ping(nonce: String): String {
                pending.requestSent.await()
                if (!pendingOutgoing.containsKey(id)) {
                    throw RpcException(RpcCallError.Local("Cannot ping: request $id is not in flight"))
                }
                val pongDeferred = CompletableDeferred<String>()
                pending.pongs[nonce] = pongDeferred
                try {
                    sendStreamNotification(
                        StreamMessage(
                            requestId = id,
                            dir = StreamDirection.TO_CALLEE,
                            control = StreamControl.Ping(nonce),
                        )
                    )
                    return pongDeferred.await()
                } finally {
                    pending.pongs.remove(nonce, pongDeferred)
                }
            }

            override suspend fun cancel(reason: String?) {
                runCatching { pending.requestSent.await() }
                if (!pendingOutgoing.containsKey(id)) return
                runCatching {
                    sendStreamNotification(
                        StreamMessage(
                            requestId = id,
                            dir = StreamDirection.TO_CALLEE,
                            control = StreamControl.Cancel(reason),
                        )
                    )
                }
            }
        }
    }

    override suspend fun notify(method: String, params: JsonObject) {
        if (isClosed.get()) {
            throw RpcException(RpcCallError.Transport("Transport is closed"))
        }
        try {
            transport.send(JsonRpcMessage.Notification(method = method, params = params))
        } catch (e: Throwable) {
            throw RpcException(RpcCallError.Transport(e.message ?: "Failed to send notification", e), e)
        }
    }

    override fun close() {
        transport.close()
        failAllAndClose(null)
    }

    private suspend fun sendStreamNotification(msg: StreamMessage) {
        try {
            transport.send(
                JsonRpcMessage.Notification(
                    method = StreamProtocol.SEND_METHOD,
                    params = msg.toParamsObject(),
                )
            )
        } catch (e: TransportClosedException) {
            throw RpcException(RpcCallError.Transport(e.message ?: "Transport is closed", e), e)
        }
    }

    private fun dispatchInbound(msg: JsonRpcMessage) {
        when (msg) {
            is JsonRpcMessage.SuccessResponse -> {
                val pending = pendingOutgoing.remove(msg.id) ?: return
                pending.incoming.close()
                pending.result.complete(msg.result)
                pending.pongs.values.forEach {
                    it.completeExceptionally(RpcException(RpcCallError.Local("Request settled before pong")))
                }
            }
            is JsonRpcMessage.ErrorResponse -> {
                val pending = pendingOutgoing.remove(msg.id) ?: return
                pending.incoming.close()
                val ex = RpcException(RpcCallError.Remote(msg.error))
                pending.result.completeExceptionally(ex)
                pending.pongs.values.forEach { it.completeExceptionally(ex) }
            }
            is JsonRpcMessage.Notification -> {
                if (msg.method == StreamProtocol.SEND_METHOD) {
                    val paramsObj = msg.params as? JsonObject ?: return
                    val streamMsg = StreamMessage.fromParamsObject(paramsObj) ?: return
                    handleInboundStream(streamMsg)
                    return
                }
                val paramsObj = msg.params as? JsonObject ?: return
                val currentHandler = handler ?: return
                scope.launch {
                    runCatching { currentHandler.handleNotification(msg.method, paramsObj) }
                }
            }
            is JsonRpcMessage.Request -> {
                handleInboundRequest(msg)
            }
        }
    }

    private fun handleInboundStream(msg: StreamMessage) {
        when (msg.dir) {
            StreamDirection.TO_CALLER -> {
                val pending = pendingOutgoing[msg.requestId] ?: return
                when (val ctrl = msg.control) {
                    is StreamControl.Ping -> {
                        scope.launch {
                            runCatching {
                                sendStreamNotification(
                                    StreamMessage(
                                        requestId = msg.requestId,
                                        dir = StreamDirection.TO_CALLEE,
                                        control = StreamControl.Pong(ctrl.nonce),
                                    )
                                )
                            }
                        }
                    }
                    is StreamControl.Pong -> {
                        pending.pongs.remove(ctrl.nonce)?.complete(ctrl.nonce)
                    }
                    is StreamControl.Cancel -> {
                        // Ignore cancel traveling toCaller
                    }
                    null -> {
                        if (msg.hasPayload) {
                            pending.incoming.trySend(msg.payload ?: JsonNull)
                        }
                    }
                }
            }
            StreamDirection.TO_CALLEE -> {
                val active = activeInbound[msg.requestId] ?: return
                when (val ctrl = msg.control) {
                    is StreamControl.Cancel -> {
                        active.cancelled.complete(ctrl.reason)
                    }
                    is StreamControl.Ping -> {
                        scope.launch {
                            runCatching {
                                sendStreamNotification(
                                    StreamMessage(
                                        requestId = msg.requestId,
                                        dir = StreamDirection.TO_CALLER,
                                        control = StreamControl.Pong(ctrl.nonce),
                                    )
                                )
                            }
                        }
                    }
                    is StreamControl.Pong -> {
                        active.pongs.remove(ctrl.nonce)?.complete(ctrl.nonce)
                    }
                    null -> {
                        if (msg.hasPayload) {
                            active.incoming.trySend(msg.payload ?: JsonNull)
                        }
                    }
                }
            }
        }
    }

    private fun handleInboundRequest(req: JsonRpcMessage.Request) {
        // Spec ch. 01 §1: params MUST be a JSON object
        val paramsObj = req.params as? JsonObject
        if (paramsObj == null) {
            scope.launch {
                runCatching {
                    transport.send(
                        JsonRpcMessage.ErrorResponse(
                            id = req.id,
                            error = JsonRpcError.invalidParams("params must be a JSON object"),
                        )
                    )
                }
            }
            return
        }

        val currentHandler = handler
        if (currentHandler == null) {
            scope.launch {
                runCatching {
                    transport.send(
                        JsonRpcMessage.ErrorResponse(
                            id = req.id,
                            error = JsonRpcError.methodNotFound("Method not found: ${req.method}"),
                        )
                    )
                }
            }
            return
        }

        val incomingChan = Channel<JsonElement>(Channel.UNLIMITED)
        val cancelledDeferred = CompletableDeferred<String?>()
        val active = ActiveInbound(req.id, incomingChan, cancelledDeferred)
        activeInbound[req.id] = active

        val ctx = object : ServerCallContext {
            override val requestId: JsonRpcId = req.id
            override val wireMethod: String = req.method
            override val rawParams: JsonObject = paramsObj
            override val incoming: ReceiveChannel<JsonElement> = incomingChan
            override val cancelled: CompletableDeferred<String?> = cancelledDeferred

            override suspend fun send(payload: JsonElement) {
                if (!activeInbound.containsKey(req.id)) {
                    throw RpcException(RpcCallError.Local("Cannot send stream payload: request ${req.id} already settled"))
                }
                sendStreamNotification(
                    StreamMessage(
                        requestId = req.id,
                        dir = StreamDirection.TO_CALLER,
                        payload = payload,
                        hasPayload = true,
                    )
                )
            }

            override suspend fun ping(nonce: String): String {
                if (!activeInbound.containsKey(req.id)) {
                    throw RpcException(RpcCallError.Local("Cannot ping: request ${req.id} already settled"))
                }
                val pongDeferred = CompletableDeferred<String>()
                active.pongs[nonce] = pongDeferred
                try {
                    sendStreamNotification(
                        StreamMessage(
                            requestId = req.id,
                            dir = StreamDirection.TO_CALLER,
                            control = StreamControl.Ping(nonce),
                        )
                    )
                    return pongDeferred.await()
                } finally {
                    active.pongs.remove(nonce, pongDeferred)
                }
            }
        }

        scope.launch {
            val response: JsonRpcMessage = try {
                val result = currentHandler.handleRequest(req.method, paramsObj, ctx)
                JsonRpcMessage.SuccessResponse(id = req.id, result = result)
            } catch (e: RpcException) {
                val err = e.rpcError ?: JsonRpcError.internalError(e.message ?: "Internal error")
                JsonRpcMessage.ErrorResponse(id = req.id, error = err)
            } catch (e: Throwable) {
                JsonRpcMessage.ErrorResponse(
                    id = req.id,
                    error = JsonRpcError.internalError(e.message ?: "Internal error"),
                )
            } finally {
                activeInbound.remove(req.id, active)
                incomingChan.close()
                active.pongs.values.forEach {
                    it.completeExceptionally(RpcException(RpcCallError.Local("Request settled before pong")))
                }
            }
            runCatching { transport.send(response) }
        }
    }

    private fun failAllAndClose(cause: Throwable?) {
        if (isClosed.compareAndSet(false, true)) {
            val disconnectErr = RpcException(
                RpcCallError.Transport("Peer disconnected", cause),
                cause,
            )
            for ((id, pending) in pendingOutgoing) {
                if (pendingOutgoing.remove(id, pending)) {
                    pending.requestSent.completeExceptionally(disconnectErr)
                    pending.incoming.close()
                    pending.result.completeExceptionally(disconnectErr)
                    pending.pongs.values.forEach { it.completeExceptionally(disconnectErr) }
                }
            }
            for ((id, active) in activeInbound) {
                if (activeInbound.remove(id, active)) {
                    active.cancelled.complete("clientDisconnected")
                    active.incoming.close()
                    active.pongs.values.forEach { it.completeExceptionally(disconnectErr) }
                }
            }
            closed.complete(cause)
            scope.cancel()
        }
    }
}
