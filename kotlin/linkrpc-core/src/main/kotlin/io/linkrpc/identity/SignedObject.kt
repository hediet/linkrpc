package io.linkrpc.identity

import io.linkrpc.protocol.Jcs
import io.linkrpc.protocol.ReservedKeys
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.security.MessageDigest

/**
 * One domain entry inside `$hubrpcSignature` (spec ch. 06 §2.1).
 */
data class SignatureEntry(
    val keyId: KeyId,
    val sig: String,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("keyId", keyId.value)
        put("sig", sig)
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): SignatureEntry? {
            val kid = (obj["keyId"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
            val sig = (obj["sig"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
            return SignatureEntry(KeyId(kid), sig)
        }
    }
}

/**
 * Result of verifying a signed object's signature (spec ch. 06 §2.2).
 */
sealed class VerifyResult {
    data class Valid(val key: PublicKey) : VerifyResult()
    data object Invalid : VerifyResult()

    val isValid: Boolean get() = this is Valid
}

/**
 * The LinkRPC signed-object standard (spec ch. 06 §2).
 *
 * Signing input is `Jcs.canonicalizeBytes({ "hubrpc-sig/v1/<domain>": stripSignatureAndUnsigned(obj) })`.
 */
object SignedObject {
    const val SIG_SUITE_PREFIX: String = "hubrpc-sig/v1/"

    /**
     * Strips `$hubrpcSignature` and `$hubrpcUnsigned` from [obj], returning the signed data.
     */
    @JvmStatic
    fun getData(obj: JsonObject): JsonObject = ReservedKeys.stripSignatureAndUnsigned(obj)

    /**
     * Returns `$hubrpcUnsigned` if present as a JSON object, or null.
     */
    @JvmStatic
    fun getUnsignedData(obj: JsonObject): JsonObject? = obj[ReservedKeys.UNSIGNED] as? JsonObject

    /**
     * Exact UTF-8 bytes committed to by a signature in [domain].
     */
    @JvmStatic
    fun signingInput(domain: String, obj: JsonObject): ByteArray {
        val wrapped = JsonObject(mapOf("$SIG_SUITE_PREFIX$domain" to getData(obj)))
        return Jcs.canonicalizeBytes(wrapped)
    }

    /**
     * Content hash of a signed object: `base64url(sha256(signingInput(domain, obj)))` (spec ch. 07 §1).
     */
    @JvmStatic
    fun signedHash(domain: String, obj: JsonObject): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(signingInput(domain, obj))
        return Base64Url.encode(digest)
    }

    /**
     * Signs [obj] in [domain] using [signingKey], adding/updating `$hubrpcSignature[domain]`
     * while preserving sibling domain signatures and `$hubrpcUnsigned`.
     */
    @JvmStatic
    @JvmOverloads
    fun sign(
        domain: String,
        signingKey: KeyPair,
        obj: JsonObject,
        unsignedData: JsonObject? = getUnsignedData(obj),
    ): JsonObject {
        val sigBytes = signingKey.sign(signingInput(domain, obj))
        val entry = SignatureEntry(signingKey.keyId, Base64Url.encode(sigBytes))

        val out = LinkedHashMap(getData(obj))
        if (unsignedData != null) {
            out[ReservedKeys.UNSIGNED] = unsignedData
        }
        val existingSigs = (obj[ReservedKeys.SIGNATURE] as? JsonObject) ?: JsonObject(emptyMap())
        val newSigs = LinkedHashMap<String, JsonElement>(existingSigs)
        newSigs[domain] = entry.toJsonObject()
        out[ReservedKeys.SIGNATURE] = JsonObject(newSigs)
        return JsonObject(out)
    }

    /**
     * Reads the [SignatureEntry] for [domain] from `$hubrpcSignature`, or returns null.
     */
    @JvmStatic
    fun readSignature(obj: JsonObject, domain: String): SignatureEntry? {
        val sigMap = obj[ReservedKeys.SIGNATURE] as? JsonObject ?: return null
        val entryObj = sigMap[domain] as? JsonObject ?: return null
        return SignatureEntry.fromJsonObject(entryObj)
    }

    /**
     * Verifies [signedObject]'s [domain] signature using [resolveKey] (spec ch. 06 §2.2).
     */
    @JvmStatic
    fun verify(
        signedObject: JsonObject,
        domain: String,
        resolveKey: (JsonObject, KeyId) -> PublicKey?,
    ): VerifyResult {
        val entry = readSignature(signedObject, domain) ?: return VerifyResult.Invalid
        val key = resolveKey(signedObject, entry.keyId) ?: return VerifyResult.Invalid
        val sigBytes = Base64Url.decodeOrNull(entry.sig) ?: return VerifyResult.Invalid
        val valid = key.verify(signingInput(domain, signedObject), sigBytes)
        return if (valid) VerifyResult.Valid(key) else VerifyResult.Invalid
    }

    /**
     * Principal-aware signature verification (spec ch. 06 §3).
     */
    @JvmStatic
    @JvmOverloads
    fun verifyWithPrincipal(
        signedObject: JsonObject,
        domain: String,
        principalId: PrincipalId,
        resolver: (JsonObject, PrincipalId, KeyId) -> PublicKey? = { _, p, k -> resolvePrincipalKey(p, k) },
    ): VerifyResult = verify(signedObject, domain) { obj, keyId -> resolver(obj, principalId, keyId) }
}
