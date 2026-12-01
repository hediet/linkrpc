@file:JvmName("MethodNames")

package io.linkrpc.protocol

/**
 * A parsed LinkRPC method name (spec ch. 01 §2).
 *
 * - [Bare]: `member`
 * - [Interface]: `interfaceId::member` (root service)
 * - [Full]: `serviceId::interfaceId::member`
 */
sealed class ParsedMethodName {
    abstract val member: String

    data class Bare(override val member: String) : ParsedMethodName()
    data class Interface(val interfaceId: String, override val member: String) : ParsedMethodName()
    data class Full(val serviceId: String, val interfaceId: String, override val member: String) : ParsedMethodName()

    fun format(): String = formatMethodName(this)
}

/**
 * Parse a JSON-RPC method string according to the LinkRPC `::` grammar.
 * Returns `null` if the string is empty, has more than 3 `::`-separated parts, or has any empty part.
 */
fun parseMethodName(method: String): ParsedMethodName? {
    if (method.isEmpty()) return null
    val parts = method.split("::")
    if (parts.any { it.isEmpty() }) return null
    return when (parts.size) {
        1 -> ParsedMethodName.Bare(parts[0])
        2 -> ParsedMethodName.Interface(parts[0], parts[1])
        3 -> ParsedMethodName.Full(parts[0], parts[1], parts[2])
        else -> null
    }
}

/**
 * Format a [ParsedMethodName] back to its wire string representation.
 */
fun formatMethodName(parsed: ParsedMethodName): String = when (parsed) {
    is ParsedMethodName.Bare -> parsed.member
    is ParsedMethodName.Interface -> "${parsed.interfaceId}::${parsed.member}"
    is ParsedMethodName.Full -> "${parsed.serviceId}::${parsed.interfaceId}::${parsed.member}"
}

/**
 * Checks whether [prefix] is a valid bare-method binding prefix (spec ch. 05 §2.1):
 * possibly empty sequence of printable ASCII (`0x20..0x7E`) not containing `"::"`.
 */
fun isValidBarePrefix(prefix: String): Boolean {
    if ("::" in prefix) return false
    return prefix.all { ch -> ch.code in 0x20..0x7E }
}

/**
 * Checks whether [serviceId] is a valid LinkRPC service id (spec ch. 01 §2):
 * non-empty `/`-delimited ASCII segments with no empty segments and no `::`.
 */
fun isValidServiceId(serviceId: String): Boolean {
    if (serviceId.isEmpty() || "::" in serviceId) return false
    val segments = serviceId.split("/")
    return segments.all { seg -> seg.isNotEmpty() && seg.all { isSegmentChar(it) } }
}

private fun isSegmentChar(ch: Char): Boolean {
    val c = ch.code
    if (c !in 0x21..0x7E) return false
    return ch != '/' && ch != '.' && ch != ':' && ch != '"' && ch != '\\'
}
