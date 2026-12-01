package io.linkrpc.identity

import io.linkrpc.connection.ClientStreamCall
import io.linkrpc.connection.RequestHandler
import io.linkrpc.connection.RpcCallError
import io.linkrpc.connection.RpcChannel
import io.linkrpc.connection.RpcException
import io.linkrpc.connection.ServerCallContext
import io.linkrpc.protocol.JsonRpcError
import io.linkrpc.protocol.ReservedKeys
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * [RpcChannel] decorator that signs every outbound call with [keyPair] and attaches
 * capabilities from [capBag] under `$hubrpcUnsigned.capabilities`.
 *
 * Use this when the client holds a local [KeyPair]. For gateway-signed sessions (such as
 * an OAuth-authenticated WebSocket where the remote gateway signs calls on the client's behalf),
 * pass the underlying unsigned [RpcChannel] directly to [io.linkrpc.connection.LinkRpcConnection].
 */
class SigningRpcChannel @JvmOverloads constructor(
    private val delegate: RpcChannel,
    val keyPair: KeyPair,
    val capBag: CapBag = CapBag(),
    private val nowMsProvider: () -> Long = { System.currentTimeMillis() },
) : RpcChannel {

    override val closed: CompletableDeferred<Throwable?> get() = delegate.closed

    override suspend fun request(
        method: String,
        params: JsonObject,
        timeoutMs: Long?,
    ): JsonElement {
        val signedParams = prepareSignedParams(method, params)
        return delegate.request(method, signedParams, timeoutMs)
    }

    override fun requestStream(method: String, params: JsonObject): ClientStreamCall {
        val signedParams = prepareSignedParams(method, params)
        return delegate.requestStream(method, signedParams)
    }

    override suspend fun notify(method: String, params: JsonObject) {
        val signedParams = prepareSignedParams(method, params)
        delegate.notify(method, signedParams)
    }

    override fun setHandler(handler: RequestHandler) = delegate.setHandler(handler)

    override fun close() = delegate.close()

    private fun prepareSignedParams(method: String, params: JsonObject): JsonObject {
        val existingInterfaceHash = (params[ReservedKeys.META] as? JsonObject)
            ?.get("interfaceHash")?.jsonPrimitive?.takeIf { it.isString }?.content
        val userParams = ReservedKeys.stripAllReserved(params)
        val signed = SignedRpcEnvelope.signRpcCall(
            keyPair = keyPair,
            method = method,
            params = userParams,
            nowMs = nowMsProvider(),
            interfaceHash = existingInterfaceHash,
        )
        val caps = capBag.all()
        return if (caps.isEmpty()) {
            signed.wireParams
        } else {
            SignedRpcEnvelope.attachCapabilities(signed.wireParams, caps)
        }
    }
}

/**
 * [RequestHandler] decorator that enforces [CapabilityGate] authorization on gated methods
 * while letting ungated methods (e.g. reflection) pass through (spec ch. 00 §3, ch. 07 §4).
 */
class GatedRequestHandler @JvmOverloads constructor(
    private val delegate: RequestHandler,
    private val gate: CapabilityGate,
    private val isGated: (wireMethod: String) -> Boolean = { true },
    private val nowMsProvider: () -> Long = { System.currentTimeMillis() },
) : RequestHandler {

    override suspend fun handleRequest(
        method: String,
        params: JsonObject,
        context: ServerCallContext,
    ): JsonElement {
        if (isGated(method)) {
            val decision = gate.authorize(method, params, nowMsProvider())
            if (decision is GateDecision.Denied) {
                throw RpcException(
                    RpcCallError.Remote(JsonRpcError.permissionRequired(decision.reason))
                )
            }
        }
        return delegate.handleRequest(method, params, context)
    }

    override suspend fun handleNotification(method: String, params: JsonObject) {
        if (isGated(method)) {
            val decision = gate.authorize(method, params, nowMsProvider())
            if (decision is GateDecision.Denied) return
        }
        delegate.handleNotification(method, params)
    }
}
