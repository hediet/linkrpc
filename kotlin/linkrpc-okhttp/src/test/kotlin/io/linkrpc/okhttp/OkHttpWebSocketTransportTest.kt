package io.linkrpc.okhttp

import io.linkrpc.connection.JsonRpcChannel
import io.linkrpc.connection.LinkRpcConnection
import io.linkrpc.protocol.JsonRpcError
import io.linkrpc.protocol.JsonRpcMessage
import io.linkrpc.transport.InitializeHandshakeException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test
import java.util.concurrent.atomic.AtomicReference

class OkHttpWebSocketTransportTest {

    @Test
    fun stripsTokenFromUrlAndPerformsInitializeHandshakeAndRpcCall() = runBlocking {
        val server = MockWebServer()
        val capturedAuthHeader = AtomicReference<String?>()
        val capturedRequestPath = AtomicReference<String?>()

        server.enqueue(
            MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {}

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(code, reason)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val msg = JsonRpcMessage.parse(text) as JsonRpcMessage.Request
                    when (msg.method) {
                        "hubrpc::initialize" -> {
                            val token = (msg.params as JsonObject)["token"]?.jsonPrimitive?.content
                            if (token == "secret-tok") {
                                webSocket.send(
                                    JsonRpcMessage.SuccessResponse(
                                        id = msg.id,
                                        result = buildJsonObject { put("protocolVersion", 1) },
                                    ).toJsonString()
                                )
                            } else {
                                webSocket.send(
                                    JsonRpcMessage.ErrorResponse(
                                        id = msg.id,
                                        error = JsonRpcError.invalidRequest("unauthenticated"),
                                    ).toJsonString()
                                )
                                webSocket.close(1008, "unauthenticated")
                            }
                        }
                        "com.example.echo::ping" -> {
                            webSocket.send(
                                JsonRpcMessage.SuccessResponse(
                                    id = msg.id,
                                    result = buildJsonObject { put("pong", true) },
                                ).toJsonString()
                            )
                        }
                    }
                }
            })
        )
        server.start()

        val client = okhttp3.OkHttpClient()
        try {
            val wsUrl = "ws://${server.hostName}:${server.port}/rpc?token=secret-tok"
            val transport = OkHttpWebSocketTransport.connect(
                endpointUrl = wsUrl,
                headers = mapOf("Authorization" to "Bearer oauth-jwt"),
                client = client,
            )
            val conn = LinkRpcConnection(JsonRpcChannel(transport))
            try {
                val res = conn.call("com.example.echo", "ping").jsonObject
                assertEquals(true, res["pong"]?.jsonPrimitive?.content?.toBoolean())

                val recorded = server.takeRequest()
                capturedRequestPath.set(recorded.path)
                capturedAuthHeader.set(recorded.getHeader("Authorization"))
                // Token must NOT appear in the WebSocket URL (spec ch. 02 §3)
                assertEquals("/rpc", capturedRequestPath.get())
                // Custom OAuth header for gateway-signed sessions must be forwarded
                assertEquals("Bearer oauth-jwt", capturedAuthHeader.get())
            } finally {
                conn.close()
                client.dispatcher.executorService.shutdown()
                client.connectionPool.evictAll()
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun rejectsUnauthenticatedHandshake() {
        val server = MockWebServer()
        server.enqueue(
            MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    val msg = JsonRpcMessage.parse(text) as JsonRpcMessage.Request
                    webSocket.send(
                        JsonRpcMessage.ErrorResponse(
                            id = msg.id,
                            error = JsonRpcError.invalidRequest("unauthenticated"),
                        ).toJsonString()
                    )
                    webSocket.close(1008, "unauthenticated")
                }
            })
        )
        server.start()

        try {
            val wsUrl = "ws://${server.hostName}:${server.port}/rpc?token=wrong"
            assertThrows(InitializeHandshakeException::class.java) {
                runBlocking { OkHttpWebSocketTransport.connect(wsUrl) }
            }
        } finally {
            server.shutdown()
        }
    }
}
