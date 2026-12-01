package io.linkrpc.connection

import io.linkrpc.protocol.JsonRpcId
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * Constants and wire structures for LinkRPC streaming (`$stream::send`, spec ch. 03).
 */
object StreamProtocol {
    const val INTERFACE_ID: String = "\$stream"
    const val SEND_METHOD: String = "\$stream::send"
}

enum class StreamDirection(val wireValue: String) {
    TO_CALLER("toCaller"),
    TO_CALLEE("toCallee");

    companion object {
        @JvmStatic
        fun fromWire(value: String): StreamDirection? = when (value) {
            "toCaller" -> TO_CALLER
            "toCallee" -> TO_CALLEE
            else -> null
        }
    }
}

sealed class StreamControl {
    abstract val type: String
    abstract fun toJsonObject(): JsonObject

    data class Cancel(val reason: String? = null) : StreamControl() {
        override val type: String = "cancel"
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("type", "cancel")
            if (reason != null) put("reason", reason)
        }
    }

    data class Ping(val nonce: String) : StreamControl() {
        override val type: String = "ping"
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("type", "ping")
            put("nonce", nonce)
        }
    }

    data class Pong(val nonce: String) : StreamControl() {
        override val type: String = "pong"
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("type", "pong")
            put("nonce", nonce)
        }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): StreamControl? {
            val type = obj["type"]?.jsonPrimitive?.takeIf { it.isString }?.content ?: return null
            return when (type) {
                "cancel" -> Cancel(obj["reason"]?.jsonPrimitive?.takeIf { it.isString }?.content)
                "ping" -> Ping(obj["nonce"]?.jsonPrimitive?.takeIf { it.isString }?.content ?: "")
                "pong" -> Pong(obj["nonce"]?.jsonPrimitive?.takeIf { it.isString }?.content ?: "")
                else -> null
            }
        }
    }
}

data class StreamMessage(
    val requestId: JsonRpcId,
    val dir: StreamDirection,
    val control: StreamControl? = null,
    val payload: JsonElement? = null,
    val hasPayload: Boolean = payload != null,
) {
    fun toParamsObject(): JsonObject = buildJsonObject {
        put("requestId", requestId.toJsonElement())
        put("dir", dir.wireValue)
        if (control != null) {
            put("control", control.toJsonObject())
        }
        if (hasPayload) {
            put("payload", payload ?: kotlinx.serialization.json.JsonNull)
        }
    }

    companion object {
        @JvmStatic
        fun fromParamsObject(obj: JsonObject): StreamMessage? {
            val reqIdElem = obj["requestId"] ?: return null
            val reqId = runCatching { JsonRpcId.fromJsonElement(reqIdElem) }.getOrNull() ?: return null
            val dirStr = obj["dir"]?.jsonPrimitive?.takeIf { it.isString }?.content ?: return null
            val dir = StreamDirection.fromWire(dirStr) ?: return null
            val control = (obj["control"] as? JsonObject)?.let { StreamControl.fromJsonObject(it) }
            val hasPayload = "payload" in obj
            return StreamMessage(
                requestId = reqId,
                dir = dir,
                control = control,
                payload = obj["payload"],
                hasPayload = hasPayload,
            )
        }
    }
}

/**
 * Caller-side handle for an in-flight streaming request (spec ch. 03).
 */
interface ClientStreamCall {
    val requestId: JsonRpcId

    /** Application payloads emitted by the provider (`toCaller`). Closes when the request settles. */
    val incoming: ReceiveChannel<JsonElement>

    /** Final JSON-RPC result of the request (completes exceptionally with [RpcException] on error). */
    val result: Deferred<JsonElement>

    /** Sends a `toCallee` application stream payload to the provider. */
    suspend fun send(payload: JsonElement)

    /** Sends a `ping` control message and suspends until the matching `pong` arrives. */
    suspend fun ping(nonce: String = generateNonce()): String

    /** Sends an advisory `cancel` control message to the provider. */
    suspend fun cancel(reason: String? = null)

    companion object {
        internal fun generateNonce(): String = java.util.UUID.randomUUID().toString()
    }
}

/**
 * Provider-side context for handling an inbound request (streaming or non-streaming).
 */
interface ServerCallContext {
    val requestId: JsonRpcId
    val wireMethod: String
    val rawParams: JsonObject

    /** Application payloads sent by the caller (`toCallee`). */
    val incoming: ReceiveChannel<JsonElement>

    /** Completes with the cancel reason (or empty string) if the caller sends `control.cancel` or disconnects. */
    val cancelled: CompletableDeferred<String?>

    val isCancelled: Boolean get() = cancelled.isCompleted

    /** Emits a `toCaller` application stream payload to the caller. */
    suspend fun send(payload: JsonElement)

    /** Sends a `ping` to the caller and awaits the matching `pong`. */
    suspend fun ping(nonce: String = ClientStreamCall.generateNonce()): String
}
