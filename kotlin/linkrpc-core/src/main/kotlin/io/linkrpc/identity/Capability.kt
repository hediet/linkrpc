package io.linkrpc.identity

import io.linkrpc.protocol.Jcs
import io.linkrpc.protocol.ParsedMethodName
import io.linkrpc.protocol.ReservedKeys
import io.linkrpc.protocol.parseMethodName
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
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Exact or delimiter-aware prefix pattern used in [TargetPattern] (spec ch. 07 §1.1).
 */
sealed class CapPattern {
    data class Exact(val exact: String) : CapPattern()
    data class Prefix(val prefix: String) : CapPattern()

    fun matches(value: String, delimiter: String): Boolean = when (this) {
        is Exact -> value == exact
        is Prefix -> when {
            prefix.isEmpty() -> true
            delimiter.isEmpty() -> value.startsWith(prefix)
            else -> value == prefix || value.startsWith(prefix + delimiter)
        }
    }

    fun toJsonObject(): JsonObject = when (this) {
        is Exact -> buildJsonObject { put("exact", exact) }
        is Prefix -> buildJsonObject { put("prefix", prefix) }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): CapPattern {
            val exact = (obj["exact"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            if (exact != null) return Exact(exact)
            val prefix = (obj["prefix"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            if (prefix != null) return Prefix(prefix)
            throw IllegalArgumentException("Invalid CapPattern: $obj")
        }
    }
}

/**
 * Parameter matcher inside a [Permission] (spec ch. 07 §1.1).
 */
sealed class ParamMatcher {
    data class Exact(val exact: JsonElement) : ParamMatcher()
    data class EnumValues(val values: List<JsonElement>) : ParamMatcher()
    data class Prefix(val prefix: String) : ParamMatcher()
    data class SubsetOf(val allowed: List<String>) : ParamMatcher()
    data object AnyValue : ParamMatcher()

    fun matches(value: JsonElement): Boolean = when (this) {
        is AnyValue -> true
        is Prefix -> (value as? JsonPrimitive)?.takeIf { it.isString }?.content?.startsWith(prefix) == true
        is SubsetOf -> value is JsonArray && value.all { item ->
            val str = (item as? JsonPrimitive)?.takeIf { it.isString }?.content
            str != null && str in allowed
        }
        is Exact -> Jcs.equals(value, exact)
        is EnumValues -> values.any { option -> Jcs.equals(value, option) }
    }

    fun toJsonObject(): JsonObject = when (this) {
        is Exact -> buildJsonObject { put("exact", exact) }
        is EnumValues -> buildJsonObject { put("enum", JsonArray(values)) }
        is Prefix -> buildJsonObject { put("prefix", prefix) }
        is SubsetOf -> buildJsonObject { put("subsetOf", JsonArray(allowed.map { JsonPrimitive(it) })) }
        is AnyValue -> buildJsonObject { put("any", true) }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): ParamMatcher = when {
            "any" in obj -> AnyValue
            "prefix" in obj -> Prefix(obj.getValue("prefix").jsonPrimitive.content)
            "subsetOf" in obj -> SubsetOf(obj.getValue("subsetOf").jsonArray.map { it.jsonPrimitive.content })
            "exact" in obj -> Exact(obj.getValue("exact"))
            "enum" in obj -> EnumValues(obj.getValue("enum").jsonArray.toList())
            else -> throw IllegalArgumentException("Invalid ParamMatcher: $obj")
        }
    }
}

data class TargetPattern @JvmOverloads constructor(
    val serviceId: CapPattern,
    val interfaceId: CapPattern,
    val members: List<CapPattern>,
    val interfaceHash: String? = null,
) {
    fun matches(target: CallTarget): Boolean =
        serviceId.matches(target.serviceId, "/") &&
            interfaceId.matches(target.interfaceId, ".") &&
            (interfaceHash == null || interfaceHash == target.interfaceHash) &&
            members.any { it.matches(target.member, "") }

    fun toJsonObject(): JsonObject = buildJsonObject {
        put("serviceId", serviceId.toJsonObject())
        put("interfaceId", interfaceId.toJsonObject())
        interfaceHash?.let { put("interfaceHash", it) }
        put("members", buildJsonArray { members.forEach { add(it.toJsonObject()) } })
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): TargetPattern = TargetPattern(
            serviceId = CapPattern.fromJsonObject(obj.getValue("serviceId").jsonObject),
            interfaceId = CapPattern.fromJsonObject(obj.getValue("interfaceId").jsonObject),
            members = obj.getValue("members").jsonArray.map { CapPattern.fromJsonObject(it.jsonObject) },
            interfaceHash = (obj["interfaceHash"] as? JsonPrimitive)?.takeIf { it.isString }?.content,
        )
    }
}

data class CallBind(
    val alg: String = "sha256",
    val payloadHash: String,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("alg", alg)
        put("payloadHash", payloadHash)
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): CallBind = CallBind(
            alg = obj.getValue("alg").jsonPrimitive.content,
            payloadHash = obj.getValue("payloadHash").jsonPrimitive.content,
        )
    }
}

data class Permission @JvmOverloads constructor(
    val target: TargetPattern,
    val canInvoke: Boolean? = null,
    val canDelegate: Boolean? = null,
    val params: Map<String, ParamMatcher>? = null,
    val callBind: CallBind? = null,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("target", target.toJsonObject())
        canInvoke?.let { put("canInvoke", it) }
        canDelegate?.let { put("canDelegate", it) }
        params?.let { map ->
            put("params", buildJsonObject { map.forEach { (k, v) -> put(k, v.toJsonObject()) } })
        }
        callBind?.let { put("callBind", it.toJsonObject()) }
    }

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): Permission = Permission(
            target = TargetPattern.fromJsonObject(obj.getValue("target").jsonObject),
            canInvoke = obj["canInvoke"]?.jsonPrimitive?.booleanOrNull,
            canDelegate = obj["canDelegate"]?.jsonPrimitive?.booleanOrNull,
            params = obj["params"]?.jsonObject?.mapValues { (_, v) -> ParamMatcher.fromJsonObject(v.jsonObject) },
            callBind = obj["callBind"]?.jsonObject?.let { CallBind.fromJsonObject(it) },
        )
    }
}

enum class Ability {
    INVOKE,
    DELEGATE,
}

data class CallTarget @JvmOverloads constructor(
    val serviceId: String,
    val interfaceId: String,
    val member: String,
    val interfaceHash: String? = null,
)

/**
 * Capability layer's normalized view of a verified call (spec ch. 07 §1.1).
 */
data class NormalizedCall(
    val target: CallTarget,
    val params: JsonObject,
    val principal: PrincipalId,
    val callHash: String,
)

/**
 * An unsigned LinkRPC capability (spec ch. 07 §1).
 */
data class Capability @JvmOverloads constructor(
    val issuer: PrincipalId,
    val audience: PrincipalId,
    val permissions: List<Permission>,
    val nonce: String,
    val expiresAtMs: Long? = null,
    val parentHash: String? = null,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("issuer", issuer.value)
        put("audience", audience.value)
        put("permissions", buildJsonArray { permissions.forEach { add(it.toJsonObject()) } })
        expiresAtMs?.let { put("expiresAtMs", it) }
        parentHash?.let { put("parentHash", it) }
        put("nonce", nonce)
    }

    /**
     * Signs this capability in domain `"capability"` using [issuerKeyPair].
     */
    fun sign(issuerKeyPair: KeyPair): SignedCapability {
        val signed = SignedObject.sign(CAPABILITY_DOMAIN, issuerKeyPair, toJsonObject())
        return SignedCapability(this, signed)
    }

    companion object {
        const val CAPABILITY_DOMAIN: String = "capability"

        @JvmStatic
        fun fromJsonObject(obj: JsonObject): Capability = Capability(
            issuer = PrincipalId(obj.getValue("issuer").jsonPrimitive.content),
            audience = PrincipalId(obj.getValue("audience").jsonPrimitive.content),
            permissions = obj.getValue("permissions").jsonArray.map { Permission.fromJsonObject(it.jsonObject) },
            nonce = obj.getValue("nonce").jsonPrimitive.content,
            expiresAtMs = obj["expiresAtMs"]?.jsonPrimitive?.longOrNull,
            parentHash = (obj["parentHash"] as? JsonPrimitive)?.takeIf { it.isString }?.content,
        )
    }
}

/**
 * A capability together with its signed wire JSON representation (`$hubrpcSignature.capability`).
 */
data class SignedCapability(
    val capability: Capability,
    val raw: JsonObject,
) {
    /** Content hash `signedHash("capability", raw)` used as `parentHash` in child delegations. */
    fun contentHash(): String = SignedObject.signedHash(Capability.CAPABILITY_DOMAIN, raw)

    /** Verifies the capability's signature against its declared [Capability.issuer]. */
    fun verifySignature(): Boolean =
        SignedObject.verifyWithPrincipal(raw, Capability.CAPABILITY_DOMAIN, capability.issuer).isValid

    companion object {
        @JvmStatic
        fun fromJsonObject(obj: JsonObject): SignedCapability =
            SignedCapability(Capability.fromJsonObject(obj), obj)
    }
}

/**
 * Core capability predicate evaluator (spec ch. 07 §1.1 & §3).
 */
object CapabilityEvaluator {

    @JvmStatic
    fun capabilityPermits(call: NormalizedCall, capability: Capability, ability: Ability): Boolean =
        capability.permissions.any { permissionPermits(call, it, ability) }

    @JvmStatic
    fun permissionPermits(call: NormalizedCall, permission: Permission, ability: Ability): Boolean {
        val grantsAbility = when (ability) {
            Ability.INVOKE -> permission.canInvoke == true
            Ability.DELEGATE -> permission.canDelegate == true
        }
        if (!grantsAbility) return false
        if (!permission.target.matches(call.target)) return false
        if (permission.params != null && !paramsMatch(call.params, permission.params)) return false
        val bind = permission.callBind
        if (bind != null && (bind.alg != "sha256" || bind.payloadHash != call.callHash)) return false
        return true
    }

    @JvmStatic
    fun paramsMatch(actual: JsonObject, declared: Map<String, ParamMatcher>): Boolean {
        if (actual.keys != declared.keys) return false
        return declared.all { (key, matcher) -> matcher.matches(actual.getValue(key)) }
    }

    /**
     * Effective authority is the intersection over a resolved leaf-first chain:
     * leaf must grant [Ability.INVOKE], every ancestor must grant [Ability.DELEGATE].
     */
    @JvmStatic
    fun chainPermits(call: NormalizedCall, chain: List<SignedCapability>): Boolean {
        if (chain.isEmpty()) return false
        return chain.withIndex().all { (index, cap) ->
            capabilityPermits(call, cap.capability, if (index == 0) Ability.INVOKE else Ability.DELEGATE)
        }
    }
}

/**
 * Result of running the capability authorization gate (spec ch. 07 §4).
 */
sealed class GateDecision {
    data class Allowed(
        val principal: PrincipalId,
        val matchedChain: List<SignedCapability>,
        val userParams: JsonObject,
    ) : GateDecision()

    data class Denied(val reason: String) : GateDecision()

    val isAllowed: Boolean get() = this is Allowed
}

/**
 * Fail-closed capability authorization gate (spec ch. 07 §4).
 */
class CapabilityGate @JvmOverloads constructor(
    private val trustedRoots: Set<PrincipalId>,
    private val maxSkewMs: Long = SignedRpcEnvelope.DEFAULT_MAX_SKEW_MS,
    private val nonceCache: NonceReplayCache? = NonceReplayCache(maxSkewMs * 2),
) {
    /**
     * Authorizes an inbound call:
     * 1. Verifies call identity, method binding, freshness, and nonce single-use.
     * 2. Extracts presented capabilities from `$hubrpcUnsigned.capabilities`.
     * 3. Resolves and verifies candidate leaf→root chains against [trustedRoots] and [nowMs].
     * 4. Checks `chainPermits(call, chain)` on at least one valid chain.
     */
    @JvmOverloads
    fun authorize(
        wireMethod: String,
        wireParams: JsonObject,
        nowMs: Long = System.currentTimeMillis(),
    ): GateDecision {
        // Step 1: Verify identity
        val verified = SignedRpcEnvelope.verifyRpcCall(
            wireMethod = wireMethod,
            wireParams = wireParams,
            nowMs = nowMs,
            maxSkewMs = maxSkewMs,
            requireSigned = true,
            nonceCache = nonceCache,
        )
        val signed = when (verified) {
            is VerifyRpcCallResult.Signed -> verified
            is VerifyRpcCallResult.Rejected -> return GateDecision.Denied(verified.reason)
            is VerifyRpcCallResult.Unsigned -> return GateDecision.Denied("call is unsigned")
        }

        val parsed = parseMethodName(wireMethod)
            ?: return GateDecision.Denied("malformed method name")
        val target = when (parsed) {
            is ParsedMethodName.Bare -> CallTarget("", "", parsed.member, signed.callMeta.interfaceHash)
            is ParsedMethodName.Interface -> CallTarget("", parsed.interfaceId, parsed.member, signed.callMeta.interfaceHash)
            is ParsedMethodName.Full -> CallTarget(parsed.serviceId, parsed.interfaceId, parsed.member, signed.callMeta.interfaceHash)
        }
        val normalizedCall = NormalizedCall(
            target = target,
            params = signed.userParams,
            principal = signed.principal,
            callHash = signed.callHash,
        )

        // Extract presented capabilities from $hubrpcUnsigned.capabilities
        val unsignedObj = wireParams[ReservedKeys.UNSIGNED] as? JsonObject
        val capsArray = unsignedObj?.get("capabilities") as? JsonArray
            ?: return GateDecision.Denied("no capabilities presented")

        val presented = ArrayList<SignedCapability>(capsArray.size)
        for (elem in capsArray) {
            val obj = elem as? JsonObject ?: continue
            runCatching { SignedCapability.fromJsonObject(obj) }.getOrNull()?.let { presented.add(it) }
        }
        if (presented.isEmpty()) {
            return GateDecision.Denied("no valid capabilities presented")
        }

        // Index presented capabilities by content hash (duplicate hashes invalidate affected chains)
        val byHash = HashMap<String, SignedCapability>()
        val duplicateHashes = HashSet<String>()
        for (cap in presented) {
            val h = cap.contentHash()
            if (byHash.put(h, cap) != null) {
                duplicateHashes.add(h)
            }
        }

        // Step 2–4: Resolve each candidate leaf where audience == caller principal
        for (leaf in presented) {
            if (leaf.capability.audience != signed.principal) continue
            val chain = resolveAndVerifyChain(leaf, byHash, duplicateHashes, nowMs) ?: continue
            if (CapabilityEvaluator.chainPermits(normalizedCall, chain)) {
                return GateDecision.Allowed(
                    principal = signed.principal,
                    matchedChain = chain,
                    userParams = signed.userParams,
                )
            }
        }

        return GateDecision.Denied("no valid capability chain permits this call")
    }

    private fun resolveAndVerifyChain(
        leaf: SignedCapability,
        byHash: Map<String, SignedCapability>,
        duplicateHashes: Set<String>,
        nowMs: Long,
    ): List<SignedCapability>? {
        val chain = ArrayList<SignedCapability>()
        val seenHashes = HashSet<String>()
        var current: SignedCapability = leaf

        while (true) {
            val currentHash = current.contentHash()
            if (currentHash in duplicateHashes || !seenHashes.add(currentHash)) {
                return null // duplicate hash or cycle
            }
            val exp = current.capability.expiresAtMs
            if (exp != null && exp <= nowMs) {
                return null // expired
            }
            if (!current.verifySignature()) {
                return null // invalid issuer signature
            }
            chain.add(current)

            val parentHash = current.capability.parentHash
            if (parentHash == null) {
                // Reached root: issuer must be trusted
                return if (current.capability.issuer in trustedRoots) chain else null
            }
            if (parentHash in duplicateHashes) return null
            val parent = byHash[parentHash] ?: return null
            if (parent.capability.audience != current.capability.issuer) {
                return null // broken delegation chain
            }
            current = parent
        }
    }
}

/**
 * In-memory bag of [SignedCapability] grants held by a caller.
 */
class CapBag(initial: Collection<SignedCapability> = emptyList()) {
    private val caps = CopyOnWriteArrayList(initial)

    fun add(capability: SignedCapability) {
        val hash = capability.contentHash()
        if (caps.none { it.contentHash() == hash }) {
            caps.add(capability)
        }
    }

    fun addAll(capabilities: Collection<SignedCapability>) {
        capabilities.forEach { add(it) }
    }

    fun all(): List<SignedCapability> = caps.toList()

    fun pruneExpired(nowMs: Long = System.currentTimeMillis()) {
        caps.removeIf { c ->
            val exp = c.capability.expiresAtMs
            exp != null && exp <= nowMs
        }
    }
}
