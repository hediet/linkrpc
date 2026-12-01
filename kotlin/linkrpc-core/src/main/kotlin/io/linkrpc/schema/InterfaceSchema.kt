package io.linkrpc.schema

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * Behavioral annotations on an interface member (spec ch. 04 §2).
 * All flags default to false and are normative (included in the interface hash).
 */
data class MemberAnnotations @JvmOverloads constructor(
    val readOnly: Boolean? = null,
    val idempotent: Boolean? = null,
    val reversible: Boolean? = null,
    val expensive: Boolean? = null,
    val dangerous: Boolean? = null,
    val extensions: Map<String, JsonElement> = emptyMap(),
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        readOnly?.let { put("readOnly", it) }
        idempotent?.let { put("idempotent", it) }
        reversible?.let { put("reversible", it) }
        expensive?.let { put("expensive", it) }
        dangerous?.let { put("dangerous", it) }
        extensions.forEach { (k, v) -> put(k, v) }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): MemberAnnotations = MemberAnnotations(
            readOnly = obj["readOnly"]?.jsonPrimitive?.booleanOrNull,
            idempotent = obj["idempotent"]?.jsonPrimitive?.booleanOrNull,
            reversible = obj["reversible"]?.jsonPrimitive?.booleanOrNull,
            expensive = obj["expensive"]?.jsonPrimitive?.booleanOrNull,
            dangerous = obj["dangerous"]?.jsonPrimitive?.booleanOrNull,
            extensions = obj.filterKeys { it.startsWith("x-") },
        )
    }
}

/**
 * A declared error on a request member (spec ch. 04 §2.1–2.3).
 */
sealed class ErrorSchema {
    abstract val code: Int
    abstract val extensions: Map<String, JsonElement>
    abstract fun toJsonObject(): JsonObject

    /**
     * Plain JSON-RPC error without a LinkRPC `type` envelope (`{ code, schema }`, spec ch. 04 §2.2).
     */
    data class Plain @JvmOverloads constructor(
        override val code: Int,
        val schema: JsonElement,
        override val extensions: Map<String, JsonElement> = emptyMap(),
    ) : ErrorSchema() {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("code", code)
            put("schema", schema)
            extensions.forEach { (k, v) -> put(k, v) }
        }
    }

    /**
     * Named or legacy LinkRPC application error (`{ type?, code, message, data? }`, spec ch. 04 §2.3).
     */
    data class Application @JvmOverloads constructor(
        val type: String? = null,
        override val code: Int = io.linkrpc.protocol.ErrorCodes.APPLICATION_ERROR,
        val message: String,
        val data: JsonElement? = null,
        override val extensions: Map<String, JsonElement> = emptyMap(),
    ) : ErrorSchema() {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            type?.let { put("type", it) }
            put("code", code)
            put("message", message)
            data?.let { put("data", it) }
            extensions.forEach { (k, v) -> put(k, v) }
        }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): ErrorSchema {
            val code = obj["code"]?.jsonPrimitive?.intOrNull
                ?: throw IllegalArgumentException("ErrorSchema missing integer 'code'")
            val extensions = obj.filterKeys { it.startsWith("x-") }
            return if ("schema" in obj) {
                Plain(
                    code = code,
                    schema = obj.getValue("schema"),
                    extensions = extensions,
                )
            } else {
                val message = obj["message"]?.jsonPrimitive?.takeIf { it.isString }?.content
                    ?: throw IllegalArgumentException("Application ErrorSchema missing string 'message'")
                val type = obj["type"]?.jsonPrimitive?.takeIf { it.isString }?.content
                Application(
                    type = type,
                    code = code,
                    message = message,
                    data = obj["data"],
                    extensions = extensions,
                )
            }
        }
    }
}

/**
 * Schema of one interface member — request (with [result]) or notification ([result] == null).
 */
data class MethodSchema @JvmOverloads constructor(
    val params: JsonElement = JsonPrimitive(true),
    val result: JsonElement? = null,
    val clientStream: JsonElement? = null,
    val serverStream: JsonElement? = null,
    val errors: List<ErrorSchema>? = null,
    val summary: String? = null,
    val description: String? = null,
    val comment: String? = null,
    val deprecated: Boolean? = null,
    val annotations: MemberAnnotations? = null,
    val extensions: Map<String, JsonElement> = emptyMap(),
) {
    val isNotification: Boolean get() = result == null

    fun toJsonObject(): JsonObject = buildJsonObject {
        put("params", params)
        result?.let { put("result", it) }
        clientStream?.let { put("clientStream", it) }
        serverStream?.let { put("serverStream", it) }
        errors?.let { list ->
            put("errors", buildJsonArray { list.forEach { add(it.toJsonObject()) } })
        }
        summary?.let { put("summary", it) }
        description?.let { put("description", it) }
        comment?.let { put("comment", it) }
        deprecated?.let { put("deprecated", it) }
        annotations?.let { put("annotations", it.toJsonObject()) }
        extensions.forEach { (k, v) -> put(k, v) }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): MethodSchema = MethodSchema(
            params = obj["params"] ?: JsonPrimitive(true),
            result = obj["result"],
            clientStream = obj["clientStream"],
            serverStream = obj["serverStream"],
            errors = obj["errors"]?.jsonArray?.map { ErrorSchema.fromJsonObject(it.jsonObject) },
            summary = obj["summary"]?.jsonPrimitive?.takeIf { it.isString }?.content,
            description = obj["description"]?.jsonPrimitive?.takeIf { it.isString }?.content,
            comment = obj["comment"]?.jsonPrimitive?.takeIf { it.isString }?.content,
            deprecated = obj["deprecated"]?.jsonPrimitive?.booleanOrNull,
            annotations = obj["annotations"]?.let { MemberAnnotations.fromJsonObject(it.jsonObject) },
            extensions = obj.filterKeys { it.startsWith("x-") },
        )
    }
}

/**
 * Reusable JSON Schema components (`#/components/schemas/<name>`).
 */
data class SchemaComponents @JvmOverloads constructor(
    val schemas: Map<String, JsonElement> = emptyMap(),
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        if (schemas.isNotEmpty()) {
            put("schemas", JsonObject(schemas))
        }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): SchemaComponents {
            val schemasMap = obj["schemas"]?.jsonObject ?: emptyMap()
            return SchemaComponents(schemas = schemasMap)
        }
    }
}

/**
 * A LinkRPC interface schema document (spec ch. 04 §2).
 */
data class InterfaceSchema @JvmOverloads constructor(
    val id: String,
    val hash: String? = null,
    val description: String? = null,
    val comment: String? = null,
    val tags: List<String>? = null,
    val methods: Map<String, MethodSchema> = emptyMap(),
    val components: SchemaComponents? = null,
    val extensions: Map<String, JsonElement> = emptyMap(),
) {
    /**
     * Computes the content hash of this interface schema (16 lowercase hex chars).
     */
    fun computeHash(): String = InterfaceHash.compute(this)

    /**
     * Returns a copy of this schema with [hash] populated to [computeHash].
     */
    fun withComputedHash(): InterfaceSchema = copy(hash = computeHash())

    fun toJsonObject(): JsonObject = buildJsonObject {
        put("id", id)
        hash?.let { put("hash", it) }
        description?.let { put("description", it) }
        comment?.let { put("comment", it) }
        tags?.let { t ->
            if (t.isNotEmpty()) {
                put("tags", JsonArray(t.map { JsonPrimitive(it) }))
            }
        }
        put("methods", buildJsonObject {
            methods.forEach { (name, method) -> put(name, method.toJsonObject()) }
        })
        components?.let { comps ->
            if (comps.schemas.isNotEmpty()) {
                put("components", comps.toJsonObject())
            }
        }
        extensions.forEach { (k, v) -> put(k, v) }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): InterfaceSchema {
            val id = obj["id"]?.jsonPrimitive?.takeIf { it.isString }?.content
                ?: throw IllegalArgumentException("InterfaceSchema missing string 'id'")
            val hash = obj["hash"]?.jsonPrimitive?.takeIf { it.isString }?.content
            val description = obj["description"]?.jsonPrimitive?.takeIf { it.isString }?.content
            val comment = obj["comment"]?.jsonPrimitive?.takeIf { it.isString }?.content
            val tags = obj["tags"]?.jsonArray?.map { it.jsonPrimitive.content }
            val methodsObj = obj["methods"]?.jsonObject ?: emptyMap()
            val methods = LinkedHashMap<String, MethodSchema>()
            for ((k, v) in methodsObj) {
                methods[k] = MethodSchema.fromJsonObject(v.jsonObject)
            }
            val components = obj["components"]?.let { SchemaComponents.fromJsonObject(it.jsonObject) }
            val extensions = obj.filterKeys { it.startsWith("x-") }
            return InterfaceSchema(
                id = id,
                hash = hash,
                description = description,
                comment = comment,
                tags = tags,
                methods = methods,
                components = components,
                extensions = extensions,
            )
        }
    }
}
