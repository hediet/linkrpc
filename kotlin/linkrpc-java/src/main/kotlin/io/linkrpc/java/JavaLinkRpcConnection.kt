package io.linkrpc.java

import io.linkrpc.connection.InterfaceDefinition
import io.linkrpc.connection.InterfaceHandler
import io.linkrpc.connection.JsonRpcChannel
import io.linkrpc.connection.LinkRpcConnection
import io.linkrpc.connection.RegisterOptions
import io.linkrpc.connection.RegistrationHandle
import io.linkrpc.connection.RpcChannel
import io.linkrpc.connection.ServerCallContext
import io.linkrpc.connection.ServiceListing
import io.linkrpc.identity.CapBag
import io.linkrpc.identity.KeyPair
import io.linkrpc.identity.SigningRpcChannel
import io.linkrpc.protocol.ReservedKeys
import io.linkrpc.schema.InterfaceSchema
import io.linkrpc.transport.MessageTransport
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.future.await
import kotlinx.coroutines.future.future
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.util.concurrent.CompletableFuture
import java.util.function.BiFunction

/**
 * Java-friendly [CompletableFuture]-based façade over [LinkRpcConnection].
 *
 * Allows pure Java callers to register handlers, invoke methods, send notifications,
 * and query reflection without interacting with Kotlin `suspend` functions.
 */
class JavaLinkRpcConnection private constructor(
    val kotlinConnection: LinkRpcConnection,
) : AutoCloseable {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    fun enableReflection(): JavaLinkRpcConnection {
        kotlinConnection.enableReflection()
        return this
    }

    @JvmOverloads
    fun register(
        definition: InterfaceDefinition,
        requestHandler: BiFunction<String, JsonObject, CompletableFuture<JsonElement>>,
        options: RegisterOptions = RegisterOptions(),
    ): RegistrationHandle {
        val handler = object : InterfaceHandler {
            override suspend fun handleRequest(
                member: String,
                params: JsonObject,
                context: ServerCallContext,
            ): JsonElement {
                val userParams = ReservedKeys.stripAllReserved(params)
                return requestHandler.apply(member, userParams).await()
            }
        }
        return kotlinConnection.register(definition, handler, options)
    }

    @JvmOverloads
    fun callAsync(
        interfaceId: String,
        member: String,
        params: JsonObject = JsonObject(emptyMap()),
        serviceId: String? = null,
        interfaceHash: String? = null,
        timeoutMs: Long? = null,
    ): CompletableFuture<JsonElement> = scope.future {
        kotlinConnection.call(
            interfaceId = interfaceId,
            member = member,
            params = params,
            serviceId = serviceId,
            interfaceHash = interfaceHash,
            timeoutMs = timeoutMs,
        )
    }

    @JvmOverloads
    fun notifyAsync(
        interfaceId: String,
        member: String,
        params: JsonObject = JsonObject(emptyMap()),
        serviceId: String? = null,
        interfaceHash: String? = null,
    ): CompletableFuture<Void?> = scope.future {
        kotlinConnection.notify(
            interfaceId = interfaceId,
            member = member,
            params = params,
            serviceId = serviceId,
            interfaceHash = interfaceHash,
        )
        null
    }

    fun listDirectoryAsync(): CompletableFuture<List<ServiceListing>> = scope.future {
        kotlinConnection.listDirectory()
    }

    @JvmOverloads
    fun fetchSchemaAsync(
        interfaceId: String,
        hash: String? = null,
    ): CompletableFuture<InterfaceSchema> = scope.future {
        kotlinConnection.fetchSchema(interfaceId, hash)
    }

    override fun close() {
        kotlinConnection.close()
        scope.cancel()
    }

    companion object {
        @JvmStatic
        fun fromTransport(transport: MessageTransport): JavaLinkRpcConnection =
            JavaLinkRpcConnection(LinkRpcConnection(JsonRpcChannel(transport)))

        @JvmStatic
        @JvmOverloads
        fun fromTransportWithSigning(
            transport: MessageTransport,
            keyPair: KeyPair,
            capBag: CapBag = CapBag(),
        ): JavaLinkRpcConnection =
            JavaLinkRpcConnection(
                LinkRpcConnection(SigningRpcChannel(JsonRpcChannel(transport), keyPair, capBag))
            )

        @JvmStatic
        fun fromChannel(channel: RpcChannel): JavaLinkRpcConnection =
            JavaLinkRpcConnection(LinkRpcConnection(channel))
    }
}
