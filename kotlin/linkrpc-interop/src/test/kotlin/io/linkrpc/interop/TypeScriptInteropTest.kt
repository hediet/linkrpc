package io.linkrpc.interop

import io.linkrpc.connection.InterfaceDefinition
import io.linkrpc.connection.JsonRpcChannel
import io.linkrpc.connection.LinkRpcConnection
import io.linkrpc.connection.ReflectionInterfaces
import io.linkrpc.connection.interfaceHandler
import io.linkrpc.identity.Ed25519KeyPair
import io.linkrpc.identity.SigningRpcChannel
import io.linkrpc.schema.InterfaceSchema
import io.linkrpc.schema.MethodSchema
import io.linkrpc.transport.StdioTransport
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import java.io.File

/**
 * Real cross-language interoperability tests between Kotlin (`linkrpc-core`) and
 * the TypeScript (`@hediet/linkrpc`) runtime over stdio NDJSON.
 */
class TypeScriptInteropTest {

    private fun findRepoRoot(): File {
        var dir = File(System.getProperty("user.dir")).canonicalFile
        repeat(5) {
            if (File(dir, "typescript/packages/linkrpc/dist/index.js").isFile) return dir
            dir = dir.parentFile ?: return@repeat
        }
        error("Could not find built typescript/packages/linkrpc/dist/index.js")
    }

    @Test
    fun bidirectionalRpcReflectionStreamingAndSigningAgainstTypeScript() = runBlocking {
        val repoRoot = runCatching { findRepoRoot() }.getOrNull()
        assumeTrue(repoRoot != null, "TypeScript @hediet/linkrpc dist not built; skipping TS interop test")

        val peerScript = File(
            repoRoot!!,
            "kotlin/linkrpc-interop/src/test/resources/ts-interop-peer.mjs"
        )
        assertTrue(peerScript.isFile, "Missing TS peer script: $peerScript")

        val transport = StdioTransport.spawn(
            command = listOf("node", peerScript.absolutePath, repoRoot.absolutePath),
            workingDirectory = repoRoot,
        )
        val kp = Ed25519KeyPair.fromNumericSeed(42)
        val channel = SigningRpcChannel(JsonRpcChannel(transport), kp)
        val conn = LinkRpcConnection(channel).enableReflection()

        // Register a Kotlin callback interface that TypeScript will call back into!
        val kotlinCallbackDef = InterfaceDefinition(
            InterfaceSchema(
                id = "test.kotlin.callback",
                methods = mapOf(
                    "double" to MethodSchema(
                        params = JsonPrimitive(true),
                        result = JsonPrimitive(true),
                    )
                ),
            )
        )
        conn.register(kotlinCallbackDef, interfaceHandler {
            request("double") { params, _ ->
                val v = params["value"]!!.jsonPrimitive.int
                buildJsonObject { put("doubled", v * 2) }
            }
        })

        try {
            withTimeout(15_000) {
                // 1. Kotlin -> TypeScript signed RPC call (additive-envelope invariant!)
                val echoRes = conn.call(
                    interfaceId = "test.ts.interop",
                    member = "echo",
                    params = buildJsonObject { put("text", "hello-from-kotlin") },
                ).jsonObject
                assertEquals("hello-from-kotlin", echoRes["echoed"]?.jsonPrimitive?.content)
                assertEquals("typescript", echoRes["from"]?.jsonPrimitive?.content)

                // 2. Reflection: Kotlin queries TypeScript's hubrpc.directory::list & hubrpc.schemas::get
                val listings = conn.listDirectory()
                val tsEntry = listings.firstOrNull { it.interfaceId == "test.ts.interop" }
                assertTrue(tsEntry != null, "Expected test.ts.interop in TS directory: $listings")

                val tsSchema = conn.fetchSchema("test.ts.interop", tsEntry!!.interfaceHash)
                assertEquals("test.ts.interop", tsSchema.id)
                assertEquals(
                    tsEntry.interfaceHash,
                    tsSchema.computeHash(),
                    "Kotlin and TypeScript must compute identical interfaceHash for TS-authored schema!"
                )

                // Verify Kotlin & TypeScript agree on reflection directory & defaults hashes
                val tsDirEntry = listings.first { it.interfaceId == ReflectionInterfaces.DIRECTORY_ID }
                assertEquals(ReflectionInterfaces.directoryDefinition.hash, tsDirEntry.interfaceHash)
                val tsDefaultsEntry = listings.first { it.interfaceId == ReflectionInterfaces.DEFAULTS_ID }
                assertEquals(ReflectionInterfaces.defaultsDefinition.hash, tsDefaultsEntry.interfaceHash)

                // 3. Bidirectional: Kotlin calls TS -> TS calls back into Kotlin -> returns to Kotlin
                val cbRes = conn.call(
                    interfaceId = "test.ts.interop",
                    member = "callBackToKotlin",
                    params = buildJsonObject { put("value", 21) },
                ).jsonObject
                assertEquals(42, cbRes["doubled"]?.jsonPrimitive?.int)

                // 4. Bidirectional streaming between Kotlin and TypeScript ($stream::send)
                val streamCall = conn.callStream(
                    interfaceId = "test.ts.interop",
                    member = "streamEcho",
                    params = buildJsonObject { put("prefix", "kt") },
                )
                streamCall.send(buildJsonObject { put("item", "one") })
                assertEquals("kt:one", streamCall.incoming.receive().jsonObject["out"]?.jsonPrimitive?.content)

                streamCall.send(buildJsonObject { put("item", "two") })
                assertEquals("kt:two", streamCall.incoming.receive().jsonObject["out"]?.jsonPrimitive?.content)

                val streamResult = streamCall.result.await().jsonObject
                assertEquals(2, streamResult["count"]?.jsonPrimitive?.int)
            }
        } finally {
            conn.close()
        }
    }
}
