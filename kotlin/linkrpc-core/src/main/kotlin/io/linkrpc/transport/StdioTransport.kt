package io.linkrpc.transport

import io.linkrpc.protocol.JsonRpcMessage
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.ReceiveChannel
import java.io.File

/**
 * Spawns a child process and speaks NDJSON over its stdin/stdout (spec ch. 02 §4).
 *
 * No `hubrpc::initialize` handshake is performed on stdio. Child stderr is inherited or
 * redirected separately and is not part of the transport.
 */
class StdioTransport private constructor(
    val process: Process,
    private val delegate: NdjsonTransport,
) : MessageTransport {

    override val incoming: ReceiveChannel<JsonRpcMessage> get() = delegate.incoming
    override val closed: CompletableDeferred<Throwable?> get() = delegate.closed

    override suspend fun send(message: JsonRpcMessage) = delegate.send(message)

    override fun close() {
        delegate.close()
        if (process.isAlive) {
            process.destroy()
        }
    }

    companion object {
        @JvmStatic
        @JvmOverloads
        fun spawn(
            command: List<String>,
            env: Map<String, String> = emptyMap(),
            workingDirectory: File? = null,
            inheritStderr: Boolean = true,
            scope: CoroutineScope? = null,
            ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
        ): StdioTransport {
            val pb = ProcessBuilder(command)
            if (workingDirectory != null) {
                pb.directory(workingDirectory)
            }
            if (env.isNotEmpty()) {
                pb.environment().putAll(env)
            }
            if (inheritStderr) {
                pb.redirectError(ProcessBuilder.Redirect.INHERIT)
            }
            val process = pb.start()
            val ndjson = NdjsonTransport(
                input = process.inputStream,
                output = process.outputStream,
                scope = scope,
                ioDispatcher = ioDispatcher,
                onClose = {
                    if (process.isAlive) {
                        process.destroy()
                    }
                },
            )
            return StdioTransport(process, ndjson)
        }
    }
}
