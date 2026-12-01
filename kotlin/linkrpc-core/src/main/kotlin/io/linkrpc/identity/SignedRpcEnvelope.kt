package io.linkrpc.identity

import io.linkrpc.protocol.ReservedKeys
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.abs

/**
 * Signed call metadata embedded under `params.$hubrpc` (spec ch. 06 §4).
 */
data class CallMeta @JvmOverloads constructor(
    val method: String,
    val nonce: String,
    val signedAtMs: Long,
    val principal: PrincipalId? = null,
    val interfaceHash: String? = null,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("method", method)
        put("nonce", nonce)
        put("signedAtMs", signedAtMs)
        principal?.let { put("principal", it.value) }
        interfaceHash?.let { put("interfaceHash", it) }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): CallMeta? {
            val method = (obj["method"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
            val nonce = (obj["nonce"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
            val signedAtMs = (obj["signedAtMs"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull ?: return null
            val principal = (obj["principal"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.let { PrincipalId(it) }
            val interfaceHash = (obj["interfaceHash"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            return CallMeta(
                method = method,
                nonce = nonce,
                signedAtMs = signedAtMs,
                principal = principal,
                interfaceHash = interfaceHash,
            )
        }
    }
}

/**
 * Result of signing an RPC call (spec ch. 06 §4).
 */
data class SignedRpcCall(
    val wireParams: JsonObject,
    val callMeta: CallMeta,
    val callHash: String,
)

/**
 * Outcome of verifying an inbound RPC call's signature and freshness (spec ch. 06 §4.1).
 */
sealed class VerifyRpcCallResult {
    data class Signed(
        val principal: PrincipalId,
        val callMeta: CallMeta,
        val callHash: String,
        val userParams: JsonObject,
    ) : VerifyRpcCallResult()

    data class Unsigned(
        val userParams: JsonObject,
    ) : VerifyRpcCallResult()

    data class Rejected(val reason: String) : VerifyRpcCallResult()

    val isOk: Boolean get() = this !is Rejected
}

/**
 * Replay-protection cache enforcing single-use of `(principal, nonce)` within the freshness window.
 */
class NonceReplayCache @JvmOverloads constructor(
    private val ttlMs: Long = SignedRpcEnvelope.DEFAULT_MAX_SKEW_MS * 2,
) {
    private val seen = ConcurrentHashMap<String, Long>()

    /**
     * Records `(principal, nonce)` if not seen before. Returns `true` if fresh, `false` on replay.
     */
    @JvmOverloads
    fun checkAndRecord(principal: PrincipalId, nonce: String, nowMs: Long = System.currentTimeMillis()): Boolean {
        pruneExpired(nowMs)
        val key = "${principal.value}:$nonce"
        return seen.putIfAbsent(key, nowMs + ttlMs) == null
    }

    private fun pruneExpired(nowMs: Long) {
        if (seen.size < 256) return
        val iter = seen.entries.iterator()
        while (iter.hasNext()) {
            if (iter.next().value < nowMs) iter.remove()
        }
    }
}

/**
 * Signs and verifies LinkRPC call envelopes (spec ch. 06 §4).
 */
object SignedRpcEnvelope {
    const val CALL_DOMAIN: String = "call"
    const val DEFAULT_MAX_SKEW_MS: Long = 300_000L

    private val random = SecureRandom()

    @JvmStatic
    fun randomNonceBytes(): ByteArray = ByteArray(16).also { random.nextBytes(it) }

    /**
     * Signs a single RPC call with [keyPair], embedding `$hubrpc` and `$hubrpcSignature.call`.
     */
    @JvmStatic
    @JvmOverloads
    fun signRpcCall(
        keyPair: KeyPair,
        method: String,
        params: JsonObject? = null,
        nowMs: Long = System.currentTimeMillis(),
        nonce: ByteArray = randomNonceBytes(),
        interfaceHash: String? = null,
    ): SignedRpcCall {
        val base = LinkedHashMap<String, JsonElement>()
        if (params != null) {
            base.putAll(params)
        }
        val callMeta = CallMeta(
            method = method,
            nonce = Base64Url.encode(nonce),
            signedAtMs = nowMs,
            principal = keyPair.principalId,
            interfaceHash = interfaceHash,
        )
        base[ReservedKeys.META] = callMeta.toJsonObject()
        val signedObj = JsonObject(base)
        val callHash = SignedObject.signedHash(CALL_DOMAIN, signedObj)
        val wireParams = SignedObject.sign(CALL_DOMAIN, keyPair, signedObj)
        return SignedRpcCall(wireParams = wireParams, callMeta = callMeta, callHash = callHash)
    }

    /**
     * Attaches [capabilities] under `$hubrpcUnsigned.capabilities` without mutating or
     * invalidating the call signature (spec ch. 07 §2).
     */
    @JvmStatic
    fun attachCapabilities(
        wireParams: JsonObject,
        capabilities: List<SignedCapability>,
    ): JsonObject {
        if (capabilities.isEmpty()) return wireParams
        val out = LinkedHashMap(wireParams)
        val existingUnsigned = (out[ReservedKeys.UNSIGNED] as? JsonObject) ?: JsonObject(emptyMap())
        val newUnsigned = LinkedHashMap(existingUnsigned)
        newUnsigned["capabilities"] = buildJsonArray {
            capabilities.forEach { add(it.raw) }
        }
        out[ReservedKeys.UNSIGNED] = JsonObject(newUnsigned)
        return JsonObject(out)
    }

    /**
     * Verifies an inbound RPC call's signature, method binding, freshness window, and optional nonce replay.
     */
    @JvmStatic
    @JvmOverloads
    fun verifyRpcCall(
        wireMethod: String,
        wireParams: JsonElement?,
        nowMs: Long = System.currentTimeMillis(),
        maxSkewMs: Long = DEFAULT_MAX_SKEW_MS,
        requireSigned: Boolean = true,
        nonceCache: NonceReplayCache? = null,
    ): VerifyRpcCallResult {
        val paramsObj = when (wireParams) {
            null -> JsonObject(emptyMap())
            is JsonObject -> wireParams
            else -> return VerifyRpcCallResult.Rejected("params must be a JSON object")
        }

        val hasSig = SignedObject.readSignature(paramsObj, CALL_DOMAIN) != null
        val metaObj = paramsObj[ReservedKeys.META] as? JsonObject
        val hasPrincipal = metaObj?.get("principal") != null

        if (!hasSig && !hasPrincipal) {
            return if (requireSigned) {
                VerifyRpcCallResult.Rejected("call is unsigned")
            } else {
                VerifyRpcCallResult.Unsigned(ReservedKeys.stripAllReserved(paramsObj))
            }
        }

        if (metaObj == null) {
            return VerifyRpcCallResult.Rejected("missing \$hubrpc metadata")
        }
        val callMeta = CallMeta.fromJsonObject(metaObj)
            ?: return VerifyRpcCallResult.Rejected("malformed \$hubrpc metadata")
        val principal = callMeta.principal
            ?: return VerifyRpcCallResult.Rejected("missing \$hubrpc.principal")
        if (callMeta.method != wireMethod) {
            return VerifyRpcCallResult.Rejected(
                "signed method '${callMeta.method}' does not match wire method '$wireMethod'"
            )
        }
        if (abs(nowMs - callMeta.signedAtMs) > maxSkewMs) {
            return VerifyRpcCallResult.Rejected("call signature outside freshness window")
        }

        val verified = SignedObject.verifyWithPrincipal(paramsObj, CALL_DOMAIN, principal)
        if (!verified.isValid) {
            return VerifyRpcCallResult.Rejected("invalid call signature")
        }

        if (nonceCache != null && !nonceCache.checkAndRecord(principal, callMeta.nonce, nowMs)) {
            return VerifyRpcCallResult.Rejected("replayed nonce")
        }

        val callHash = SignedObject.signedHash(CALL_DOMAIN, paramsObj)
        return VerifyRpcCallResult.Signed(
            principal = principal,
            callMeta = callMeta,
            callHash = callHash,
            userParams = ReservedKeys.stripAllReserved(paramsObj),
        )
    }
}
