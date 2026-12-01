package io.linkrpc.identity

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64

/**
 * RFC 4648 §5 unpadded base64url encoding/decoding (built into Java 11+ and Android API 26+).
 */
object Base64Url {
    private val encoder: Base64.Encoder = Base64.getUrlEncoder().withoutPadding()
    private val decoder: Base64.Decoder = Base64.getUrlDecoder()

    @JvmStatic
    fun encode(bytes: ByteArray): String = encoder.encodeToString(bytes)

    @JvmStatic
    fun decodeOrNull(encoded: String): ByteArray? {
        if (encoded.isEmpty() || '=' in encoded) return null
        return try {
            val decoded = decoder.decode(encoded)
            // Enforce canonical base64url (no non-canonical trailing bits or stray chars)
            if (encoder.encodeToString(decoded) == encoded) decoded else null
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    @JvmStatic
    fun decode(encoded: String): ByteArray =
        decodeOrNull(encoded) ?: throw IllegalArgumentException("Invalid base64url string")
}

/**
 * A v1 inline KeyId: `"key:" + base64url(ed25519PublicKey32)` (spec ch. 06 §1).
 */
data class KeyId(val value: String) {
    fun publicKeyBytesOrNull(): ByteArray? {
        if (!value.startsWith(PREFIX)) return null
        val bytes = Base64Url.decodeOrNull(value.substring(PREFIX.length)) ?: return null
        return if (bytes.size == 32) bytes else null
    }

    override fun toString(): String = value

    companion object {
        const val PREFIX: String = "key:"

        @JvmStatic
        fun fromPublicKey(publicKey: ByteArray): KeyId {
            require(publicKey.size == 32) { "Ed25519 public key must be 32 bytes" }
            return KeyId(PREFIX + Base64Url.encode(publicKey))
        }
    }
}

/**
 * A v1 PrincipalId: `"id:" + genesisKeyId` (spec ch. 06 §3).
 */
data class PrincipalId(val value: String) {
    fun keyIdOrNull(): KeyId? {
        if (!value.startsWith(PREFIX)) return null
        val kid = KeyId(value.substring(PREFIX.length))
        return if (kid.publicKeyBytesOrNull() != null) kid else null
    }

    override fun toString(): String = value

    companion object {
        const val PREFIX: String = "id:"

        @JvmStatic
        fun fromKeyId(keyId: KeyId): PrincipalId = PrincipalId(PREFIX + keyId.value)

        @JvmStatic
        fun fromPublicKey(publicKey: ByteArray): PrincipalId = fromKeyId(KeyId.fromPublicKey(publicKey))
    }
}

/**
 * Pluggable public key verifier (spec ch. 06 §1).
 */
interface PublicKey {
    fun verify(data: ByteArray, signature: ByteArray): Boolean
}

/**
 * Pluggable signing key pair (spec ch. 06 §1).
 *
 * Implementations may hold keys in memory ([Ed25519KeyPair]) or delegate to Android Keystore,
 * HSMs, or remote signing services without exporting private key material.
 */
interface KeyPair : PublicKey {
    val keyId: KeyId
    val principalId: PrincipalId get() = PrincipalId.fromKeyId(keyId)
    fun sign(data: ByteArray): ByteArray
}

/**
 * Ed25519 [PublicKey] backed by the built-in zero-dependency RFC 8032 implementation.
 */
class Ed25519PublicKey(publicKeyBytes: ByteArray) : PublicKey {
    private val keyBytes: ByteArray = publicKeyBytes.copyOf().also {
        require(it.size == 32) { "Ed25519 public key must be 32 bytes" }
    }

    val keyId: KeyId = KeyId.fromPublicKey(keyBytes)
    val principalId: PrincipalId = PrincipalId.fromKeyId(keyId)

    fun encodedBytes(): ByteArray = keyBytes.copyOf()

    override fun verify(data: ByteArray, signature: ByteArray): Boolean =
        Ed25519.verify(keyBytes, data, signature)
}

/**
 * Wire-compatible JSON representation of an [Ed25519KeyPair], matching TypeScript and Rust.
 */
data class SerializedKeypair @JvmOverloads constructor(
    val privateKey: String,
    val publicKey: String,
    val id: String? = null,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("privateKey", privateKey)
        put("publicKey", publicKey)
        id?.let { put("id", it) }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): SerializedKeypair = SerializedKeypair(
            privateKey = obj.getValue("privateKey").jsonPrimitive.content,
            publicKey = obj.getValue("publicKey").jsonPrimitive.content,
            id = obj["id"]?.jsonPrimitive?.takeIf { it.isString }?.content,
        )
    }
}

/**
 * In-memory Ed25519 [KeyPair] using the zero-dependency pure-Kotlin RFC 8032 implementation.
 */
class Ed25519KeyPair private constructor(
    private val seed: ByteArray,
    private val publicKeyBytes: ByteArray,
) : KeyPair {
    override val keyId: KeyId = KeyId.fromPublicKey(publicKeyBytes)
    override val principalId: PrincipalId = PrincipalId.fromKeyId(keyId)

    fun privateKeyBytes(): ByteArray = seed.copyOf()
    fun publicKeyBytes(): ByteArray = publicKeyBytes.copyOf()

    override fun sign(data: ByteArray): ByteArray = Ed25519.sign(seed, publicKeyBytes, data)

    override fun verify(data: ByteArray, signature: ByteArray): Boolean =
        Ed25519.verify(publicKeyBytes, data, signature)

    fun toJson(): SerializedKeypair = SerializedKeypair(
        privateKey = Base64Url.encode(seed),
        publicKey = Base64Url.encode(publicKeyBytes),
    )

    companion object {
        @JvmStatic
        fun generate(): Ed25519KeyPair = fromSeed(Ed25519.generateSeed())

        @JvmStatic
        fun fromSeed(seed: ByteArray): Ed25519KeyPair {
            require(seed.size == 32) { "Ed25519 seed must be 32 bytes" }
            val copy = seed.copyOf()
            val pub = Ed25519.derivePublicKey(copy)
            return Ed25519KeyPair(copy, pub)
        }

        /**
         * Deterministically derives a test key pair matching TypeScript's
         * `createSeededSigningIdentity({ seed })` and Rust's `from_numeric_seed(seed)`:
         * `sha256("linkrpc.seed.ed25519:<seed>")`. For tests/fixtures only.
         */
        @JvmStatic
        fun fromNumericSeed(seed: Long): Ed25519KeyPair {
            val digest = MessageDigest.getInstance("SHA-256")
                .digest("linkrpc.seed.ed25519:$seed".toByteArray(StandardCharsets.UTF_8))
            return fromSeed(digest)
        }

        @JvmStatic
        fun fromJson(serialized: SerializedKeypair): Ed25519KeyPair {
            val priv = Base64Url.decode(serialized.privateKey)
            val kp = fromSeed(priv)
            val expectedPub = Base64Url.decode(serialized.publicKey)
            require(kp.publicKeyBytes.contentEquals(expectedPub)) {
                "Serialized publicKey does not match key derived from privateKey"
            }
            return kp
        }
    }
}

/**
 * Resolves a v1 inline `key:` [KeyId] against a claimed [PrincipalId] (fail-closed, spec ch. 06 §3).
 */
fun resolvePrincipalKey(principalId: PrincipalId, keyId: KeyId): PublicKey? {
    if (!keyId.value.startsWith(KeyId.PREFIX)) return null
    if (PrincipalId.PREFIX + keyId.value != principalId.value) return null
    val pubBytes = keyId.publicKeyBytesOrNull() ?: return null
    return Ed25519PublicKey(pubBytes)
}
