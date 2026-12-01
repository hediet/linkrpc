package io.linkrpc.identity

import java.math.BigInteger
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * Pure-Kotlin, zero-dependency RFC 8032 Ed25519 implementation.
 *
 * Compatible with Java 11+ and Android API 26+ (where JCA Ed25519 is unavailable before API 33).
 * Uses exact extended twisted Edwards coordinates over GF(2^255 - 19).
 */
internal object Ed25519 {
    private val P: BigInteger = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))
    private val L: BigInteger = BigInteger.ONE.shiftLeft(252)
        .add(BigInteger("27742317777372353535851937790883648493"))
    private val TWO: BigInteger = BigInteger.valueOf(2)
    private val THREE: BigInteger = BigInteger.valueOf(3)
    private val FOUR: BigInteger = BigInteger.valueOf(4)
    private val EIGHT: BigInteger = BigInteger.valueOf(8)

    // d = -121665 / 121666 mod p
    private val D: BigInteger = BigInteger.valueOf(-121665)
        .multiply(BigInteger.valueOf(121666).modInverse(P))
        .mod(P)

    // sqrt(-1) = 2^((p - 1) / 4) mod p
    private val SQRT_M1: BigInteger = TWO.modPow(P.subtract(BigInteger.ONE).shiftRight(2), P)

    // Base point B = (Bx, By) with By = 4/5 mod p, Bx positive (even)
    private val BY: BigInteger = FOUR.multiply(BigInteger.valueOf(5).modInverse(P)).mod(P)
    private val BX: BigInteger = recoverX(BY, signBit = 0)
        ?: error("Failed to recover Ed25519 base point X")

    private val B: ExtPoint = ExtPoint(
        x = BX,
        y = BY,
        z = BigInteger.ONE,
        t = BX.multiply(BY).mod(P),
    )

    private val NEUTRAL: ExtPoint = ExtPoint(
        x = BigInteger.ZERO,
        y = BigInteger.ONE,
        z = BigInteger.ONE,
        t = BigInteger.ZERO,
    )

    private data class ExtPoint(
        val x: BigInteger,
        val y: BigInteger,
        val z: BigInteger,
        val t: BigInteger,
    )

    private val random = SecureRandom()

    fun generateSeed(): ByteArray = ByteArray(32).also { random.nextBytes(it) }

    fun derivePublicKey(seed: ByteArray): ByteArray {
        require(seed.size == 32) { "Ed25519 seed must be 32 bytes" }
        val h = sha512(seed)
        val a = clampScalar(h)
        val point = scalarMult(a, B)
        return encodePoint(point)
    }

    fun sign(seed: ByteArray, publicKey: ByteArray, message: ByteArray): ByteArray {
        require(seed.size == 32) { "Ed25519 seed must be 32 bytes" }
        require(publicKey.size == 32) { "Ed25519 public key must be 32 bytes" }

        val h = sha512(seed)
        val a = clampScalar(h)
        val prefix = h.copyOfRange(32, 64)

        val rHash = sha512(prefix, message)
        val r = decodeLittleEndian(rHash).mod(L)
        val bigR = encodePoint(scalarMult(r, B))

        val kHash = sha512(bigR, publicKey, message)
        val k = decodeLittleEndian(kHash).mod(L)
        val s = r.add(k.multiply(a)).mod(L)

        val sig = ByteArray(64)
        System.arraycopy(bigR, 0, sig, 0, 32)
        System.arraycopy(encodeLittleEndian32(s), 0, sig, 32, 32)
        return sig
    }

    fun verify(publicKey: ByteArray, message: ByteArray, signature: ByteArray): Boolean {
        if (publicKey.size != 32 || signature.size != 64) return false
        val pointA = decodePoint(publicKey) ?: return false
        val rBytes = signature.copyOfRange(0, 32)
        val pointR = decodePoint(rBytes) ?: return false
        val sBytes = signature.copyOfRange(32, 64)
        val s = decodeLittleEndian(sBytes)
        if (s >= L) return false

        val kHash = sha512(rBytes, publicKey, message)
        val k = decodeLittleEndian(kHash).mod(L)

        // Check [8][S]B == [8]R + [8][k]A (RFC 8032 §5.1.7 cofactored equation)
        val lhs = scalarMult(s.multiply(EIGHT), B)
        val rhs = pointAdd(scalarMult(EIGHT, pointR), scalarMult(k.multiply(EIGHT), pointA))
        return pointEquals(lhs, rhs)
    }

    private fun clampScalar(h: ByteArray): BigInteger {
        val clamped = h.copyOfRange(0, 32)
        clamped[0] = (clamped[0].toInt() and 0xF8).toByte()
        clamped[31] = ((clamped[31].toInt() and 0x7F) or 0x40).toByte()
        return decodeLittleEndian(clamped)
    }

    private fun pointAdd(p1: ExtPoint, p2: ExtPoint): ExtPoint {
        val a = p1.y.subtract(p1.x).multiply(p2.y.subtract(p2.x)).mod(P)
        val b = p1.y.add(p1.x).multiply(p2.y.add(p2.x)).mod(P)
        val c = p1.t.multiply(TWO).multiply(D).multiply(p2.t).mod(P)
        val d = p1.z.multiply(TWO).multiply(p2.z).mod(P)
        val e = b.subtract(a).mod(P)
        val f = d.subtract(c).mod(P)
        val g = d.add(c).mod(P)
        val h = b.add(a).mod(P)
        return ExtPoint(
            x = e.multiply(f).mod(P),
            y = g.multiply(h).mod(P),
            z = f.multiply(g).mod(P),
            t = e.multiply(h).mod(P),
        )
    }

    private fun pointDouble(p: ExtPoint): ExtPoint {
        val a = p.x.multiply(p.x).mod(P)
        val b = p.y.multiply(p.y).mod(P)
        val c = TWO.multiply(p.z).multiply(p.z).mod(P)
        val h = a.add(b).mod(P)
        val xPlusY = p.x.add(p.y).mod(P)
        val e = h.subtract(xPlusY.multiply(xPlusY)).mod(P)
        val g = a.subtract(b).mod(P)
        val f = c.add(g).mod(P)
        return ExtPoint(
            x = e.multiply(f).mod(P),
            y = g.multiply(h).mod(P),
            z = f.multiply(g).mod(P),
            t = e.multiply(h).mod(P),
        )
    }

    private fun scalarMult(scalar: BigInteger, point: ExtPoint): ExtPoint {
        var result = NEUTRAL
        var addend = point
        var k = scalar
        while (k.signum() > 0) {
            if (k.testBit(0)) {
                result = pointAdd(result, addend)
            }
            addend = pointDouble(addend)
            k = k.shiftRight(1)
        }
        return result
    }

    private fun pointEquals(p1: ExtPoint, p2: ExtPoint): Boolean {
        val xEq = p1.x.multiply(p2.z).subtract(p2.x.multiply(p1.z)).mod(P) == BigInteger.ZERO
        val yEq = p1.y.multiply(p2.z).subtract(p2.y.multiply(p1.z)).mod(P) == BigInteger.ZERO
        return xEq && yEq
    }

    private fun encodePoint(p: ExtPoint): ByteArray {
        val zInv = p.z.modInverse(P)
        val x = p.x.multiply(zInv).mod(P)
        val y = p.y.multiply(zInv).mod(P)
        val encoded = encodeLittleEndian32(y)
        if (x.testBit(0)) {
            encoded[31] = (encoded[31].toInt() or 0x80).toByte()
        }
        return encoded
    }

    private fun decodePoint(bytes: ByteArray): ExtPoint? {
        if (bytes.size != 32) return null
        val copy = bytes.copyOf()
        val signBit = (copy[31].toInt() ushr 7) and 1
        copy[31] = (copy[31].toInt() and 0x7F).toByte()
        val y = decodeLittleEndian(copy)
        if (y >= P) return null
        val x = recoverX(y, signBit) ?: return null
        return ExtPoint(x = x, y = y, z = BigInteger.ONE, t = x.multiply(y).mod(P))
    }

    private fun recoverX(y: BigInteger, signBit: Int): BigInteger? {
        val y2 = y.multiply(y).mod(P)
        val u = y2.subtract(BigInteger.ONE).mod(P)
        val v = D.multiply(y2).add(BigInteger.ONE).mod(P)
        val vInv = v.modInverse(P)
        val x2 = u.multiply(vInv).mod(P)
        if (x2 == BigInteger.ZERO) {
            return if (signBit == 1) null else BigInteger.ZERO
        }
        var x = x2.modPow(P.add(THREE).shiftRight(3), P)
        if (x.multiply(x).subtract(x2).mod(P) != BigInteger.ZERO) {
            x = x.multiply(SQRT_M1).mod(P)
        }
        if (x.multiply(x).subtract(x2).mod(P) != BigInteger.ZERO) {
            return null
        }
        if ((if (x.testBit(0)) 1 else 0) != signBit) {
            x = P.subtract(x)
        }
        return x
    }

    private fun decodeLittleEndian(bytes: ByteArray): BigInteger {
        val reversed = ByteArray(bytes.size)
        for (i in bytes.indices) {
            reversed[bytes.size - 1 - i] = bytes[i]
        }
        return BigInteger(1, reversed)
    }

    private fun encodeLittleEndian32(value: BigInteger): ByteArray {
        val bigEndian = value.toByteArray()
        val out = ByteArray(32)
        val len = bigEndian.size
        var outIdx = 0
        for (i in len - 1 downTo 0) {
            if (outIdx >= 32) break
            out[outIdx++] = bigEndian[i]
        }
        return out
    }

    private fun sha512(vararg chunks: ByteArray): ByteArray {
        val md = MessageDigest.getInstance("SHA-512")
        for (c in chunks) md.update(c)
        return md.digest()
    }
}
