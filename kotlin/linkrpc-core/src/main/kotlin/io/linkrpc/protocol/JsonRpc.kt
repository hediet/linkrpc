@file:JvmName("JsonRpc")

package io.linkrpc.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * Standard JSON-RPC 2.0 and LinkRPC error codes (spec ch. 01 §4).
 */
object ErrorCodes {
    const val PARSE_ERROR: Int = -32700
    const val INVALID_REQUEST: Int = -32600
    const val METHOD_NOT_FOUND: Int = -32601
    const val INVALID_PARAMS: Int = -32602
    const val INTERNAL_ERROR: Int = -32603

    const val PERMISSION_REQUIRED: Int = -32401
    const val PEER_DISCONNECTED: Int = -32402
    const val REQUEST_TIMEOUT: Int = -32403
    const val CANCELLED: Int = -32800

    /** Default LinkRPC application error code (spec ch. 01 §4, ch. 04 §2.3). */
    const val APPLICATION_ERROR: Int = 1

    const val RESERVED_MIN: Int = -32768
    const val RESERVED_MAX: Int = -32000

    @JvmStatic
    fun isReserved(code: Int): Boolean = code in RESERVED_MIN..RESERVED_MAX || code == CANCELLED
}

/**
 * A JSON-RPC 2.0 request/response correlation identifier.
 */
sealed class JsonRpcId {
    data class Num(val value: Long) : JsonRpcId() {
        override fun toJsonElement(): JsonElement = JsonPrimitive(value)
        override fun toString(): String = value.toString()
    }

    data class Str(val value: String) : JsonRpcId() {
        override fun toJsonElement(): JsonElement = JsonPrimitive(value)
        override fun toString(): String = value
    }

    data object Null : JsonRpcId() {
        override fun toJsonElement(): JsonElement = JsonNull
        override fun toString(): String = "null"
    }

    abstract fun toJsonElement(): JsonElement

    companion object {
        @JvmStatic
        fun fromJsonElement(element: JsonElement): JsonRpcId {
            if (element is JsonNull) return Null
            val prim = element as? JsonPrimitive
                ?: throw IllegalArgumentException("Invalid JSON-RPC id: $element")
            if (prim.isString) return Str(prim.content)
            val longVal = prim.longOrNull
                ?: throw IllegalArgumentException("Invalid numeric JSON-RPC id: $element")
            return Num(longVal)
        }
    }
}

/**
 * A JSON-RPC 2.0 error object.
 *
 * [hasData] distinguishes an absent `data` member (`hasData = false`) from an explicit
 * `"data": null` (`hasData = true, data = JsonNull`), as required by spec ch. 04 §2.1–2.3.
 */
data class JsonRpcError @JvmOverloads constructor(
    val code: Int,
    val message: String,
    val data: JsonElement? = null,
    val hasData: Boolean = data != null,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("code", code)
        put("message", message)
        if (hasData) {
            put("data", data ?: JsonNull)
        }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): JsonRpcError {
            val code = obj["code"]?.jsonPrimitive?.intOrNull
                ?: throw IllegalArgumentException("JSON-RPC error missing integer 'code'")
            val message = obj["message"]?.jsonPrimitive?.takeIf { it.isString }?.content
                ?: throw IllegalArgumentException("JSON-RPC error missing string 'message'")
            val hasData = "data" in obj
            return JsonRpcError(
                code = code,
                message = message,
                data = obj["data"],
                hasData = hasData,
            )
        }

        @JvmStatic
        @JvmOverloads
        fun parseError(message: String = "Parse error", data: JsonElement? = null) =
            JsonRpcError(ErrorCodes.PARSE_ERROR, message, data)

        @JvmStatic
        @JvmOverloads
        fun invalidRequest(message: String = "Invalid request", data: JsonElement? = null) =
            JsonRpcError(ErrorCodes.INVALID_REQUEST, message, data)

        @JvmStatic
        @JvmOverloads
        fun methodNotFound(message: String = "Method not found", data: JsonElement? = null) =
            JsonRpcError(ErrorCodes.METHOD_NOT_FOUND, message, data)

        @JvmStatic
        @JvmOverloads
        fun invalidParams(message: String = "Invalid params", data: JsonElement? = null) =
            JsonRpcError(ErrorCodes.INVALID_PARAMS, message, data)

        @JvmStatic
        @JvmOverloads
        fun internalError(message: String = "Internal error", data: JsonElement? = null) =
            JsonRpcError(ErrorCodes.INTERNAL_ERROR, message, data)

        @JvmStatic
        @JvmOverloads
        fun permissionRequired(message: String = "Permission required", data: JsonElement? = null) =
            JsonRpcError(ErrorCodes.PERMISSION_REQUIRED, message, data)

        @JvmStatic
        @JvmOverloads
        fun peerDisconnected(message: String = "Peer disconnected", data: JsonElement? = null) =
            JsonRpcError(ErrorCodes.PEER_DISCONNECTED, message, data)

        @JvmStatic
        @JvmOverloads
        fun requestTimeout(message: String = "Request timeout", data: JsonElement? = null) =
            JsonRpcError(ErrorCodes.REQUEST_TIMEOUT, message, data)

        @JvmStatic
        @JvmOverloads
        fun cancelled(message: String = "Cancelled", data: JsonElement? = null) =
            JsonRpcError(ErrorCodes.CANCELLED, message, data)
    }
}

/**
 * The four JSON-RPC 2.0 message kinds carried over a LinkRPC [io.linkrpc.transport.MessageTransport].
 */
sealed class JsonRpcMessage {
    data class Request(
        val id: JsonRpcId,
        val method: String,
        val params: JsonElement? = null,
    ) : JsonRpcMessage() {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("jsonrpc", JSONRPC_VERSION)
            put("id", id.toJsonElement())
            put("method", method)
            if (params != null) {
                put("params", params)
            }
        }
    }

    data class Notification(
        val method: String,
        val params: JsonElement? = null,
    ) : JsonRpcMessage() {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("jsonrpc", JSONRPC_VERSION)
            put("method", method)
            if (params != null) {
                put("params", params)
            }
        }
    }

    data class SuccessResponse(
        val id: JsonRpcId,
        val result: JsonElement = JsonNull,
    ) : JsonRpcMessage() {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("jsonrpc", JSONRPC_VERSION)
            put("id", id.toJsonElement())
            put("result", result)
        }
    }

    data class ErrorResponse(
        val id: JsonRpcId,
        val error: JsonRpcError,
    ) : JsonRpcMessage() {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("jsonrpc", JSONRPC_VERSION)
            put("id", id.toJsonElement())
            put("error", error.toJsonObject())
        }
    }

    abstract fun toJsonObject(): JsonObject

    fun toJsonString(): String = LinkRpcJson.encodeToString(JsonObject.serializer(), toJsonObject())

    companion object {
        const val JSONRPC_VERSION: String = "2.0"

        @JvmStatic
        fun fromJsonElement(element: JsonElement): JsonRpcMessage {
            val obj = element as? JsonObject
                ?: throw IllegalArgumentException("JSON-RPC message must be a JSON object")
            val version = obj["jsonrpc"]?.jsonPrimitive?.takeIf { it.isString }?.content
            if (version != JSONRPC_VERSION) {
                throw IllegalArgumentException("Expected jsonrpc=\"2.0\", got $version")
            }

            val hasMethod = "method" in obj
            val hasId = "id" in obj
            val hasResult = "result" in obj
            val hasError = "error" in obj

            return when {
                hasMethod && hasId -> {
                    val method = obj["method"]?.jsonPrimitive?.takeIf { it.isString }?.content
                        ?: throw IllegalArgumentException("Request 'method' must be a string")
                    Request(
                        id = JsonRpcId.fromJsonElement(obj.getValue("id")),
                        method = method,
                        params = obj["params"],
                    )
                }
                hasMethod -> {
                    val method = obj["method"]?.jsonPrimitive?.takeIf { it.isString }?.content
                        ?: throw IllegalArgumentException("Notification 'method' must be a string")
                    Notification(
                        method = method,
                        params = obj["params"],
                    )
                }
                hasId && hasError -> {
                    val errObj = obj["error"] as? JsonObject
                        ?: throw IllegalArgumentException("Error response 'error' must be an object")
                    ErrorResponse(
                        id = JsonRpcId.fromJsonElement(obj.getValue("id")),
                        error = JsonRpcError.fromJsonObject(errObj),
                    )
                }
                hasId && hasResult -> {
                    SuccessResponse(
                        id = JsonRpcId.fromJsonElement(obj.getValue("id")),
                        result = obj.getValue("result"),
                    )
                }
                else -> throw IllegalArgumentException("Unrecognized JSON-RPC 2.0 message shape: $obj")
            }
        }

        @JvmStatic
        fun parse(jsonText: String): JsonRpcMessage {
            val element = LinkRpcJson.parseToJsonElement(jsonText)
            return fromJsonElement(element)
        }
    }
}

/**
 * Shared `kotlinx.serialization.json.Json` instance configured for LinkRPC wire encoding.
 */
val LinkRpcJson: Json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = false
    explicitNulls = false
}

/**
 * Reserved `$hubrpc`-prefixed parameter keys (spec ch. 01 §3).
 */
object ReservedKeys {
    const val PREFIX: String = "\$hubrpc"
    const val META: String = "\$hubrpc"
    const val SIGNATURE: String = "\$hubrpcSignature"
    const val UNSIGNED: String = "\$hubrpcUnsigned"

    @JvmStatic
    fun isReserved(key: String): Boolean = key.startsWith(PREFIX)

    /**
     * Returns a copy of [params] with all `$hubrpc`-prefixed keys removed (user params).
     */
    @JvmStatic
    fun stripAllReserved(params: JsonObject): JsonObject =
        JsonObject(params.filterKeys { !isReserved(it) })

    /**
     * Strip rule for hashing/signing (spec ch. 01 §3, ch. 06 §2.1):
     * removes `$hubrpcSignature` and `$hubrpcUnsigned`, retaining `$hubrpc`.
     */
    @JvmStatic
    fun stripSignatureAndUnsigned(obj: JsonObject): JsonObject =
        JsonObject(obj.filterKeys { it != SIGNATURE && it != UNSIGNED })
}
