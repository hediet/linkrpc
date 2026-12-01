package io.linkrpc.transport

import io.linkrpc.protocol.JsonRpcError
import io.linkrpc.protocol.JsonRpcId
import io.linkrpc.protocol.JsonRpcMessage
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

class InitializeHandshakeException(message: String, cause: Throwable? = null) :
    IllegalStateException(message, cause)

/**
 * Transport-level `hubrpc::initialize` handshake (spec ch. 02 §2.1).
 *
 * - Dialing node sends `hubrpc::initialize` with `{ protocolVersion: 1, token? }` as the very first message.
 * - Accepting node accepts both `hubrpc::initialize` and `linkrpc::initialize` (transition compatibility),
 *   validates the token, and replies `{ protocolVersion: 1 }` or `invalidRequest("unauthenticated")`.
 */
object InitializeHandshake {
    const val PROTOCOL_VERSION: Int = 1
    const val METHOD_CANONICAL: String = "hubrpc::initialize"
    const val METHOD_ALIAS: String = "linkrpc::initialize"

    /**
     * Performs the client-side initialize handshake on [transport].
     */
    @JvmStatic
    suspend fun clientHandshake(
        transport: MessageTransport,
        token: String? = null,
    ) {
        val id = JsonRpcId.Num(0)
        val params = buildJsonObject {
            put("protocolVersion", PROTOCOL_VERSION)
            if (!token.isNullOrEmpty()) {
                put("token", token)
            }
        }
        transport.send(JsonRpcMessage.Request(id = id, method = METHOD_CANONICAL, params = params))

        val reply = transport.incoming.receiveCatching().getOrNull()
            ?: throw InitializeHandshakeException("Transport closed before initialize response")

        when (reply) {
            is JsonRpcMessage.SuccessResponse -> {
                if (reply.id != id) {
                    throw InitializeHandshakeException("Initialize response id mismatch: expected $id, got ${reply.id}")
                }
                val version = (reply.result as? JsonObject)
                    ?.get("protocolVersion")?.jsonPrimitive?.intOrNull
                if (version != PROTOCOL_VERSION) {
                    throw InitializeHandshakeException(
                        "Unsupported initialize protocolVersion: $version (expected $PROTOCOL_VERSION)"
                    )
                }
            }
            is JsonRpcMessage.ErrorResponse -> {
                throw InitializeHandshakeException(
                    "Initialize handshake rejected (${reply.error.code}): ${reply.error.message}"
                )
            }
            else -> throw InitializeHandshakeException("Unexpected message during initialize handshake: $reply")
        }
    }

    /**
     * Performs the server-side initialize handshake on [transport].
     *
     * @param validateToken predicate validating the presented token (empty string if omitted).
     * @return the validated token (empty string if omitted).
     */
    @JvmStatic
    suspend fun serverHandshake(
        transport: MessageTransport,
        validateToken: (String) -> Boolean = { true },
    ): String {
        val first = transport.incoming.receiveCatching().getOrNull()
            ?: throw InitializeHandshakeException("Transport closed before initialize request")

        val req = first as? JsonRpcMessage.Request
            ?: run {
                transport.close()
                throw InitializeHandshakeException("First message must be hubrpc::initialize request")
            }

        if (req.method != METHOD_CANONICAL && req.method != METHOD_ALIAS) {
            runCatching {
                transport.send(
                    JsonRpcMessage.ErrorResponse(
                        id = req.id,
                        error = JsonRpcError.invalidRequest("expected $METHOD_CANONICAL as first message"),
                    )
                )
            }
            transport.close()
            throw InitializeHandshakeException("Expected $METHOD_CANONICAL, got ${req.method}")
        }

        val paramsObj = req.params as? JsonObject ?: JsonObject(emptyMap())
        val token = paramsObj["token"]?.jsonPrimitive?.takeIf { it.isString }?.content ?: ""

        if (!validateToken(token)) {
            runCatching {
                transport.send(
                    JsonRpcMessage.ErrorResponse(
                        id = req.id,
                        error = JsonRpcError.invalidRequest("unauthenticated"),
                    )
                )
            }
            transport.close()
            throw InitializeHandshakeException("unauthenticated")
        }

        transport.send(
            JsonRpcMessage.SuccessResponse(
                id = req.id,
                result = buildJsonObject { put("protocolVersion", PROTOCOL_VERSION) },
            )
        )
        return token
    }
}
