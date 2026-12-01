package io.linkrpc.okhttp

import io.linkrpc.protocol.JsonRpcMessage
import io.linkrpc.protocol.ResolvedEndpoint
import io.linkrpc.protocol.parseEndpointUri
import io.linkrpc.transport.InitializeHandshake
import io.linkrpc.transport.MessageTransport
import io.linkrpc.transport.TransportClosedException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.atomic.AtomicBoolean

/**
 * WebSocket [MessageTransport] backed by OkHttp 4.x (compatible with JVM 11+ and Android API 26+).
 *
 * Implements spec ch. 02 §3:
 * - Each LinkRPC message is sent as a single WebSocket text frame (no `\n` delimiter).
 * - Any `?token=` query parameter in the endpoint URL is stripped from the URL and sent
 *   in-band via the `hubrpc::initialize` handshake.
 * - Custom HTTP [headers] (e.g., `Authorization: Bearer <token>`) are supported for
 *   OAuth-authenticated gateway-signed WebSocket sessions.
 */
class OkHttpWebSocketTransport private constructor(
    private val webSocket: WebSocket,
    override val incoming: ReceiveChannel<JsonRpcMessage>,
    override val closed: CompletableDeferred<Throwable?>,
    private val isClosed: AtomicBoolean,
) : MessageTransport {

    override suspend fun send(message: JsonRpcMessage) {
        if (isClosed.get()) throw TransportClosedException()
        val ok = webSocket.send(message.toJsonString())
        if (!ok) {
            throw TransportClosedException("WebSocket send failed (closed or queue full)")
        }
    }

    override fun close() {
        if (isClosed.compareAndSet(false, true)) {
            runCatching { webSocket.close(1000, "Normal closure") }
            closed.complete(null)
        }
    }

    companion object {
        /**
         * Connects to a LinkRPC WebSocket endpoint and (by default) performs the
         * `hubrpc::initialize` handshake.
         *
         * @param endpointUrl `ws://` or `wss://` URL (may include `?token=...` which is stripped).
         * @param token explicit attribution token (overrides `?token=` in URL per spec ch. 02 §5.3).
         * @param headers optional HTTP upgrade headers (e.g. `Authorization: Bearer ...` for OAuth gateways).
         * @param performInitializeHandshake whether to run `hubrpc::initialize` as the first message (default true).
         * @param client OkHttpClient instance to use.
         */
        @JvmStatic
        @JvmOverloads
        suspend fun connect(
            endpointUrl: String,
            token: String? = null,
            headers: Map<String, String> = emptyMap(),
            performInitializeHandshake: Boolean = true,
            client: OkHttpClient = OkHttpClient(),
        ): OkHttpWebSocketTransport {
            val resolved = parseEndpointUri(endpointUrl)
            val wsSpec = resolved as? ResolvedEndpoint.Ws
                ?: throw IllegalArgumentException("Expected ws:// or wss:// endpoint, got: $endpointUrl")

            val effectiveToken = token ?: wsSpec.token
            val incomingChannel = Channel<JsonRpcMessage>(Channel.UNLIMITED)
            val closedDeferred = CompletableDeferred<Throwable?>()
            val openDeferred = CompletableDeferred<WebSocket>()
            val isClosed = AtomicBoolean(false)

            val requestBuilder = Request.Builder().url(wsSpec.url)
            for ((k, v) in headers) {
                requestBuilder.header(k, v)
            }

            val listener = object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    openDeferred.complete(webSocket)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val trimmed = text.trim()
                    if (trimmed.isEmpty()) return
                    val msg = try {
                        JsonRpcMessage.parse(trimmed)
                    } catch (_: Throwable) {
                        return
                    }
                    incomingChannel.trySend(msg)
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(code, reason)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (isClosed.compareAndSet(false, true)) {
                        incomingChannel.close()
                        closedDeferred.complete(null)
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (!openDeferred.isCompleted) {
                        openDeferred.completeExceptionally(t)
                    }
                    if (isClosed.compareAndSet(false, true)) {
                        incomingChannel.close(t)
                        closedDeferred.complete(t)
                    }
                }
            }

            client.newWebSocket(requestBuilder.build(), listener)
            val ws = openDeferred.await()
            val transport = OkHttpWebSocketTransport(ws, incomingChannel, closedDeferred, isClosed)

            if (performInitializeHandshake) {
                try {
                    InitializeHandshake.clientHandshake(transport, effectiveToken)
                } catch (e: Throwable) {
                    transport.close()
                    throw e
                }
            }

            return transport
        }
    }
}
