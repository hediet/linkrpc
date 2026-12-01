package io.linkrpc.schema

import io.linkrpc.protocol.Jcs
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.security.MessageDigest

/**
 * Computes the LinkRPC interface content hash (spec ch. 04 §4):
 *
 * 1. Normalize all JSON-Schema positions (dropping `x-*` extensions).
 * 2. Recursively strip `comment`, `x-*`, and top-level `hash` and `tags`.
 * 3. JCS-canonicalize (RFC 8785) to UTF-8.
 * 4. SHA-256, first 8 bytes as 16 lowercase hex characters.
 */
object InterfaceHash {

    private val METHOD_SCHEMA_FIELDS = listOf("params", "result", "clientStream", "serverStream")

    @JvmStatic
    fun compute(schema: InterfaceSchema): String = compute(schema.toJsonObject())

    @JvmStatic
    fun compute(schemaValue: JsonElement): String {
        val normalized = normalizeSchemaPositions(schemaValue)
        val stripped = stripNonNormative(normalized, isRoot = true)
        val bytes = Jcs.canonicalizeBytes(stripped)
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val sb = StringBuilder(16)
        for (i in 0 until 8) {
            val b = digest[i].toInt() and 0xFF
            sb.append(HEX_CHARS[b ushr 4])
            sb.append(HEX_CHARS[b and 0x0F])
        }
        return sb.toString()
    }

    private fun normalizeSchemaPositions(schema: JsonElement): JsonElement {
        val root = schema as? JsonObject ?: return schema
        val out = LinkedHashMap(root)

        val methodsObj = out["methods"] as? JsonObject
        if (methodsObj != null) {
            val newMethods = LinkedHashMap<String, JsonElement>(methodsObj.size)
            for ((name, methodVal) in methodsObj) {
                val methodObj = methodVal as? JsonObject
                if (methodObj == null) {
                    newMethods[name] = methodVal
                    continue
                }
                val newMethod = LinkedHashMap(methodObj)
                for (field in METHOD_SCHEMA_FIELDS) {
                    val v = newMethod[field] ?: continue
                    runCatching { SchemaNormalizer.normalizeWithoutExtensions(v) }
                        .getOrNull()?.let { newMethod[field] = it }
                }
                val errorsArr = newMethod["errors"] as? JsonArray
                if (errorsArr != null) {
                    val newErrors = errorsArr.map { errVal ->
                        val errObj = errVal as? JsonObject ?: return@map errVal
                        val newErr = LinkedHashMap(errObj)
                        for (field in listOf("data", "schema")) {
                            val v = newErr[field] ?: continue
                            runCatching { SchemaNormalizer.normalizeWithoutExtensions(v) }
                                .getOrNull()?.let { newErr[field] = it }
                        }
                        JsonObject(newErr)
                    }
                    newMethod["errors"] = JsonArray(newErrors)
                }
                newMethods[name] = JsonObject(newMethod)
            }
            out["methods"] = JsonObject(newMethods)
        }

        val componentsObj = out["components"] as? JsonObject
        val schemasObj = componentsObj?.get("schemas") as? JsonObject
        if (componentsObj != null && schemasObj != null) {
            val newSchemas = LinkedHashMap<String, JsonElement>(schemasObj.size)
            for ((name, compVal) in schemasObj) {
                newSchemas[name] = runCatching { SchemaNormalizer.normalizeWithoutExtensions(compVal) }
                    .getOrDefault(compVal)
            }
            val newComponents = LinkedHashMap(componentsObj)
            newComponents["schemas"] = JsonObject(newSchemas)
            out["components"] = JsonObject(newComponents)
        }

        return JsonObject(out)
    }

    private fun isNonNormativeKey(key: String, isRoot: Boolean): Boolean =
        key == "comment" ||
            key.startsWith(SchemaNormalizer.EXTENSION_PREFIX) ||
            (isRoot && (key == "hash" || key == "tags"))

    private fun stripNonNormative(value: JsonElement, isRoot: Boolean): JsonElement = when (value) {
        is JsonArray -> JsonArray(value.map { stripNonNormative(it, isRoot = false) })
        is JsonObject -> {
            val out = LinkedHashMap<String, JsonElement>(value.size)
            for ((k, v) in value) {
                if (!isNonNormativeKey(k, isRoot)) {
                    out[k] = stripNonNormative(v, isRoot = false)
                }
            }
            JsonObject(out)
        }
        else -> value
    }

    private val HEX_CHARS = "0123456789abcdef".toCharArray()
}
