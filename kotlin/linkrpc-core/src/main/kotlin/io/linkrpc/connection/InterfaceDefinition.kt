package io.linkrpc.connection

import io.linkrpc.protocol.JsonRpcError
import io.linkrpc.protocol.ReservedKeys
import io.linkrpc.schema.ErrorSchema
import io.linkrpc.schema.InterfaceHash
import io.linkrpc.schema.InterfaceSchema
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * Runtime definition of a LinkRPC interface (its [InterfaceSchema] + computed [hash]).
 */
class InterfaceDefinition(schema: InterfaceSchema) {
    val schema: InterfaceSchema = if (schema.hash.isNullOrEmpty()) schema.withComputedHash() else schema
    val id: String get() = schema.id
    val hash: String get() = schema.hash ?: InterfaceHash.compute(schema)

    fun hasMember(member: String): Boolean = member in schema.methods
}

/**
 * Server-side handler for a registered LinkRPC interface.
 */
interface InterfaceHandler {
    suspend fun handleRequest(
        member: String,
        params: JsonObject,
        context: ServerCallContext,
    ): JsonElement

    suspend fun handleNotification(
        member: String,
        params: JsonObject,
    ) {}
}

/**
 * Builder DSL for constructing an [InterfaceHandler] from per-member lambdas.
 */
class InterfaceHandlerBuilder {
    private val requestHandlers = LinkedHashMap<String, suspend (JsonObject, ServerCallContext) -> JsonElement>()
    private val notificationHandlers = LinkedHashMap<String, suspend (JsonObject) -> Unit>()

    fun request(member: String, handler: suspend (params: JsonObject, ctx: ServerCallContext) -> JsonElement) {
        requestHandlers[member] = handler
    }

    fun notification(member: String, handler: suspend (params: JsonObject) -> Unit) {
        notificationHandlers[member] = handler
    }

    fun build(): InterfaceHandler = object : InterfaceHandler {
        override suspend fun handleRequest(
            member: String,
            params: JsonObject,
            context: ServerCallContext,
        ): JsonElement {
            val h = requestHandlers[member]
                ?: throw RpcException(RpcCallError.Remote(JsonRpcError.methodNotFound("Method not found: $member")))
            return h(ReservedKeys.stripAllReserved(params), context)
        }

        override suspend fun handleNotification(member: String, params: JsonObject) {
            val h = notificationHandlers[member] ?: return
            h(ReservedKeys.stripAllReserved(params))
        }
    }
}

fun interfaceHandler(block: InterfaceHandlerBuilder.() -> Unit): InterfaceHandler =
    InterfaceHandlerBuilder().apply(block).build()

/**
 * A decoded LinkRPC declared application error (spec ch. 04 §2.2–2.3).
 */
sealed class DecodedApplicationError {
    /** Named application error with `{ type, data? }` envelope. */
    data class Named(
        val code: Int,
        val type: String,
        val message: String,
        val data: JsonElement? = null,
        val hasData: Boolean = false,
    ) : DecodedApplicationError()

    /** Legacy untyped application error matched by `(code, message)`. */
    data class Legacy(
        val code: Int,
        val message: String,
        val data: JsonElement? = null,
        val hasData: Boolean = false,
    ) : DecodedApplicationError()

    /** Plain JSON-RPC error matched by `code` without a LinkRPC envelope. */
    data class Plain(
        val code: Int,
        val message: String,
        val data: JsonElement? = null,
        val hasData: Boolean = false,
    ) : DecodedApplicationError()
}

/**
 * Encodes and decodes declared application errors according to spec ch. 04 §2.1–2.3.
 */
object ApplicationErrorCodec {

    /**
     * Encodes a named application error into its wire [JsonRpcError].
     */
    @JvmStatic
    @JvmOverloads
    fun encodeNamed(
        type: String,
        message: String,
        code: Int = io.linkrpc.protocol.ErrorCodes.APPLICATION_ERROR,
        data: JsonElement? = null,
        hasData: Boolean = data != null,
    ): JsonRpcError {
        val envelope = LinkedHashMap<String, JsonElement>()
        envelope["type"] = kotlinx.serialization.json.JsonPrimitive(type)
        if (hasData) {
            envelope["data"] = data ?: kotlinx.serialization.json.JsonNull
        }
        return JsonRpcError(code = code, message = message, data = JsonObject(envelope), hasData = true)
    }

    /**
     * Classifies a remote [JsonRpcError] against a method's declared [ErrorSchema]s using
     * code-first dispatch (spec ch. 04 §2.1):
     * - Undeclared code -> [TypedResult.GenericError] with [RpcCallError.Remote]
     * - Declared code matching a branch -> [TypedResult.ApplicationError]
     * - Declared code failing all branches -> [TypedResult.GenericError] with [RpcCallError.NonCompliantServer]
     */
    @JvmStatic
    fun classify(
        error: JsonRpcError,
        declaredErrors: List<ErrorSchema>,
    ): TypedResult<Nothing, DecodedApplicationError> {
        val matching = declaredErrors.filter { it.code == error.code }
        if (matching.isEmpty()) {
            return TypedResult.GenericError(RpcCallError.Remote(error))
        }

        // Plain error declaration (unique for its code per §2.2)
        val plain = matching.filterIsInstance<ErrorSchema.Plain>().firstOrNull()
        if (plain != null) {
            return TypedResult.ApplicationError(
                DecodedApplicationError.Plain(
                    code = error.code,
                    message = error.message,
                    data = error.data,
                    hasData = error.hasData,
                ),
                raw = error,
            )
        }

        val appDecls = matching.filterIsInstance<ErrorSchema.Application>()
        val namedDecls = appDecls.filter { !it.type.isNullOrEmpty() }
        val legacyDecls = appDecls.filter { it.type.isNullOrEmpty() }
        val issues = ArrayList<ValidationIssue>()

        // Spec §2.3: try named branches before legacy branches.
        if (namedDecls.isNotEmpty()) {
            val envObj = error.data as? JsonObject
            if (!error.hasData || envObj == null) {
                issues.add(ValidationIssue("/data", "Expected named error envelope object with 'type'"))
            } else {
                val allowedKeys = setOf("type", "data")
                val extraKeys = envObj.keys - allowedKeys
                val tag = (envObj["type"] as? kotlinx.serialization.json.JsonPrimitive)
                    ?.takeIf { it.isString }?.content
                if (extraKeys.isNotEmpty()) {
                    issues.add(ValidationIssue("/data", "Unexpected envelope keys: $extraKeys"))
                } else if (tag.isNullOrEmpty()) {
                    issues.add(ValidationIssue("/data/type", "Missing or non-string 'type' discriminator"))
                } else {
                    val branch = namedDecls.firstOrNull { it.type == tag }
                    if (branch == null) {
                        issues.add(ValidationIssue("/data/type", "Unknown error variant '$tag' for code ${error.code}"))
                    } else {
                        val hasInnerData = "data" in envObj
                        val expectsData = branch.data != null
                        if (expectsData && !hasInnerData) {
                            issues.add(ValidationIssue("/data/data", "Missing required inner 'data' for variant '$tag'"))
                        } else if (!expectsData && hasInnerData) {
                            issues.add(ValidationIssue("/data/data", "Unexpected inner 'data' for data-less variant '$tag'"))
                        } else {
                            return TypedResult.ApplicationError(
                                DecodedApplicationError.Named(
                                    code = error.code,
                                    type = tag,
                                    message = error.message,
                                    data = envObj["data"],
                                    hasData = hasInnerData,
                                ),
                                raw = error,
                            )
                        }
                    }
                }
            }
        }

        // Legacy branches match exact message
        for (legacy in legacyDecls) {
            if (legacy.message == error.message) {
                val expectsData = legacy.data != null
                if (expectsData == error.hasData) {
                    return TypedResult.ApplicationError(
                        DecodedApplicationError.Legacy(
                            code = error.code,
                            message = error.message,
                            data = error.data,
                            hasData = error.hasData,
                        ),
                        raw = error,
                    )
                }
            }
        }

        if (issues.isEmpty()) {
            issues.add(ValidationIssue("", "Error response did not match any declared variant for code ${error.code}"))
        }
        return TypedResult.GenericError(RpcCallError.NonCompliantServer(error, issues))
    }
}
