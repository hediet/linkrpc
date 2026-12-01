package io.linkrpc.interop

import io.linkrpc.connection.InterfaceDefinition
import io.linkrpc.connection.LinkRpcConnection
import io.linkrpc.connection.ReflectionInterfaces
import io.linkrpc.connection.RegisterOptions
import io.linkrpc.connection.RegistrationException
import io.linkrpc.connection.RpcCallError
import io.linkrpc.connection.RpcException
import io.linkrpc.connection.interfaceHandler
import io.linkrpc.connection.JsonRpcChannel
import io.linkrpc.identity.Base64Url
import io.linkrpc.identity.Capability
import io.linkrpc.identity.CapabilityEvaluator
import io.linkrpc.identity.CapabilityGate
import io.linkrpc.identity.Ed25519KeyPair
import io.linkrpc.identity.PrincipalId
import io.linkrpc.identity.SignedCapability
import io.linkrpc.identity.SignedObject
import io.linkrpc.identity.SignedRpcEnvelope
import io.linkrpc.identity.VerifyRpcCallResult
import io.linkrpc.protocol.EndpointCommand
import io.linkrpc.protocol.EndpointError
import io.linkrpc.protocol.ErrorCodes
import io.linkrpc.protocol.Jcs
import io.linkrpc.protocol.JsonRpcMessage
import io.linkrpc.protocol.LinkRpcJson
import io.linkrpc.protocol.ParsedMethodName
import io.linkrpc.protocol.ResolvedEndpoint
import io.linkrpc.protocol.formatEndpointUri
import io.linkrpc.protocol.formatMethodName
import io.linkrpc.protocol.isHubEndpoint
import io.linkrpc.protocol.isValidBarePrefix
import io.linkrpc.protocol.parseEndpointUri
import io.linkrpc.protocol.parseMethodName
import io.linkrpc.schema.InterfaceHash
import io.linkrpc.schema.InterfaceSchema
import io.linkrpc.schema.MethodSchema
import io.linkrpc.schema.SchemaNormalizer
import io.linkrpc.transport.InMemoryTransport
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File
import java.nio.charset.StandardCharsets

/**
 * Conformance test suite verifying byte-for-byte parity with all 11 vector files in
 * `conformance/vectors/`.
 */
class ConformanceVectorsTest {

    private fun vectorsDir(): File {
        var dir = File(System.getProperty("user.dir")).canonicalFile
        repeat(5) {
            val candidate = File(dir, "conformance/vectors")
            if (candidate.isDirectory) return candidate
            dir = dir.parentFile ?: return@repeat
        }
        error("Could not locate conformance/vectors directory from ${System.getProperty("user.dir")}")
    }

    private fun loadVector(name: String): JsonElement {
        val file = File(vectorsDir(), name)
        return LinkRpcJson.parseToJsonElement(file.readText(StandardCharsets.UTF_8))
    }

    @Test
    fun jcsMatchesReferenceVectors() {
        val cases = loadVector("jcs.json").jsonArray
        assertTrue(cases.isNotEmpty())
        for (entry in cases) {
            val obj = entry.jsonObject
            val value = obj.getValue("value")
            val expected = obj.getValue("canonical").jsonPrimitive.content
            val actual = Jcs.canonicalize(value)
            assertEquals(expected, actual, "JCS mismatch for value: $value")
        }
    }

    @Test
    fun methodNameMatchesReferenceVectors() {
        val cases = loadVector("method_name.json").jsonArray
        for (entry in cases) {
            val obj = entry.jsonObject
            val input = obj.getValue("input").jsonPrimitive.content
            val expected = obj.getValue("expected")
            val parsed = parseMethodName(input)
            if (expected is JsonNull) {
                assertNull(parsed, "Expected malformed method for '$input'")
                continue
            }
            assertNotNull(parsed, "Expected valid parse for '$input'")
            val expObj = expected.jsonObject
            val actualObj = when (parsed!!) {
                is ParsedMethodName.Bare -> buildJsonObject {
                    put("kind", "bare")
                    put("member", parsed.member)
                }
                is ParsedMethodName.Interface -> buildJsonObject {
                    put("kind", "interface")
                    put("interfaceId", parsed.interfaceId)
                    put("member", parsed.member)
                }
                is ParsedMethodName.Full -> buildJsonObject {
                    put("kind", "full")
                    put("serviceId", parsed.serviceId)
                    put("interfaceId", parsed.interfaceId)
                    put("member", parsed.member)
                }
            }
            assertEquals(expObj, actualObj, "ParsedMethodName mismatch for '$input'")
            assertEquals(input, formatMethodName(parsed), "Round-trip format mismatch for '$input'")
        }
    }

    @Test
    fun framingRoundTripsReferenceVectors() {
        val cases = loadVector("framing.json").jsonArray
        for (entry in cases) {
            val value = entry.jsonObject.getValue("value").jsonObject
            val msg = JsonRpcMessage.fromJsonElement(value)
            assertEquals(value, msg.toJsonObject(), "Framing round-trip mismatch for $value")
        }
    }

    @Test
    fun normalizeMatchesReferenceVectors() {
        val cases = loadVector("normalize.json").jsonArray
        for (entry in cases) {
            val obj = entry.jsonObject
            val name = obj.getValue("name").jsonPrimitive.content
            val raw = obj.getValue("raw")
            val expected = obj.getValue("normalized")
            val actual = SchemaNormalizer.normalize(raw)
            assertEquals(expected, actual, "Schema normalization mismatch for '$name'")
        }
    }

    @Test
    fun interfaceHashMatchesReferenceVectors() {
        val cases = loadVector("interface_hash.json").jsonArray
        val byName = HashMap<String, JsonObject>()
        for (entry in cases) {
            val obj = entry.jsonObject
            val name = obj.getValue("name").jsonPrimitive.content
            byName[name] = obj
            val schema = obj.getValue("schema")
            val expected = obj.getValue("hash").jsonPrimitive.content
            val actual = InterfaceHash.compute(schema)
            assertEquals(expected, actual, "Interface hash mismatch for '$name'")
        }
        val rich = byName.getValue("rich-extensions").getValue("schema")
        val stripped = byName.getValue("rich-extensions-stripped").getValue("schema")
        assertEquals(InterfaceHash.compute(rich), InterfaceHash.compute(stripped))
    }

    @Test
    fun pizzaInterfaceMatchesReferenceVector() {
        val vector = loadVector("pizza_interface.json").jsonObject
        val expectedHash = vector.getValue("hash").jsonPrimitive.content
        val schemaJson = vector.getValue("schema").jsonObject
        assertEquals(expectedHash, InterfaceHash.compute(schemaJson))

        val parsed = InterfaceSchema.fromJsonObject(schemaJson)
        assertEquals(vector.getValue("id").jsonPrimitive.content, parsed.id)
        assertEquals(expectedHash, parsed.computeHash())
        SchemaNormalizer.validateReferences(parsed)
    }

    @Test
    fun reflectionDefaultsMatchesReferenceVector() {
        val vector = loadVector("reflection_defaults.json").jsonObject
        val expectedHash = vector.getValue("hash").jsonPrimitive.content
        val expectedSchema = vector.getValue("schema").jsonObject

        assertEquals(expectedHash, InterfaceHash.compute(expectedSchema))
        assertEquals(expectedHash, ReflectionInterfaces.defaultsDefinition.hash)
        assertEquals(expectedHash, ReflectionInterfaces.defaultsSchema.computeHash())
    }

    @Test
    fun reflectionDirectoryMatchesReferenceVector() {
        val vector = loadVector("reflection_directory.json").jsonObject
        val expectedHash = vector.getValue("hash").jsonPrimitive.content
        val expectedSchema = vector.getValue("schema").jsonObject

        assertEquals(expectedHash, InterfaceHash.compute(expectedSchema))
        assertEquals(expectedHash, ReflectionInterfaces.directoryDefinition.hash)
        assertEquals(expectedHash, ReflectionInterfaces.directorySchema.computeHash())
    }

    @Test
    fun bareBindingsMatchesReferenceVector() = runBlocking {
        val vector = loadVector("bare_bindings.json").jsonObject

        // 1. Invalid prefixes must be rejected
        for (invalid in vector.getValue("invalidPrefixes").jsonArray) {
            val prefix = invalid.jsonPrimitive.content
            assertFalse(isValidBarePrefix(prefix), "Expected invalid bare prefix: '$prefix'")
        }

        // 2. Dispatch cases
        for (caseElem in vector.getValue("cases").jsonArray) {
            val caseObj = caseElem.jsonObject
            val name = caseObj.getValue("name").jsonPrimitive.content
            val method = caseObj.getValue("method").jsonPrimitive.content
            val expected = caseObj.getValue("expected").jsonObject

            val (tServer, tClient) = InMemoryTransport.createPair()
            val server = LinkRpcConnection(JsonRpcChannel(tServer))
            val client = LinkRpcConnection(JsonRpcChannel(tClient))

            try {
                for (bElem in caseObj.getValue("bindings").jsonArray) {
                    val b = bElem.jsonObject
                    val prefix = b.getValue("prefix").jsonPrimitive.content
                    val ifaceId = b.getValue("interfaceId").jsonPrimitive.content
                    val serviceId = b["serviceId"]?.jsonPrimitive?.takeIf { it.isString }?.content
                    val members = b.getValue("members").jsonArray.map { it.jsonPrimitive.content }

                    val schema = InterfaceSchema(
                        id = ifaceId,
                        methods = members.associateWith { MethodSchema(result = JsonPrimitive(true)) },
                    )
                    val handler = interfaceHandler {
                        for (m in members) {
                            request(m) { _, _ ->
                                buildJsonObject {
                                    put("interfaceId", ifaceId)
                                    serviceId?.let { put("serviceId", it) }
                                    put("member", m)
                                }
                            }
                        }
                    }
                    server.register(
                        InterfaceDefinition(schema),
                        handler,
                        RegisterOptions(serviceId = serviceId, barePrefix = prefix),
                    )
                }

                if ("error" in expected) {
                    val ex = assertThrows(RpcException::class.java) {
                        runBlocking { client.callBare(method, JsonObject(emptyMap())) }
                    }
                    val remote = ex.callError as RpcCallError.Remote
                    assertEquals(ErrorCodes.METHOD_NOT_FOUND, remote.error.code, "Case '$name'")
                } else {
                    val result = client.callBare(method, JsonObject(emptyMap())).jsonObject
                    assertEquals(expected, result, "Bare binding dispatch mismatch for case '$name'")
                }
            } finally {
                client.close()
                server.close()
            }
        }
    }

    @Test
    fun endpointUriMatchesReferenceVectors() {
        val vector = loadVector("endpoint.json").jsonObject

        // Parse cases
        for (entry in vector.getValue("parse").jsonArray) {
            val obj = entry.jsonObject
            val input = obj.getValue("input").jsonPrimitive.content
            if ("error" in obj) {
                val expectedErr = obj.getValue("error").jsonPrimitive.content
                val actualErr = assertThrows(EndpointError::class.java) {
                    parseEndpointUri(input)
                }
                assertEquals(expectedErr, actualErr.message, "Endpoint parse error mismatch for '$input'")
            } else {
                val expected = obj.getValue("result").jsonObject
                val parsed = parseEndpointUri(input)
                assertEquals(expected, endpointToJson(parsed), "Endpoint parse mismatch for '$input'")
            }
        }

        // Format cases
        for (entry in vector.getValue("format").jsonArray) {
            val obj = entry.jsonObject
            val spec = endpointFromJson(obj.getValue("spec").jsonObject)
            val reveal = (obj["options"] as? JsonObject)?.get("revealToken")?.jsonPrimitive?.boolean ?: false
            val expected = obj.getValue("formatted").jsonPrimitive.content
            assertEquals(expected, formatEndpointUri(spec, revealToken = reveal), "Endpoint format mismatch for $spec")
        }

        // isHubEndpoint cases (if present)
        vector["isHubEndpoint"]?.jsonArray?.forEach { entry ->
            val obj = entry.jsonObject
            val spec = endpointFromJson(obj.getValue("spec").jsonObject)
            val expected = obj.getValue("expected").jsonPrimitive.boolean
            assertEquals(expected, isHubEndpoint(spec), "isHubEndpoint mismatch for $spec")
        }
    }

    @Test
    fun signedEnvelopeMatchesReferenceVectors() {
        val vectors = loadVector("signed_envelope.json").jsonObject

        // 1. Seeded Ed25519 identities
        for (entry in vectors.getValue("identities").jsonArray) {
            val obj = entry.jsonObject
            val seed = obj.getValue("seed").jsonPrimitive.long
            val kp = Ed25519KeyPair.fromNumericSeed(seed)
            val json = kp.toJson()
            assertEquals(obj.getValue("privateKey").jsonPrimitive.content, json.privateKey, "seed=$seed privateKey")
            assertEquals(obj.getValue("publicKey").jsonPrimitive.content, json.publicKey, "seed=$seed publicKey")
            assertEquals(obj.getValue("keyId").jsonPrimitive.content, kp.keyId.value, "seed=$seed keyId")
            assertEquals(obj.getValue("principal").jsonPrimitive.content, kp.principalId.value, "seed=$seed principal")

            val restored = Ed25519KeyPair.fromJson(json)
            assertEquals(kp.principalId, restored.principalId)
        }

        // 2. Signed objects (JCS signingInput, signedHash, Ed25519 signature, verification)
        for (entry in vectors.getValue("signedObjects").jsonArray) {
            val obj = entry.jsonObject
            val name = obj.getValue("name").jsonPrimitive.content
            val seed = obj.getValue("seed").jsonPrimitive.long
            val domain = obj.getValue("domain").jsonPrimitive.content
            val rawObj = obj.getValue("object").jsonObject
            val kp = Ed25519KeyPair.fromNumericSeed(seed)

            val signingInput = String(SignedObject.signingInput(domain, rawObj), StandardCharsets.UTF_8)
            assertEquals(obj.getValue("signingInput").jsonPrimitive.content, signingInput, "signingInput for $name")

            val hash = SignedObject.signedHash(domain, rawObj)
            assertEquals(obj.getValue("signedHash").jsonPrimitive.content, hash, "signedHash for $name")

            val signed = SignedObject.sign(domain, kp, rawObj)
            assertEquals(obj.getValue("signed").jsonObject, signed, "signed object for $name")

            assertTrue(SignedObject.verifyWithPrincipal(signed, domain, kp.principalId).isValid)
            assertTrue(SignedObject.verifyWithPrincipal(obj.getValue("signed").jsonObject, domain, kp.principalId).isValid)
            assertFalse(SignedObject.verifyWithPrincipal(signed, "wrong", kp.principalId).isValid)
        }

        // 3. Signed RPC calls
        for (entry in vectors.getValue("signedCalls").jsonArray) {
            val obj = entry.jsonObject
            val name = obj.getValue("name").jsonPrimitive.content
            val seed = obj.getValue("seed").jsonPrimitive.long
            val method = obj.getValue("method").jsonPrimitive.content
            val paramsOmitted = obj.getValue("paramsOmitted").jsonPrimitive.boolean
            val params = if (paramsOmitted) null else obj.getValue("params").jsonObject
            val nowMs = obj.getValue("nowMs").jsonPrimitive.long
            val nonce = Base64Url.decode(obj.getValue("nonceB64").jsonPrimitive.content)
            val interfaceHash = (obj["interfaceHash"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            val kp = Ed25519KeyPair.fromNumericSeed(seed)

            val signed = SignedRpcEnvelope.signRpcCall(
                keyPair = kp,
                method = method,
                params = params,
                nowMs = nowMs,
                nonce = nonce,
                interfaceHash = interfaceHash,
            )
            assertEquals(obj.getValue("callMeta").jsonObject, signed.callMeta.toJsonObject(), "callMeta for $name")
            assertEquals(obj.getValue("callHash").jsonPrimitive.content, signed.callHash, "callHash for $name")
            assertEquals(obj.getValue("wireParams").jsonObject, signed.wireParams, "wireParams for $name")
        }

        // 4. Signed capabilities
        for (entry in vectors.getValue("capabilities").jsonArray) {
            val obj = entry.jsonObject
            val name = obj.getValue("name").jsonPrimitive.content
            val seed = obj.getValue("seed").jsonPrimitive.long
            val kp = Ed25519KeyPair.fromNumericSeed(seed)
            val cap = Capability.fromJsonObject(obj.getValue("unsigned").jsonObject)

            val signed = cap.sign(kp)
            assertEquals(obj.getValue("signed").jsonObject, signed.raw, "signed capability for $name")
            assertEquals(obj.getValue("hash").jsonPrimitive.content, signed.contentHash(), "capability hash for $name")
            assertTrue(signed.verifySignature(), "verifySignature for $name")

            val fromTs = SignedCapability.fromJsonObject(obj.getValue("signed").jsonObject)
            assertEquals(obj.getValue("hash").jsonPrimitive.content, fromTs.contentHash())
            assertTrue(fromTs.verifySignature())
        }

        // 5. verifyRpcCalls verdicts
        for (entry in vectors.getValue("verifyRpcCalls").jsonArray) {
            val obj = entry.jsonObject
            val name = obj.getValue("name").jsonPrimitive.content
            val wireMethod = obj.getValue("wireMethod").jsonPrimitive.content
            val wireParams = obj["wireParams"]
            val nowMs = obj.getValue("nowMs").jsonPrimitive.long
            val maxSkewMs = obj.getValue("maxSkewMs").jsonPrimitive.long
            val requireSigned = obj.getValue("requireSigned").jsonPrimitive.boolean
            val expectedOk = obj.getValue("expectedOk").jsonPrimitive.boolean

            val result = SignedRpcEnvelope.verifyRpcCall(
                wireMethod = wireMethod,
                wireParams = wireParams,
                nowMs = nowMs,
                maxSkewMs = maxSkewMs,
                requireSigned = requireSigned,
            )
            assertEquals(expectedOk, result.isOk, "verifyRpcCall verdict mismatch for '$name': $result")
            if (expectedOk) {
                val expectedSigned = obj.getValue("expectedSigned").jsonPrimitive.boolean
                if (expectedSigned) {
                    val s = result as VerifyRpcCallResult.Signed
                    assertEquals(obj.getValue("expectedSigner").jsonPrimitive.content, s.principal.value, name)
                    assertEquals(obj.getValue("expectedCallHash").jsonPrimitive.content, s.callHash, name)
                    assertEquals(obj.getValue("expectedParams").jsonObject, s.userParams, name)
                } else {
                    val u = result as VerifyRpcCallResult.Unsigned
                    assertEquals(obj.getValue("expectedParams").jsonObject, u.userParams, name)
                }
            }
        }
    }

    private fun endpointToJson(spec: ResolvedEndpoint): JsonObject = when (spec) {
        is ResolvedEndpoint.Socket -> buildJsonObject {
            put("kind", "socket")
            put("path", spec.path)
            spec.token?.let { put("token", it) }
        }
        is ResolvedEndpoint.Ws -> buildJsonObject {
            put("kind", "ws")
            put("url", spec.url)
            spec.token?.let { put("token", it) }
        }
        is ResolvedEndpoint.CmdStdio -> buildJsonObject {
            put("kind", "cmd-stdio")
            put("command", commandToJson(spec.command))
            spec.env?.let { env -> put("env", buildJsonObject { env.forEach { (k, v) -> put(k, v) } }) }
            spec.cwd?.let { put("cwd", it) }
        }
        is ResolvedEndpoint.CmdEnv -> buildJsonObject {
            put("kind", "cmd-env")
            put("command", commandToJson(spec.command))
            spec.provisionSlot?.let { put("provisionSlot", it) }
            spec.env?.let { env -> put("env", buildJsonObject { env.forEach { (k, v) -> put(k, v) } }) }
            spec.cwd?.let { put("cwd", it) }
        }
    }

    private fun commandToJson(cmd: EndpointCommand): JsonObject = when (cmd) {
        is EndpointCommand.Command -> buildJsonObject { put("command", cmd.command) }
        is EndpointCommand.Argv -> buildJsonObject {
            put("argv", kotlinx.serialization.json.JsonArray(cmd.argv.map { JsonPrimitive(it) }))
        }
    }

    private fun endpointFromJson(obj: JsonObject): ResolvedEndpoint {
        val kind = obj.getValue("kind").jsonPrimitive.content
        return when (kind) {
            "socket" -> ResolvedEndpoint.Socket(
                path = obj.getValue("path").jsonPrimitive.content,
                token = obj["token"]?.jsonPrimitive?.takeIf { it.isString }?.content,
            )
            "ws" -> ResolvedEndpoint.Ws(
                url = obj.getValue("url").jsonPrimitive.content,
                token = obj["token"]?.jsonPrimitive?.takeIf { it.isString }?.content,
            )
            "cmd-stdio" -> ResolvedEndpoint.CmdStdio(
                command = commandFromJson(obj.getValue("command").jsonObject),
                env = obj["env"]?.jsonObject?.mapValues { it.value.jsonPrimitive.content },
                cwd = obj["cwd"]?.jsonPrimitive?.takeIf { it.isString }?.content,
            )
            "cmd-env" -> ResolvedEndpoint.CmdEnv(
                command = commandFromJson(obj.getValue("command").jsonObject),
                provisionSlot = obj["provisionSlot"]?.jsonPrimitive?.takeIf { it.isString }?.content,
                env = obj["env"]?.jsonObject?.mapValues { it.value.jsonPrimitive.content },
                cwd = obj["cwd"]?.jsonPrimitive?.takeIf { it.isString }?.content,
            )
            else -> error("Unknown endpoint kind: $kind")
        }
    }

    private fun commandFromJson(obj: JsonObject): EndpointCommand =
        if ("argv" in obj) {
            EndpointCommand.Argv(obj.getValue("argv").jsonArray.map { it.jsonPrimitive.content })
        } else {
            EndpointCommand.Command(obj.getValue("command").jsonPrimitive.content)
        }
}
