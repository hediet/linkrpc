package io.linkrpc.transport

import io.linkrpc.protocol.JsonRpcMessage
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.InputStream
import java.io.InputStreamReader
import java.io.OutputStream
import java.io.OutputStreamWriter
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Newline-delimited JSON (NDJSON) [MessageTransport] over an [InputStream] and [OutputStream]
 * (spec ch. 02 §2).
 *
 * - Each outbound message is encoded as single-line UTF-8 JSON terminated by `\n`.
 * - Inbound lines are split on `\n`, trimmed, empty lines skipped, and invalid JSON lines
 *   silently ignored per spec ch. 02 §2.
 */
class NdjsonTransport @JvmOverloads constructor(
    private val input: InputStream,
    private val output: OutputStream,
    scope: CoroutineScope? = null,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val onClose: (() -> Unit)? = null,
) : MessageTransport {

    private val ownedScope = scope == null
    private val transportScope = scope ?: CoroutineScope(SupervisorJob() + ioDispatcher)
    private val incomingChannel = Channel<JsonRpcMessage>(Channel.UNLIMITED)
    private val writeMutex = Mutex()
    private val writer = BufferedWriter(OutputStreamWriter(output, StandardCharsets.UTF_8))
    private val isClosed = AtomicBoolean(false)
    private val readJob: Job

    override val incoming: ReceiveChannel<JsonRpcMessage> get() = incomingChannel
    override val closed: CompletableDeferred<Throwable?> = CompletableDeferred()

    init {
        readJob = transportScope.launch(ioDispatcher) {
            var failure: Throwable? = null
            try {
                BufferedReader(InputStreamReader(input, StandardCharsets.UTF_8)).use { reader ->
                    while (!isClosed.get()) {
                        val line = reader.readLine() ?: break
                        val trimmed = line.trim()
                        if (trimmed.isEmpty()) continue
                        val message = try {
                            JsonRpcMessage.parse(trimmed)
                        } catch (_: Throwable) {
                            // Spec ch. 02 §2: silently ignore lines that are not valid JSON(-RPC)
                            continue
                        }
                        if (incomingChannel.trySend(message).isClosed) break
                    }
                }
            } catch (e: Throwable) {
                if (!isClosed.get()) {
                    failure = e
                }
            } finally {
                finishClose(failure)
            }
        }
    }

    override suspend fun send(message: JsonRpcMessage) {
        if (isClosed.get()) throw TransportClosedException()
        val encoded = message.toJsonString()
        if ('\n' in encoded || '\r' in encoded) {
            throw IllegalArgumentException("NDJSON message must not contain unescaped newlines")
        }
        writeMutex.withLock {
            if (isClosed.get()) throw TransportClosedException()
            try {
                withContext(ioDispatcher) {
                    writer.write(encoded)
                    writer.write('\n'.code)
                    writer.flush()
                }
            } catch (e: Throwable) {
                finishClose(e)
                throw TransportClosedException("Failed to write NDJSON message", e)
            }
        }
    }

    override fun close() {
        finishClose(null)
    }

    private fun finishClose(cause: Throwable?) {
        if (isClosed.compareAndSet(false, true)) {
            incomingChannel.close(cause)
            closed.complete(cause)
            runCatching { writer.close() }
            runCatching { input.close() }
            runCatching { output.close() }
            runCatching { onClose?.invoke() }
            readJob.cancel()
        }
    }
}
