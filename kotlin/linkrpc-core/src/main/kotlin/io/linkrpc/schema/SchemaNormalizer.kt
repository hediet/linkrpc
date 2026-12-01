package io.linkrpc.schema

import io.linkrpc.protocol.Jcs
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

class SchemaNormalizeException(message: String) : IllegalArgumentException(message)

/**
 * Normalizes a raw JSON Schema into the decidable LinkRPC subset (spec ch. 04 §3.1)
 * and validates local `$ref` references and guarded recursion (spec ch. 04 §3.2).
 */
object SchemaNormalizer {

    const val EXTENSION_PREFIX: String = "x-"
    private const val REF_PREFIX: String = "#/components/schemas/"

    private val KEPT_KEYS: Set<String> = setOf(
        "type",
        "format",
        "properties",
        "required",
        "additionalProperties",
        "items",
        "prefixItems",
        "const",
        "enum",
        "anyOf",
        "oneOf",
        "discriminator",
        "\$ref",
        "title",
        "description",
    )

    private val VALID_SCALAR_TYPES: Set<String> = setOf(
        "null", "boolean", "number", "integer", "string", "array", "object",
    )

    /**
     * Normalizes [raw], keeping `x-*` specification extensions verbatim.
     */
    @JvmStatic
    fun normalize(raw: JsonElement): JsonElement = normalizeInternal(raw, keepExtensions = true)

    /**
     * Normalizes [raw], stripping `x-*` specification extensions before collapsing `{}` to `true`.
     * Used by [InterfaceHash].
     */
    @JvmStatic
    fun normalizeWithoutExtensions(raw: JsonElement): JsonElement =
        normalizeInternal(raw, keepExtensions = false)

    private fun normalizeInternal(raw: JsonElement, keepExtensions: Boolean): JsonElement {
        if (raw is JsonPrimitive && raw.booleanOrNull != null && !raw.isString) {
            return raw
        }
        val obj = raw as? JsonObject ?: throw SchemaNormalizeException(
            "normalizeJsonSchema: expected object, got ${jsonKind(raw)}"
        )

        // {"not": {}} => false (bottom)
        val notVal = obj["not"]
        if (notVal is JsonObject && notVal.isEmpty()) {
            return JsonPrimitive(false)
        }

        // Array-valued `type` lowering (spec §3.1 rule 7)
        val typeVal = obj["type"]
        if (typeVal is JsonArray) {
            val seen = HashSet<String>()
            val typeNames = ArrayList<String>(typeVal.size)
            for (entry in typeVal) {
                val str = (entry as? JsonPrimitive)?.takeIf { it.isString }?.content
                if (str == null || str !in VALID_SCALAR_TYPES || !seen.add(str)) {
                    throw SchemaNormalizeException(
                        "normalizeJsonSchema: type array must contain distinct JSON Schema type names"
                    )
                }
                typeNames.add(str)
            }
            if (typeNames.isEmpty()) {
                throw SchemaNormalizeException(
                    "normalizeJsonSchema: type array must contain distinct JSON Schema type names"
                )
            }

            val branchTemplate = LinkedHashMap(obj)
            val union = LinkedHashMap<String, JsonElement>()
            for (k in listOf("title", "description")) {
                branchTemplate.remove(k)?.let { union[k] = it }
            }
            val extKeys = branchTemplate.keys.filter { it.startsWith(EXTENSION_PREFIX) }
            for (k in extKeys) {
                branchTemplate.remove(k)?.let { union[k] = it }
            }

            val branches = typeNames.map { t ->
                val branch = LinkedHashMap(branchTemplate)
                branch["type"] = JsonPrimitive(t)
                if (t != "object") {
                    branch.remove("properties")
                    branch.remove("required")
                    branch.remove("additionalProperties")
                }
                if (t != "array") {
                    branch.remove("items")
                    branch.remove("prefixItems")
                }
                if (t != "string" && t != "number" && t != "integer") {
                    branch.remove("format")
                }
                JsonObject(branch)
            }
            union["anyOf"] = JsonArray(branches)
            return normalizeInternal(JsonObject(union), keepExtensions)
        }

        val out = LinkedHashMap<String, JsonElement>()
        for ((k, v) in obj) {
            if (k.startsWith(EXTENSION_PREFIX)) {
                if (keepExtensions) {
                    out[k] = v
                }
                continue
            }
            if (k !in KEPT_KEYS) continue
            val normalized = normalizeChild(k, v, keepExtensions)
            if (normalized != null) {
                out[k] = normalized
            }
        }

        // Rule 4: object defaults to additionalProperties: false
        val outType = (out["type"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (outType == "object" && "additionalProperties" !in out) {
            out["additionalProperties"] = JsonPrimitive(false)
        }

        // Rule 6: discriminator synthesis for oneOf
        val oneOfArr = out["oneOf"] as? JsonArray
        if (oneOfArr != null && "discriminator" !in out) {
            detectDiscriminator(oneOfArr)?.let { out["discriminator"] = it }
        }
        if ("discriminator" in out && oneOfArr == null) {
            out.remove("discriminator")
        }

        // Rule 2: empty object => true
        if (out.isEmpty()) {
            return JsonPrimitive(true)
        }

        return JsonObject(out)
    }

    private fun normalizeChild(key: String, v: JsonElement, keepExtensions: Boolean): JsonElement? =
        when (key) {
            "properties" -> {
                val props = v as? JsonObject ?: return JsonObject(emptyMap())
                val out = LinkedHashMap<String, JsonElement>(props.size)
                for ((pk, pv) in props) {
                    out[pk] = normalizeInternal(pv, keepExtensions)
                }
                JsonObject(out)
            }
            "items", "additionalProperties" -> {
                if (v is JsonPrimitive && !v.isString && v.booleanOrNull == false) {
                    v
                } else {
                    normalizeInternal(v, keepExtensions)
                }
            }
            "prefixItems", "anyOf", "oneOf" -> {
                val arr = v as? JsonArray ?: return JsonArray(emptyList())
                JsonArray(arr.map { normalizeInternal(it, keepExtensions) })
            }
            "discriminator" -> {
                val obj = v as? JsonObject ?: return null
                val propName = (obj["propertyName"] as? JsonPrimitive)
                    ?.takeIf { it.isString }?.content
                if (!propName.isNullOrEmpty()) {
                    JsonObject(mapOf("propertyName" to JsonPrimitive(propName)))
                } else {
                    null
                }
            }
            "enum" -> {
                val arr = v as? JsonArray ?: return JsonArray(emptyList())
                arr
            }
            "required" -> {
                val arr = v as? JsonArray ?: return JsonArray(emptyList())
                val sorted = arr.sortedBy { (it as? JsonPrimitive)?.content ?: "" }
                JsonArray(sorted)
            }
            else -> v
        }

    private fun detectDiscriminator(branches: JsonArray): JsonObject? {
        if (branches.size < 2) return null
        val branchProps = ArrayList<JsonObject>(branches.size)
        for (b in branches) {
            val obj = b as? JsonObject ?: return null
            val typeStr = (obj["type"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            if (typeStr != "object") return null
            val props = obj["properties"] as? JsonObject ?: return null
            branchProps.add(props)
        }

        val candidates = constPropNames(branchProps[0]).toMutableList()
        for (i in 1 until branchProps.size) {
            val names = constPropNames(branchProps[i]).toSet()
            candidates.retainAll(names)
            if (candidates.isEmpty()) return null
        }

        for (name in candidates) {
            val seen = HashSet<String>()
            var allDistinct = true
            for (props in branchProps) {
                val constVal = (props[name] as? JsonObject)?.get("const") ?: JsonNull
                val key = Jcs.canonicalize(constVal)
                if (!seen.add(key)) {
                    allDistinct = false
                    break
                }
            }
            if (allDistinct) {
                return JsonObject(mapOf("propertyName" to JsonPrimitive(name)))
            }
        }
        return null
    }

    private fun constPropNames(props: JsonObject): List<String> =
        props.entries.mapNotNull { (k, v) ->
            if (v is JsonObject && "const" in v) k else null
        }

    private fun jsonKind(raw: JsonElement): String = when (raw) {
        is JsonNull -> "null"
        is JsonArray -> "array"
        is JsonObject -> "object"
        is JsonPrimitive -> when {
            raw.isString -> "string"
            raw.booleanOrNull != null -> "boolean"
            else -> "number"
        }
    }

    /**
     * Validates all local `$ref` pointers and ensures every cycle in `components.schemas`
     * is guarded by at least one child-instance edge (spec ch. 04 §3.2).
     */
    @JvmStatic
    fun validateReferences(schema: InterfaceSchema) {
        val components = schema.components?.schemas ?: emptyMap()

        fun validateNode(node: JsonElement, unguardedStack: Set<String>) {
            val obj = node as? JsonObject ?: return
            val ref = (obj["\$ref"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            if (ref != null) {
                val name = decodeComponentRef(ref)
                    ?: throw SchemaNormalizeException("Invalid \$ref '$ref': must be '#/components/schemas/<name>'")
                val target = components[name]
                    ?: throw SchemaNormalizeException("Dangling \$ref '$ref': component '$name' not found")
                if (name in unguardedStack) {
                    throw SchemaNormalizeException("Unguarded recursive cycle involving component '$name'")
                }
                validateNode(target, unguardedStack + name)
                return
            }

            // Non-guarding union edges keep the same unguardedStack
            (obj["anyOf"] as? JsonArray)?.forEach { validateNode(it, unguardedStack) }
            (obj["oneOf"] as? JsonArray)?.forEach { validateNode(it, unguardedStack) }

            // Guarding child-instance edges reset unguardedStack
            (obj["properties"] as? JsonObject)?.values?.forEach { validateNode(it, emptySet()) }
            obj["additionalProperties"]?.let { if (it is JsonObject) validateNode(it, emptySet()) }
            obj["items"]?.let { if (it is JsonObject) validateNode(it, emptySet()) }
            (obj["prefixItems"] as? JsonArray)?.forEach { validateNode(it, emptySet()) }
        }

        for (method in schema.methods.values) {
            validateNode(method.params, emptySet())
            method.result?.let { validateNode(it, emptySet()) }
            method.clientStream?.let { validateNode(it, emptySet()) }
            method.serverStream?.let { validateNode(it, emptySet()) }
            method.errors?.forEach { err ->
                when (err) {
                    is ErrorSchema.Plain -> validateNode(err.schema, emptySet())
                    is ErrorSchema.Application -> err.data?.let { validateNode(it, emptySet()) }
                }
            }
        }
        for ((name, comp) in components) {
            validateNode(comp, setOf(name))
        }
    }

    /**
     * Decodes a `#/components/schemas/<rfc6901-token>` pointer to the component key, or returns null.
     */
    @JvmStatic
    fun decodeComponentRef(ref: String): String? {
        if (!ref.startsWith(REF_PREFIX)) return null
        val encoded = ref.substring(REF_PREFIX.length)
        if (encoded.isEmpty() || '/' in encoded) return null
        return encoded.replace("~1", "/").replace("~0", "~")
    }
}
