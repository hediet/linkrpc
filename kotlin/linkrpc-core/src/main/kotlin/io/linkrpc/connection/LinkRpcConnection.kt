package io.linkrpc.connection

import io.linkrpc.protocol.JsonRpcError
import io.linkrpc.protocol.ParsedMethodName
import io.linkrpc.protocol.ReservedKeys
import io.linkrpc.protocol.formatMethodName
import io.linkrpc.protocol.isValidBarePrefix
import io.linkrpc.protocol.isValidServiceId
import io.linkrpc.protocol.parseMethodName
import io.linkrpc.schema.InterfaceSchema
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.selects.select
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong

/**
 * Options for registering an interface on a [LinkRpcConnection].
 */
data class RegisterOptions @JvmOverloads constructor(
    val serviceId: String? = null,
    val barePrefix: String? = null,
    val serviceDescription: String? = null,
)

class RegistrationException(message: String) : IllegalArgumentException(message)

/**
 * Handle returned by [LinkRpcConnection.register] that unregisters the interface and its bare bindings.
 */
fun interface RegistrationHandle : AutoCloseable {
    override fun close()
}

/**
 * LinkRPC connection layered over an [RpcChannel]:
 * - Routes addressed (`interface::member`, `service::interface::member`) and bare-prefix-bound methods.
 * - Maintains a live interface registry and optional reflection (`hubrpc.directory`, `hubrpc.schemas`, `hubrpc.defaults`).
 * - Supports both unsigned calls (including gateway-signed OAuth WebSocket sessions) and locally signed calls
 *   (when backed by [io.linkrpc.identity.SigningRpcChannel]).
 */
class LinkRpcConnection(
    val channel: RpcChannel,
) : AutoCloseable {

    private data class RegisteredInterface(
        val id: Long,
        val definition: InterfaceDefinition,
        val handler: InterfaceHandler,
        val serviceId: String?,
        val serviceDescription: String?,
    )

    private data class BareBinding(
        val registrationId: Long,
        val prefix: String,
        val serviceId: String?,
        val interfaceId: String,
        val interfaceHash: String,
    )

    private data class DirectoryFilter(
        val interfaceId: String? = null,
        val interfaceIdPrefix: String? = null,
        val serviceId: String? = null,
        val serviceIdScopes: List<ServiceIdPattern>? = null,
    ) {
        fun matches(entryServiceId: String?, entryInterfaceId: String): Boolean {
            val sid = entryServiceId ?: ""
            if (interfaceId != null && entryInterfaceId != interfaceId) return false
            if (interfaceIdPrefix != null && !entryInterfaceId.startsWith(interfaceIdPrefix)) return false
            if (serviceId != null && sid != serviceId) return false
            if (!ServiceIdPattern.matchesScopes(sid, serviceIdScopes)) return false
            return true
        }
    }

    private class DirectoryWatcher(
        val id: Long,
        val filter: DirectoryFilter,
        val ticks: Channel<Unit> = Channel(Channel.CONFLATED),
    )

    private val lock = Any()
    private val nextRegistrationId = AtomicLong(1)
    private val nextWatcherId = AtomicLong(1)
    private val entries = ArrayList<RegisteredInterface>()
    private val bareBindings = ArrayList<BareBinding>()
    private val watchers = CopyOnWriteArrayList<DirectoryWatcher>()
    private var reflectionEnabled = false

    init {
        channel.setHandler(object : RequestHandler {
            override suspend fun handleRequest(
                method: String,
                params: JsonObject,
                context: ServerCallContext,
            ): JsonElement = dispatchRequest(method, params, context)

            override suspend fun handleNotification(method: String, params: JsonObject) {
                dispatchNotification(method, params)
            }
        })
    }

    /**
     * Registers [definition] and [handler] on this connection.
     */
    @JvmOverloads
    fun register(
        definition: InterfaceDefinition,
        handler: InterfaceHandler,
        options: RegisterOptions = RegisterOptions(),
    ): RegistrationHandle {
        val serviceId = options.serviceId?.takeIf { it.isNotEmpty() }
        if (serviceId != null && !isValidServiceId(serviceId)) {
            throw RegistrationException("register: invalid service id '$serviceId'")
        }
        val barePrefix = options.barePrefix
        if (barePrefix != null && !isValidBarePrefix(barePrefix)) {
            throw RegistrationException(
                "register: bare prefix must contain only printable ASCII and must not contain \"::\""
            )
        }

        val regId = nextRegistrationId.getAndIncrement()
        synchronized(lock) {
            if (entries.any { it.serviceId == serviceId && it.definition.id == definition.id }) {
                throw RegistrationException(
                    "interface \"${definition.id}\" already registered" +
                        (serviceId?.let { " under service \"$it\"" } ?: "")
                )
            }
            if (barePrefix != null && bareBindings.any { it.prefix == barePrefix }) {
                throw RegistrationException("register: bare prefix \"$barePrefix\" is already bound")
            }

            entries.add(
                RegisteredInterface(
                    id = regId,
                    definition = definition,
                    handler = handler,
                    serviceId = serviceId,
                    serviceDescription = options.serviceDescription,
                )
            )
            if (barePrefix != null) {
                bareBindings.add(
                    BareBinding(
                        registrationId = regId,
                        prefix = barePrefix,
                        serviceId = serviceId,
                        interfaceId = definition.id,
                        interfaceHash = definition.hash,
                    )
                )
            }
        }
        notifyWatchers(serviceId, definition.id)

        return RegistrationHandle {
            var removed: RegisteredInterface? = null
            synchronized(lock) {
                val iter = entries.iterator()
                while (iter.hasNext()) {
                    val e = iter.next()
                    if (e.id == regId) {
                        removed = e
                        iter.remove()
                        break
                    }
                }
                bareBindings.removeAll { it.registrationId == regId }
            }
            removed?.let { notifyWatchers(it.serviceId, it.definition.id) }
        }
    }

    /**
     * Enables the built-in reflection interfaces (`hubrpc.directory`, `hubrpc.schemas`, `hubrpc.defaults`).
     * Idempotent.
     */
    fun enableReflection(): LinkRpcConnection {
        synchronized(lock) {
            if (reflectionEnabled) return this
            reflectionEnabled = true
        }
        register(ReflectionInterfaces.directoryDefinition, buildDirectoryHandler())
        register(ReflectionInterfaces.schemasDefinition, buildSchemasHandler())
        register(ReflectionInterfaces.defaultsDefinition, buildDefaultsHandler())
        return this
    }

    /**
     * Invokes a request method on the remote peer.
     *
     * @param interfaceId target interface id
     * @param member member name
     * @param params user parameters object
     * @param serviceId optional service id (null/empty = root service)
     * @param interfaceHash optional `$hubrpc.interfaceHash` assertion (spec ch. 04 §5)
     * @param timeoutMs optional request timeout in milliseconds
     */
    @JvmOverloads
    suspend fun call(
        interfaceId: String,
        member: String,
        params: JsonObject = JsonObject(emptyMap()),
        serviceId: String? = null,
        interfaceHash: String? = null,
        timeoutMs: Long? = null,
    ): JsonElement {
        val wireMethod = buildWireMethod(serviceId, interfaceId, member)
        val wireParams = attachInterfaceHash(params, interfaceHash)
        return channel.request(wireMethod, wireParams, timeoutMs)
    }

    /**
     * Invokes a request method and classifies declared application errors vs generic RPC errors
     * using [definition]'s method error declarations (spec ch. 04 §2.1–2.3).
     */
    @JvmOverloads
    suspend fun callTyped(
        definition: InterfaceDefinition,
        member: String,
        params: JsonObject = JsonObject(emptyMap()),
        serviceId: String? = null,
        assertInterfaceHash: Boolean = false,
        timeoutMs: Long? = null,
    ): TypedResult<JsonElement, DecodedApplicationError> {
        val methodSchema = definition.schema.methods[member]
        return try {
            val result = call(
                interfaceId = definition.id,
                member = member,
                params = params,
                serviceId = serviceId,
                interfaceHash = if (assertInterfaceHash) definition.hash else null,
                timeoutMs = timeoutMs,
            )
            TypedResult.Ok(result)
        } catch (e: RpcException) {
            val remote = (e.callError as? RpcCallError.Remote)?.error
            val declared = methodSchema?.errors
            if (remote != null && !declared.isNullOrEmpty()) {
                ApplicationErrorCodec.classify(remote, declared)
            } else {
                TypedResult.GenericError(e.callError)
            }
        }
    }

    /**
     * Opens a bidirectional streaming call on the remote peer.
     */
    @JvmOverloads
    fun callStream(
        interfaceId: String,
        member: String,
        params: JsonObject = JsonObject(emptyMap()),
        serviceId: String? = null,
        interfaceHash: String? = null,
    ): ClientStreamCall {
        val wireMethod = buildWireMethod(serviceId, interfaceId, member)
        val wireParams = attachInterfaceHash(params, interfaceHash)
        return channel.requestStream(wireMethod, wireParams)
    }

    /**
     * Sends a notification to the remote peer.
     */
    @JvmOverloads
    suspend fun notify(
        interfaceId: String,
        member: String,
        params: JsonObject = JsonObject(emptyMap()),
        serviceId: String? = null,
        interfaceHash: String? = null,
    ) {
        val wireMethod = buildWireMethod(serviceId, interfaceId, member)
        val wireParams = attachInterfaceHash(params, interfaceHash)
        channel.notify(wireMethod, wireParams)
    }

    /**
     * Sends a bare-method request (for external protocols or preset-bound endpoints).
     */
    @JvmOverloads
    suspend fun callBare(
        method: String,
        params: JsonObject = JsonObject(emptyMap()),
        timeoutMs: Long? = null,
    ): JsonElement = channel.request(method, params, timeoutMs)

    /**
     * Convenience: lists services via `hubrpc.directory::list` on the peer.
     */
    suspend fun listDirectory(
        interfaceId: String? = null,
        interfaceIdPrefix: String? = null,
        serviceId: String? = null,
        serviceIdScopes: List<ServiceIdPattern>? = null,
        cursor: String? = null,
        limit: Int? = null,
        timeoutMs: Int? = null,
    ): List<ServiceListing> {
        val params = buildJsonObject {
            interfaceId?.let { put("interfaceId", it) }
            interfaceIdPrefix?.let { put("interfaceIdPrefix", it) }
            serviceId?.let { put("serviceId", it) }
            serviceIdScopes?.let { scopes ->
                put("serviceIdScopes", buildJsonArray { scopes.forEach { add(it.toJsonObject()) } })
            }
            cursor?.let { put("cursor", it) }
            limit?.let { put("limit", it) }
            timeoutMs?.let { put("timeoutMs", it) }
        }
        val resp = call(ReflectionInterfaces.DIRECTORY_ID, "list", params).jsonObject
        return resp["items"]?.jsonArray?.map { ServiceListing.fromJsonObject(it.jsonObject) } ?: emptyList()
    }

    /**
     * Convenience: fetches an interface schema via `hubrpc.schemas::get` on the peer.
     */
    @JvmOverloads
    suspend fun fetchSchema(interfaceId: String, hash: String? = null): InterfaceSchema {
        val params = buildJsonObject {
            put("interfaceId", interfaceId)
            hash?.let { put("hash", it) }
        }
        val resp = call(ReflectionInterfaces.SCHEMAS_ID, "get", params).jsonObject
        return InterfaceSchema.fromJsonObject(resp.getValue("schema").jsonObject)
    }

    override fun close() {
        watchers.forEach { it.ticks.close() }
        watchers.clear()
        channel.close()
    }

    private fun buildWireMethod(serviceId: String?, interfaceId: String, member: String): String =
        if (serviceId.isNullOrEmpty()) {
            formatMethodName(ParsedMethodName.Interface(interfaceId, member))
        } else {
            formatMethodName(ParsedMethodName.Full(serviceId, interfaceId, member))
        }

    private fun attachInterfaceHash(params: JsonObject, interfaceHash: String?): JsonObject {
        if (interfaceHash == null) return params
        val existingMeta = params[ReservedKeys.META] as? JsonObject
        val newMeta = LinkedHashMap<String, JsonElement>()
        if (existingMeta != null) newMeta.putAll(existingMeta)
        newMeta["interfaceHash"] = JsonPrimitive(interfaceHash)
        val out = LinkedHashMap(params)
        out[ReservedKeys.META] = JsonObject(newMeta)
        return JsonObject(out)
    }

    private data class ResolvedTarget(
        val entry: RegisteredInterface,
        val member: String,
    )

    private fun resolveTarget(wireMethod: String): ResolvedTarget? {
        val parsed = parseMethodName(wireMethod) ?: return null
        return synchronized(lock) {
            when (parsed) {
                is ParsedMethodName.Bare -> resolveBareTarget(parsed.member)
                is ParsedMethodName.Interface -> {
                    val entry = entries.firstOrNull {
                        it.serviceId == null && it.definition.id == parsed.interfaceId
                    } ?: return null
                    if (entry.definition.schema.methods.isNotEmpty() && !entry.definition.hasMember(parsed.member)) {
                        return null
                    }
                    ResolvedTarget(entry, parsed.member)
                }
                is ParsedMethodName.Full -> {
                    val entry = entries.firstOrNull {
                        it.serviceId == parsed.serviceId && it.definition.id == parsed.interfaceId
                    } ?: return null
                    if (entry.definition.schema.methods.isNotEmpty() && !entry.definition.hasMember(parsed.member)) {
                        return null
                    }
                    ResolvedTarget(entry, parsed.member)
                }
            }
        }
    }

    /**
     * Longest-prefix bare-method dispatch (spec ch. 05 §2.1).
     * Never falls through to a shorter prefix when the selected interface lacks the member.
     */
    private fun resolveBareTarget(rawMethod: String): ResolvedTarget? {
        val best = bareBindings
            .filter { rawMethod.startsWith(it.prefix) }
            .maxByOrNull { it.prefix.length }
            ?: return null

        val member = rawMethod.substring(best.prefix.length)
        if (member.isEmpty()) return null

        val entry = entries.firstOrNull { it.id == best.registrationId } ?: return null
        if (entry.definition.schema.methods.isNotEmpty() && !entry.definition.hasMember(member)) {
            return null
        }
        return ResolvedTarget(entry, member)
    }

    private suspend fun dispatchRequest(
        wireMethod: String,
        params: JsonObject,
        context: ServerCallContext,
    ): JsonElement {
        val target = resolveTarget(wireMethod)
            ?: throw RpcException(RpcCallError.Remote(JsonRpcError.methodNotFound("Method not found: $wireMethod")))

        // Spec ch. 04 §5: optional $hubrpc.interfaceHash assertion
        val expectedHash = (params[ReservedKeys.META] as? JsonObject)
            ?.get("interfaceHash")?.jsonPrimitive?.takeIf { it.isString }?.content
        if (expectedHash != null && expectedHash != target.entry.definition.hash) {
            throw RpcException(
                RpcCallError.Remote(
                    JsonRpcError.invalidParams(
                        "interfaceHash mismatch for ${target.entry.definition.id}: expected $expectedHash, served ${target.entry.definition.hash}"
                    )
                )
            )
        }

        return target.entry.handler.handleRequest(target.member, params, context)
    }

    private suspend fun dispatchNotification(wireMethod: String, params: JsonObject) {
        val target = resolveTarget(wireMethod) ?: return
        target.entry.handler.handleNotification(target.member, params)
    }

    private fun notifyWatchers(serviceId: String?, interfaceId: String) {
        for (watcher in watchers) {
            if (watcher.filter.matches(serviceId, interfaceId)) {
                watcher.ticks.trySend(Unit)
            }
        }
    }

    private fun buildDirectoryHandler(): InterfaceHandler = interfaceHandler {
        request("list") { params, _ ->
            val filter = parseDirectoryFilter(params)
            val limit = params["limit"]?.jsonPrimitive?.intOrNull
            val offset = params["cursor"]?.jsonPrimitive?.takeIf { it.isString }?.content?.toIntOrNull() ?: 0

            val matched = synchronized(lock) {
                entries
                    .filter { filter.matches(it.serviceId, it.definition.id) }
                    .map { e ->
                        ServiceListing(
                            serviceId = e.serviceId ?: "",
                            interfaceId = e.definition.id,
                            interfaceHash = e.definition.hash,
                            tags = e.definition.schema.tags,
                            serviceDescription = e.serviceDescription,
                        )
                    }
            }

            val page = if (limit != null && limit > 0) {
                matched.drop(offset).take(limit)
            } else {
                matched.drop(offset)
            }
            val nextOffset = offset + page.size
            val nextCursor = if (limit != null && nextOffset < matched.size) nextOffset.toString() else null

            buildJsonObject {
                put("items", buildJsonArray { page.forEach { add(it.toJsonObject()) } })
                if (nextCursor != null) put("nextCursor", nextCursor)
            }
        }

        request("watch") { params, ctx ->
            val filter = parseDirectoryFilter(params)
            val watcher = DirectoryWatcher(nextWatcherId.getAndIncrement(), filter)
            watchers.add(watcher)
            try {
                while (!ctx.isCancelled) {
                    val done = select<Boolean> {
                        ctx.cancelled.onAwait { true }
                        watcher.ticks.onReceiveCatching { res ->
                            if (res.isClosed) {
                                true
                            } else {
                                false
                            }
                        }
                    }
                    if (done) break
                    ctx.send(JsonObject(emptyMap()))
                }
            } finally {
                watchers.remove(watcher)
                watcher.ticks.close()
            }
            JsonObject(emptyMap())
        }
    }

    private fun buildSchemasHandler(): InterfaceHandler = interfaceHandler {
        request("get") { params, _ ->
            val interfaceId = params["interfaceId"]?.jsonPrimitive?.takeIf { it.isString }?.content
                ?: throw RpcException(RpcCallError.Remote(JsonRpcError.invalidParams("Missing interfaceId")))
            val hash = params["hash"]?.jsonPrimitive?.takeIf { it.isString }?.content

            val found = synchronized(lock) {
                entries.firstOrNull { e ->
                    e.definition.id == interfaceId && (hash == null || e.definition.hash == hash)
                }?.definition
            } ?: throw RpcException(
                RpcCallError.Remote(
                    JsonRpcError.invalidParams("Unknown interface schema: $interfaceId" + (hash?.let { "@$it" } ?: ""))
                )
            )

            buildJsonObject {
                put("schema", found.schema.toJsonObject())
            }
        }
    }

    private fun buildDefaultsHandler(): InterfaceHandler = interfaceHandler {
        request("get") { _, _ ->
            val emptyBinding = synchronized(lock) {
                bareBindings.firstOrNull { it.prefix.isEmpty() }
            }
            buildJsonObject {
                if (emptyBinding != null) {
                    emptyBinding.serviceId?.let { put("serviceId", it) }
                    put("interfaceId", emptyBinding.interfaceId)
                    put("interfaceHash", emptyBinding.interfaceHash)
                }
            }
        }

        request("listBindings") { _, _ ->
            val sorted = synchronized(lock) {
                bareBindings
                    .sortedBy { it.prefix }
                    .map { b ->
                        BareBindingListing(
                            prefix = b.prefix,
                            serviceId = b.serviceId,
                            interfaceId = b.interfaceId,
                            interfaceHash = b.interfaceHash,
                        )
                    }
            }
            buildJsonObject {
                put("bindings", buildJsonArray { sorted.forEach { add(it.toJsonObject()) } })
            }
        }
    }

    private fun parseDirectoryFilter(params: JsonObject): DirectoryFilter = DirectoryFilter(
        interfaceId = params["interfaceId"]?.jsonPrimitive?.takeIf { it.isString }?.content,
        interfaceIdPrefix = params["interfaceIdPrefix"]?.jsonPrimitive?.takeIf { it.isString }?.content,
        serviceId = params["serviceId"]?.jsonPrimitive?.takeIf { it.isString }?.content,
        serviceIdScopes = params["serviceIdScopes"]?.jsonArray?.mapNotNull {
            ServiceIdPattern.fromJsonObject(it.jsonObject)
        },
    )
}
