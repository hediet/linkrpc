package io.linkrpc.connection

import io.linkrpc.protocol.LinkRpcJson
import io.linkrpc.schema.InterfaceSchema
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * A service-id filter pattern (spec ch. 09 §1): `{ exact }` or `{ prefix }`.
 */
sealed class ServiceIdPattern {
    data class Exact(val exact: String) : ServiceIdPattern()
    data class Prefix(val prefix: String) : ServiceIdPattern()

    /**
     * Segment-aware matching: `{ prefix: "foo" }` matches `"foo"` and `"foo/bar"`, not `"foobar"`.
     * Empty prefix `""` matches every service id.
     */
    fun matches(serviceId: String): Boolean = when (this) {
        is Exact -> serviceId == exact
        is Prefix -> prefix.isEmpty() || serviceId == prefix || serviceId.startsWith("$prefix/")
    }

    fun toJsonObject(): JsonObject = when (this) {
        is Exact -> buildJsonObject { put("exact", exact) }
        is Prefix -> buildJsonObject { put("prefix", prefix) }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): ServiceIdPattern? {
            val exact = (obj["exact"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            if (exact != null) return Exact(exact)
            val prefix = (obj["prefix"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            if (prefix != null) return Prefix(prefix)
            return null
        }

        /**
         * Returns true if [serviceId] matches at least one pattern in [scopes],
         * or if [scopes] is null (no filter). An empty list matches nothing.
         */
        @JvmStatic
        fun matchesScopes(serviceId: String, scopes: List<ServiceIdPattern>?): Boolean {
            if (scopes == null) return true
            return scopes.any { it.matches(serviceId) }
        }

        /**
         * Pairwise intersection of two scope unions (spec ch. 09 §4).
         */
        @JvmStatic
        fun intersectScopes(
            a: List<ServiceIdPattern>,
            b: List<ServiceIdPattern>,
        ): List<ServiceIdPattern> {
            val raw = ArrayList<ServiceIdPattern>()
            for (pa in a) {
                for (pb in b) {
                    intersectOne(pa, pb)?.let { raw.add(it) }
                }
            }
            // Deduplicate and remove patterns subsumed by a broader pattern
            val unique = raw.distinct()
            return unique.filter { candidate ->
                unique.none { other -> other !== candidate && other != candidate && subsumes(other, candidate) }
            }
        }

        private fun intersectOne(a: ServiceIdPattern, b: ServiceIdPattern): ServiceIdPattern? = when {
            a is Exact && b is Exact -> if (a.exact == b.exact) a else null
            a is Exact && b is Prefix -> if (b.matches(a.exact)) a else null
            a is Prefix && b is Exact -> if (a.matches(b.exact)) b else null
            a is Prefix && b is Prefix -> when {
                a.matches(b.prefix) -> b
                b.matches(a.prefix) -> a
                else -> null
            }
            else -> null
        }

        private fun subsumes(broader: ServiceIdPattern, narrower: ServiceIdPattern): Boolean = when {
            broader is Prefix && narrower is Exact -> broader.matches(narrower.exact)
            broader is Prefix && narrower is Prefix -> broader.matches(narrower.prefix)
            else -> false
        }
    }
}

data class RootPrincipalReq @JvmOverloads constructor(
    val principal: String,
    val transitive: Boolean? = null,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("principal", principal)
        transitive?.let { put("transitive", it) }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): RootPrincipalReq = RootPrincipalReq(
            principal = obj.getValue("principal").jsonPrimitive.content,
            transitive = obj["transitive"]?.jsonPrimitive?.booleanOrNull,
        )
    }
}

data class ServiceListing @JvmOverloads constructor(
    val serviceId: String,
    val interfaceId: String,
    val interfaceHash: String,
    val tags: List<String>? = null,
    val serviceDescription: String? = null,
    val rootPrincipalSets: List<List<RootPrincipalReq>>? = null,
    val reachableServiceIds: List<ServiceIdPattern>? = null,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("serviceId", serviceId)
        put("interfaceId", interfaceId)
        put("interfaceHash", interfaceHash)
        tags?.takeIf { it.isNotEmpty() }?.let { t ->
            put("tags", JsonArray(t.map { JsonPrimitive(it) }))
        }
        serviceDescription?.let { put("serviceDescription", it) }
        rootPrincipalSets?.let { sets ->
            put("rootPrincipalSets", buildJsonArray {
                sets.forEach { set ->
                    add(buildJsonArray { set.forEach { add(it.toJsonObject()) } })
                }
            })
        }
        reachableServiceIds?.let { scopes ->
            put("reachableServiceIds", buildJsonArray {
                scopes.forEach { add(it.toJsonObject()) }
            })
        }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): ServiceListing = ServiceListing(
            serviceId = obj.getValue("serviceId").jsonPrimitive.content,
            interfaceId = obj.getValue("interfaceId").jsonPrimitive.content,
            interfaceHash = obj.getValue("interfaceHash").jsonPrimitive.content,
            tags = obj["tags"]?.jsonArray?.map { it.jsonPrimitive.content },
            serviceDescription = obj["serviceDescription"]?.jsonPrimitive?.takeIf { it.isString }?.content,
            rootPrincipalSets = obj["rootPrincipalSets"]?.jsonArray?.map { inner ->
                inner.jsonArray.map { RootPrincipalReq.fromJsonObject(it.jsonObject) }
            },
            reachableServiceIds = obj["reachableServiceIds"]?.jsonArray?.mapNotNull {
                ServiceIdPattern.fromJsonObject(it.jsonObject)
            },
        )
    }
}

data class BareBindingListing @JvmOverloads constructor(
    val prefix: String,
    val serviceId: String? = null,
    val interfaceId: String,
    val interfaceHash: String,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("prefix", prefix)
        serviceId?.let { put("serviceId", it) }
        put("interfaceId", interfaceId)
        put("interfaceHash", interfaceHash)
    }
}

/**
 * Built-in reflection interface schemas (spec ch. 05 & ch. 09).
 *
 * Their hashes match `conformance/vectors/reflection_defaults.json` (`4a6e3a1c5d66ba45`)
 * and `conformance/vectors/reflection_directory.json` (`fde86a77878692e3`) byte-for-byte.
 */
object ReflectionInterfaces {
    const val DEFAULTS_ID: String = "hubrpc.defaults"
    const val DIRECTORY_ID: String = "hubrpc.directory"
    const val SCHEMAS_ID: String = "hubrpc.schemas"

    val defaultsSchema: InterfaceSchema by lazy {
        val raw = LinkRpcJson.parseToJsonElement(DEFAULTS_SCHEMA_JSON).jsonObject
        InterfaceSchema.fromJsonObject(raw).withComputedHash()
    }

    val directorySchema: InterfaceSchema by lazy {
        val raw = LinkRpcJson.parseToJsonElement(DIRECTORY_SCHEMA_JSON).jsonObject
        InterfaceSchema.fromJsonObject(raw).withComputedHash()
    }

    val schemasSchema: InterfaceSchema by lazy {
        val raw = LinkRpcJson.parseToJsonElement(SCHEMAS_SCHEMA_JSON).jsonObject
        InterfaceSchema.fromJsonObject(raw).withComputedHash()
    }

    val defaultsDefinition: InterfaceDefinition by lazy { InterfaceDefinition(defaultsSchema) }
    val directoryDefinition: InterfaceDefinition by lazy { InterfaceDefinition(directorySchema) }
    val schemasDefinition: InterfaceDefinition by lazy { InterfaceDefinition(schemasSchema) }

    private const val DEFAULTS_SCHEMA_JSON = """{
  "id": "hubrpc.defaults",
  "description": "Reflection: preset default service / interface on this connection.",
  "methods": {
    "get": {
      "params": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      },
      "result": {
        "type": "object",
        "properties": {
          "serviceId": { "type": "string" },
          "interfaceId": { "type": "string" },
          "interfaceHash": { "type": "string" }
        },
        "additionalProperties": false
      }
    },
    "listBindings": {
      "params": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      },
      "result": {
        "type": "object",
        "properties": {
          "bindings": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "prefix": { "type": "string" },
                "serviceId": { "type": "string" },
                "interfaceId": { "type": "string" },
                "interfaceHash": { "type": "string" }
              },
              "required": ["interfaceHash", "interfaceId", "prefix"],
              "additionalProperties": false
            }
          }
        },
        "required": ["bindings"],
        "additionalProperties": false
      }
    }
  }
}"""

    private const val DIRECTORY_SCHEMA_JSON = """{
  "id": "hubrpc.directory",
  "description": "Reflection: list services exposed by this endpoint. Can also list other directory services that can be explored.",
  "methods": {
    "list": {
      "params": {
        "type": "object",
        "properties": {
          "interfaceId": { "type": "string" },
          "interfaceIdPrefix": { "type": "string" },
          "serviceId": { "type": "string" },
          "serviceIdScopes": {
            "type": "array",
            "items": {
              "anyOf": [
                {
                  "type": "object",
                  "properties": { "exact": { "type": "string" } },
                  "required": ["exact"],
                  "additionalProperties": false
                },
                {
                  "type": "object",
                  "properties": { "prefix": { "type": "string" } },
                  "required": ["prefix"],
                  "additionalProperties": false
                }
              ]
            }
          },
          "cursor": { "type": "string" },
          "limit": { "type": "integer" },
          "timeoutMs": { "type": "integer" }
        },
        "additionalProperties": false
      },
      "result": {
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "serviceId": { "type": "string" },
                "interfaceId": { "type": "string" },
                "interfaceHash": { "type": "string" },
                "tags": { "type": "array", "items": { "type": "string" } },
                "serviceDescription": { "type": "string" },
                "rootPrincipalSets": {
                  "type": "array",
                  "items": {
                    "type": "array",
                    "items": {
                      "type": "object",
                      "properties": {
                        "principal": { "type": "string" },
                        "transitive": { "type": "boolean" }
                      },
                      "required": ["principal"],
                      "additionalProperties": false
                    }
                  }
                },
                "reachableServiceIds": {
                  "type": "array",
                  "items": {
                    "anyOf": [
                      {
                        "type": "object",
                        "properties": { "exact": { "type": "string" } },
                        "required": ["exact"],
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "properties": { "prefix": { "type": "string" } },
                        "required": ["prefix"],
                        "additionalProperties": false
                      }
                    ]
                  }
                }
              },
              "required": ["interfaceHash", "interfaceId", "serviceId"],
              "additionalProperties": false
            }
          },
          "nextCursor": { "type": "string" },
          "truncated": { "type": "boolean" }
        },
        "required": ["items"],
        "additionalProperties": false
      }
    },
    "watch": {
      "params": {
        "type": "object",
        "properties": {
          "interfaceId": { "type": "string" },
          "interfaceIdPrefix": { "type": "string" },
          "serviceId": { "type": "string" },
          "serviceIdScopes": {
            "type": "array",
            "items": {
              "anyOf": [
                {
                  "type": "object",
                  "properties": { "exact": { "type": "string" } },
                  "required": ["exact"],
                  "additionalProperties": false
                },
                {
                  "type": "object",
                  "properties": { "prefix": { "type": "string" } },
                  "required": ["prefix"],
                  "additionalProperties": false
                }
              ]
            }
          }
        },
        "additionalProperties": false
      },
      "result": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      },
      "serverStream": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      }
    }
  }
}"""

    private const val SCHEMAS_SCHEMA_JSON = """{
  "id": "hubrpc.schemas",
  "description": "Reflection: fetch interface schemas by id and optional hash.",
  "methods": {
    "get": {
      "params": {
        "type": "object",
        "properties": {
          "interfaceId": { "type": "string" },
          "hash": { "type": "string" }
        },
        "required": ["interfaceId"],
        "additionalProperties": false
      },
      "result": {
        "type": "object",
        "properties": {
          "schema": true
        },
        "required": ["schema"],
        "additionalProperties": false
      }
    }
  }
}"""
}

/**
 * Transitive directory graph walker implementing spec ch. 09 §4.
 */
object DirectoryWalker {
    /**
     * Walks the directory graph starting at the root (or [startServiceId]) with
     * [initialScopes], following `hubrpc.directory` referrals while intersecting
     * `reachableServiceIds` and avoiding revisiting already-queried directory targets.
     */
    suspend fun walk(
        connection: LinkRpcConnection,
        startServiceId: String? = null,
        initialScopes: List<ServiceIdPattern> = listOf(ServiceIdPattern.Prefix("")),
    ): List<ServiceListing> {
        val visited = HashSet<String>()
        val results = ArrayList<ServiceListing>()

        suspend fun visit(targetServiceId: String?, scopes: List<ServiceIdPattern>) {
            val visitKey = targetServiceId ?: ""
            if (!visited.add(visitKey)) return

            val method = if (targetServiceId.isNullOrEmpty()) {
                "${ReflectionInterfaces.DIRECTORY_ID}::list"
            } else {
                "$targetServiceId::${ReflectionInterfaces.DIRECTORY_ID}::list"
            }

            var cursor: String? = null
            do {
                val params = buildJsonObject {
                    put("serviceIdScopes", buildJsonArray { scopes.forEach { add(it.toJsonObject()) } })
                    if (cursor != null) put("cursor", cursor)
                }
                val resp = connection.channel.request(method, params).jsonObject
                val items = resp["items"]?.jsonArray?.map { ServiceListing.fromJsonObject(it.jsonObject) }
                    ?: emptyList()
                cursor = resp["nextCursor"]?.jsonPrimitive?.takeIf { it.isString }?.content

                for (item in items) {
                    if (!ServiceIdPattern.matchesScopes(item.serviceId, scopes)) continue
                    results.add(item)
                    if (item.interfaceId == ReflectionInterfaces.DIRECTORY_ID && item.serviceId.isNotEmpty()) {
                        val referralScopes = item.reachableServiceIds
                            ?: listOf(ServiceIdPattern.Prefix(item.serviceId))
                        val nextScopes = ServiceIdPattern.intersectScopes(scopes, referralScopes)
                        if (nextScopes.isNotEmpty()) {
                            visit(item.serviceId, nextScopes)
                        }
                    }
                }
            } while (cursor != null)
        }

        visit(startServiceId, initialScopes)
        return results
    }
}
