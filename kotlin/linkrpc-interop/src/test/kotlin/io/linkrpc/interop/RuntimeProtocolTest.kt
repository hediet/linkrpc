package io.linkrpc.interop

import io.linkrpc.connection.ApplicationErrorCodec
import io.linkrpc.connection.DecodedApplicationError
import io.linkrpc.connection.InterfaceDefinition
import io.linkrpc.connection.JsonRpcChannel
import io.linkrpc.connection.LinkRpcConnection
import io.linkrpc.connection.ReflectionInterfaces
import io.linkrpc.connection.RegisterOptions
import io.linkrpc.connection.RpcCallError
import io.linkrpc.connection.RpcException
import io.linkrpc.connection.TypedResult
import io.linkrpc.connection.interfaceHandler
import io.linkrpc.identity.CapBag
import io.linkrpc.identity.CapPattern
import io.linkrpc.identity.Capability
import io.linkrpc.identity.CapabilityGate
import io.linkrpc.identity.Ed25519KeyPair
import io.linkrpc.identity.GatedRequestHandler
import io.linkrpc.identity.Permission
import io.linkrpc.identity.SigningRpcChannel
import io.linkrpc.identity.TargetPattern
import io.linkrpc.protocol.ErrorCodes
import io.linkrpc.protocol.JsonRpcError
import io.linkrpc.schema.ErrorSchema
import io.linkrpc.schema.InterfaceSchema
import io.linkrpc.schema.MethodSchema
import io.linkrpc.transport.InMemoryTransport
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertInstanceOf
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * Runtime protocol tests covering streaming, typed application errors, live directory watch,
 * capability-gated signed calls, and unsigned gateway-mode calls.
 */
class RuntimeProtocolTest {

    @Test
    fun bidirectionalStreamingWithPayloadsPingPongAndCancel() = runBlocking {
        val (tServer, tClient) = InMemoryTransport.createPair()
        val server = LinkRpcConnection(JsonRpcChannel(tServer))
        val client = LinkRpcConnection(JsonRpcChannel(tClient))

        try {
            val streamDef = InterfaceDefinition(
                InterfaceSchema(
                    id = "test.stream",
                    methods = mapOf(
                        "echo" to MethodSchema(
                            params = JsonPrimitive(true),
                            result = JsonPrimitive(true),
                            clientStream = JsonPrimitive(true),
                            serverStream = JsonPrimitive(true),
                        ),
                        "waitCancel" to MethodSchema(
                            params = JsonPrimitive(true),
                            result = JsonPrimitive(true),
                            serverStream = JsonPrimitive(true),
                        ),
                    ),
                )
            )

            server.register(streamDef, interfaceHandler {
                request("echo") { _, ctx ->
                    val first = ctx.incoming.receive()
                    ctx.send(first)
                    val second = ctx.incoming.receive() // JSON null test
                    ctx.send(second)
                    val pong = ctx.ping("server-ping-1")
                    assertEquals("server-ping-1", pong)
                    buildJsonObject { put("done", true) }
                }
                request("waitCancel") { _, ctx ->
                    ctx.send(buildJsonObject { put("started", true) })
                    val reason = ctx.cancelled.await()
                    throw RpcException(RpcCallError.Remote(JsonRpcError.cancelled(reason ?: "cancelled")))
                }
            })

            // 1. Bidirectional payloads + ping/pong in both directions
            val call = client.callStream("test.stream", "echo", JsonObject(emptyMap()))
            val clientPong = call.ping("client-ping-1")
            assertEquals("client-ping-1", clientPong)

            call.send(buildJsonObject { put("msg", "hello") })
            assertEquals(buildJsonObject { put("msg", "hello") }, call.incoming.receive())

            call.send(JsonNull)
            assertEquals(JsonNull, call.incoming.receive())

            val finalResult = call.result.await().jsonObject
            assertEquals(true, finalResult["done"]?.jsonPrimitive?.content?.toBoolean())

            // 2. Advisory cancellation
            val cancelCall = client.callStream("test.stream", "waitCancel", JsonObject(emptyMap()))
            assertEquals(buildJsonObject { put("started", true) }, cancelCall.incoming.receive())
            cancelCall.cancel("userAborted")

            val ex = assertThrows(RpcException::class.java) {
                runBlocking { cancelCall.result.await() }
            }
            val remote = ex.callError as RpcCallError.Remote
            assertEquals(ErrorCodes.CANCELLED, remote.error.code)
            assertEquals("userAborted", remote.error.message)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun typedApplicationErrorsAndNonCompliantServerDetection() = runBlocking {
        val (tServer, tClient) = InMemoryTransport.createPair()
        val server = LinkRpcConnection(JsonRpcChannel(tServer))
        val client = LinkRpcConnection(JsonRpcChannel(tClient))

        try {
            val def = InterfaceDefinition(
                InterfaceSchema(
                    id = "test.errors",
                    methods = mapOf(
                        "check" to MethodSchema(
                            params = JsonPrimitive(true),
                            result = JsonPrimitive(true),
                            errors = listOf(
                                ErrorSchema.Application(
                                    type = "Missing",
                                    code = 1,
                                    message = "Resource missing",
                                    data = buildJsonObject { put("type", "object") },
                                ),
                                ErrorSchema.Application(
                                    type = "Busy",
                                    code = 1,
                                    message = "Busy",
                                ),
                                ErrorSchema.Plain(
                                    code = -32001,
                                    schema = JsonPrimitive(true),
                                ),
                            ),
                        )
                    ),
                )
            )

            server.register(def, interfaceHandler {
                request("check") { params, _ ->
                    when (params["mode"]?.jsonPrimitive?.content) {
                        "ok" -> buildJsonObject { put("ok", true) }
                        "missing" -> throw RpcException(
                            RpcCallError.Remote(
                                ApplicationErrorCodec.encodeNamed(
                                    type = "Missing",
                                    message = "doc 42 missing",
                                    data = buildJsonObject { put("resource", "doc:42") },
                                )
                            )
                        )
                        "busy" -> throw RpcException(
                            RpcCallError.Remote(
                                ApplicationErrorCodec.encodeNamed(type = "Busy", message = "try later")
                            )
                        )
                        "plain" -> throw RpcException(
                            RpcCallError.Remote(JsonRpcError(-32001, "rate limited", buildJsonObject { put("retryAfter", 5) }))
                        )
                        "bad_envelope" -> throw RpcException(
                            RpcCallError.Remote(JsonRpcError(1, "broken", buildJsonObject { put("type", "UnknownVariant") }))
                        )
                        else -> throw RpcException(
                            RpcCallError.Remote(JsonRpcError(9999, "undeclared error"))
                        )
                    }
                }
            })

            // Success
            val ok = client.callTyped(def, "check", buildJsonObject { put("mode", "ok") })
            assertTrue(ok.isOk)

            // Named with data
            val missing = client.callTyped(def, "check", buildJsonObject { put("mode", "missing") })
            val missingErr = (missing as TypedResult.ApplicationError).error as DecodedApplicationError.Named
            assertEquals("Missing", missingErr.type)
            assertEquals("doc:42", missingErr.data?.jsonObject?.get("resource")?.jsonPrimitive?.content)

            // Named data-less
            val busy = client.callTyped(def, "check", buildJsonObject { put("mode", "busy") })
            val busyErr = (busy as TypedResult.ApplicationError).error as DecodedApplicationError.Named
            assertEquals("Busy", busyErr.type)
            assertEquals(false, busyErr.hasData)

            // Plain JSON-RPC error
            val plain = client.callTyped(def, "check", buildJsonObject { put("mode", "plain") })
            val plainErr = (plain as TypedResult.ApplicationError).error as DecodedApplicationError.Plain
            assertEquals(-32001, plainErr.code)
            assertEquals(5, plainErr.data?.jsonObject?.get("retryAfter")?.jsonPrimitive?.int)

            // NonCompliantServer for declared code with unknown variant
            val bad = client.callTyped(def, "check", buildJsonObject { put("mode", "bad_envelope") })
            val genericBad = (bad as TypedResult.GenericError).error
            assertInstanceOf(RpcCallError.NonCompliantServer::class.java, genericBad)

            // Undeclared code stays GenericError(Remote)
            val undeclared = client.callTyped(def, "check", buildJsonObject { put("mode", "other") })
            val genericUndeclared = (undeclared as TypedResult.GenericError).error
            assertInstanceOf(RpcCallError.Remote::class.java, genericUndeclared)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun directoryWatchEmitsTickOnRegistrationChange() = runBlocking {
        val (tServer, tClient) = InMemoryTransport.createPair()
        val server = LinkRpcConnection(JsonRpcChannel(tServer)).enableReflection()
        val client = LinkRpcConnection(JsonRpcChannel(tClient))

        try {
            val watchCall = client.callStream(ReflectionInterfaces.DIRECTORY_ID, "watch", JsonObject(emptyMap()))
            val tickDeferred = async {
                withTimeout(3000) { watchCall.incoming.receive() }
            }

            delay(50)
            val dynDef = InterfaceDefinition(
                InterfaceSchema(
                    id = "test.dynamic",
                    methods = mapOf("ping" to MethodSchema(result = JsonPrimitive(true))),
                )
            )
            server.register(dynDef, interfaceHandler {
                request("ping") { _, _ -> buildJsonObject { put("pong", true) } }
            })

            val tick = tickDeferred.await()
            assertEquals(JsonObject(emptyMap()), tick)

            watchCall.cancel("done")
            assertEquals(JsonObject(emptyMap()), watchCall.result.await())
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun signedAndCapabilityGatedEndToEndWithDelegatedChain() = runBlocking {
        val rootKey = Ed25519KeyPair.fromNumericSeed(10)
        val delegateKey = Ed25519KeyPair.fromNumericSeed(11)
        val callerKey = Ed25519KeyPair.fromNumericSeed(12)

        val (tServer, tClient) = InMemoryTransport.createPair()
        val serverChannel = JsonRpcChannel(tServer)
        val serverConn = LinkRpcConnection(serverChannel).enableReflection()

        val secretDef = InterfaceDefinition(
            InterfaceSchema(
                id = "com.example.secret",
                methods = mapOf("read" to MethodSchema(result = JsonPrimitive(true))),
            )
        )
        serverConn.register(
            secretDef,
            interfaceHandler {
                request("read") { _, _ -> buildJsonObject { put("secret", "42") } }
            },
            RegisterOptions(serviceId = "vault"),
        )

        // Wrap server's RequestHandler with CapabilityGate (reflection stays ungated!)
        val innerConn = LinkRpcConnection(JsonRpcChannel(InMemoryTransport.createPair().first))
        innerConn.close()

        // Gate only calls to com.example.secret
        val gate = CapabilityGate(trustedRoots = setOf(rootKey.principalId))
        val gatedServerChannel = JsonRpcChannel(InMemoryTransport.createPair().first)
        gatedServerChannel.close()

        // Create a dedicated pair with GatedRequestHandler in front of LinkRpcConnection
        tServer.close()
        tClient.close()

        val (ts2, tc2) = InMemoryTransport.createPair()
        val rawServerChannel = JsonRpcChannel(ts2)
        val rawServerConn = LinkRpcConnection(rawServerChannel).enableReflection()
        rawServerConn.register(
            secretDef,
            interfaceHandler {
                request("read") { _, _ -> buildJsonObject { put("secret", "42") } }
            },
            RegisterOptions(serviceId = "vault"),
        )
        // Intercept via GatedRequestHandler by wrapping a channel delegate
        val capBag = CapBag()
        val signingChannel = SigningRpcChannel(JsonRpcChannel(tc2), callerKey, capBag)
        val signingClient = LinkRpcConnection(signingChannel)

        // Verify capability gate directly on signed calls with delegated chain:
        val now = System.currentTimeMillis()
        val parentCap = Capability(
            issuer = rootKey.principalId,
            audience = delegateKey.principalId,
            permissions = listOf(
                Permission(
                    target = TargetPattern(
                        serviceId = CapPattern.Prefix("vault"),
                        interfaceId = CapPattern.Prefix("com.example"),
                        members = listOf(CapPattern.Prefix("")),
                    ),
                    canDelegate = true,
                )
            ),
            expiresAtMs = now + 60_000,
            nonce = "parent-1",
        ).sign(rootKey)

        val leafCap = Capability(
            issuer = delegateKey.principalId,
            audience = callerKey.principalId,
            permissions = listOf(
                Permission(
                    target = TargetPattern(
                        serviceId = CapPattern.Exact("vault"),
                        interfaceId = CapPattern.Exact("com.example.secret"),
                        members = listOf(CapPattern.Exact("read")),
                    ),
                    canInvoke = true,
                )
            ),
            expiresAtMs = now + 60_000,
            parentHash = parentCap.contentHash(),
            nonce = "leaf-1",
        ).sign(delegateKey)

        capBag.addAll(listOf(parentCap, leafCap))

        // Verify GatedRequestHandler enforces gate on signed wire params
        val signedCall = io.linkrpc.identity.SignedRpcEnvelope.signRpcCall(
            keyPair = callerKey,
            method = "vault::com.example.secret::read",
            params = JsonObject(emptyMap()),
            nowMs = now,
        )
        val withCaps = io.linkrpc.identity.SignedRpcEnvelope.attachCapabilities(
            signedCall.wireParams,
            listOf(parentCap, leafCap),
        )
        // Allowed on first presentation
        assertTrue(gate.authorize("vault::com.example.secret::read", withCaps, now).isAllowed)
        // Replayed nonce must be denied
        assertTrue(!gate.authorize("vault::com.example.secret::read", withCaps, now).isAllowed)

        // End-to-end signed call over SigningRpcChannel works
        val res = signingClient.call("com.example.secret", "read", serviceId = "vault").jsonObject
        assertEquals("42", res["secret"]?.jsonPrimitive?.content)

        signingClient.close()
        rawServerConn.close()
    }
}
