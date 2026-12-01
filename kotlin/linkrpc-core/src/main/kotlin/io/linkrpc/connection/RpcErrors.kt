package io.linkrpc.connection

import io.linkrpc.protocol.JsonRpcError

/**
 * A JSON-Pointer-addressed validation issue for a noncompliant server response (spec ch. 04 §2.1).
 */
data class ValidationIssue(
    val path: String,
    val message: String,
)

/**
 * Generic RPC failure preserving local, remote, transport, and compliance provenance
 * (spec ch. 04 §2.1 & §2.3).
 */
sealed class RpcCallError {
    abstract val message: String

    /** A remote JSON-RPC error returned by the peer. */
    data class Remote(val error: JsonRpcError) : RpcCallError() {
        override val message: String get() = "RPC error ${error.code}: ${error.message}"
    }

    /** A local failure (invalid caller arguments, serialization failure, local cancellation). */
    data class Local(override val message: String, val cause: Throwable? = null) : RpcCallError()

    /** A local transport failure (disconnect, write failure). Never inferred from a remote error code. */
    data class Transport(override val message: String, val cause: Throwable? = null) : RpcCallError()

    /**
     * The peer returned an error code declared by the method, but the payload did not conform
     * to the declared error schema (spec ch. 04 §2.1).
     */
    data class NonCompliantServer(
        val original: JsonRpcError,
        val issues: List<ValidationIssue>,
    ) : RpcCallError() {
        override val message: String
            get() = "Noncompliant server error for code ${original.code}: " +
                issues.joinToString("; ") { "${it.path}: ${it.message}" }
    }
}

/**
 * Exception thrown by throwing RPC call APIs, carrying the structured [RpcCallError].
 */
class RpcException(
    val callError: RpcCallError,
    cause: Throwable? = (callError as? RpcCallError.Local)?.cause
        ?: (callError as? RpcCallError.Transport)?.cause,
) : RuntimeException(callError.message, cause) {
    val rpcError: JsonRpcError?
        get() = when (callError) {
            is RpcCallError.Remote -> callError.error
            is RpcCallError.NonCompliantServer -> callError.original
            else -> null
        }
}

/**
 * Discriminated result separating success, declared application errors, and generic RPC failures
 * (spec ch. 04 §2.3).
 */
sealed class TypedResult<out T, out E> {
    data class Ok<T>(val value: T) : TypedResult<T, Nothing>()
    data class ApplicationError<E>(val error: E, val raw: JsonRpcError) : TypedResult<Nothing, E>()
    data class GenericError(val error: RpcCallError) : TypedResult<Nothing, Nothing>()

    val isOk: Boolean get() = this is Ok

    fun getOrThrow(): T = when (this) {
        is Ok -> value
        is ApplicationError -> throw RpcException(RpcCallError.Remote(raw))
        is GenericError -> throw RpcException(error)
    }
}
