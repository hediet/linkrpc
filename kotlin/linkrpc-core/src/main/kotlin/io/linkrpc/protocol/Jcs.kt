package io.linkrpc.protocol

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import java.math.BigDecimal
import java.nio.charset.StandardCharsets

/**
 * RFC 8785 JSON Canonicalization Scheme (JCS).
 *
 * Produces byte-identical canonical JSON matching ECMAScript `JSON.stringify` with
 * UTF-16 code-unit key ordering (spec ch. 04 §4, ch. 06 §2).
 */
object Jcs {

    @JvmStatic
    fun canonicalize(value: JsonElement): String {
        val sb = StringBuilder()
        writeValue(sb, value)
        return sb.toString()
    }

    @JvmStatic
    fun canonicalizeBytes(value: JsonElement): ByteArray =
        canonicalize(value).toByteArray(StandardCharsets.UTF_8)

    @JvmStatic
    fun equals(left: JsonElement, right: JsonElement): Boolean =
        canonicalize(left) == canonicalize(right)

    private fun writeValue(out: StringBuilder, value: JsonElement) {
        when (value) {
            is JsonNull -> out.append("null")
            is JsonPrimitive -> {
                if (value.isString) {
                    writeString(out, value.content)
                } else {
                    val boolVal = value.booleanOrNull
                    if (boolVal != null) {
                        out.append(if (boolVal) "true" else "false")
                    } else {
                        writeNumber(out, value)
                    }
                }
            }
            is JsonArray -> {
                out.append('[')
                for (i in value.indices) {
                    if (i > 0) out.append(',')
                    writeValue(out, value[i])
                }
                out.append(']')
            }
            is JsonObject -> {
                // Kotlin/JVM String.compareTo compares by UTF-16 code units, matching RFC 8785 §3.2.3.
                val sortedKeys = value.keys.sorted()
                out.append('{')
                for (i in sortedKeys.indices) {
                    if (i > 0) out.append(',')
                    val key = sortedKeys[i]
                    writeString(out, key)
                    out.append(':')
                    writeValue(out, value.getValue(key))
                }
                out.append('}')
            }
        }
    }

    private fun writeNumber(out: StringBuilder, prim: JsonPrimitive) {
        val longVal = prim.longOrNull
        if (longVal != null) {
            out.append(longVal)
            return
        }
        val d = prim.doubleOrNull
            ?: throw IllegalArgumentException("jcs: invalid number: ${prim.content}")
        if (!d.isFinite()) {
            throw IllegalArgumentException("jcs: non-finite number is not allowed")
        }
        out.append(formatEcmaDouble(d))
    }

    /**
     * Formats an IEEE 754 double according to ECMAScript `Number::toString` (RFC 8785 §3.2.2.3).
     */
    internal fun formatEcmaDouble(d: Double): String {
        if (d == 0.0) return "0" // handles both +0.0 and -0.0
        val negative = d < 0.0
        val abs = if (negative) -d else d

        val bd = BigDecimal(abs.toString()).stripTrailingZeros()
        val digits = bd.unscaledValue().toString()
        val k = digits.length
        val n = k - bd.scale()

        val sb = StringBuilder()
        if (negative) sb.append('-')

        when {
            k <= n && n <= 21 -> {
                sb.append(digits)
                repeat(n - k) { sb.append('0') }
            }
            n in 1..21 -> {
                sb.append(digits, 0, n)
                sb.append('.')
                sb.append(digits, n, k)
            }
            n in -5..0 -> {
                sb.append("0.")
                repeat(-n) { sb.append('0') }
                sb.append(digits)
            }
            else -> {
                sb.append(digits[0])
                if (k > 1) {
                    sb.append('.')
                    sb.append(digits, 1, k)
                }
                sb.append('e')
                val exp = n - 1
                if (exp >= 0) sb.append('+')
                sb.append(exp)
            }
        }
        return sb.toString()
    }

    private fun writeString(out: StringBuilder, s: String) {
        out.append('"')
        for (ch in s) {
            when (ch) {
                '"' -> out.append("\\\"")
                '\\' -> out.append("\\\\")
                '\b' -> out.append("\\b")
                '\t' -> out.append("\\t")
                '\n' -> out.append("\\n")
                '\u000C' -> out.append("\\f")
                '\r' -> out.append("\\r")
                else -> {
                    val code = ch.code
                    if (code < 0x20) {
                        out.append("\\u")
                        out.append(code.toString(16).padStart(4, '0'))
                    } else {
                        out.append(ch)
                    }
                }
            }
        }
        out.append('"')
    }
}
