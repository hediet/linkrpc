import type { JsonRpcMessage } from '../protocol/jsonRpc';
import type { IMessageTransport } from '../transport/messageTransport';

/**
 * Newline-delimited JSON transport over a Node Readable/Writable pair.
 * One JSON value per line, both directions.
 *
 * Not LSP-style headers — those add no value for a private link between two
 * cooperating processes and require a length-prefixed framer.
 */
export class NdjsonTransport implements IMessageTransport {
    private _listener: ((m: JsonRpcMessage) => void) | undefined;
    private readonly _buffer: JsonRpcMessage[] = [];
    private readonly _residualChunks: string[] = [];
    private _closed = false;
    private readonly _onDataEvent = (chunk: string) => this._onData(chunk);
    private readonly _onEndEvent = () => this.dispose();

    constructor(
        private readonly _input: NodeJS.ReadableStream,
        private readonly _output: NodeJS.WritableStream,
        private readonly _onClose?: () => void,
    ) {
        this._input.setEncoding?.('utf8');
        this._input.on('data', this._onDataEvent);
        this._input.on('end', this._onEndEvent);
        this._input.on('close', this._onEndEvent);
        this._input.on('error', this._onEndEvent);
        if (!Object.is(this._output, this._input)) {
            this._output.on('error', this._onEndEvent);
        }
    }

    public send(message: JsonRpcMessage): void {
        if (this._closed) return;
        this._output.write(JSON.stringify(message) + '\n');
    }

    public setListener(listener: ((m: JsonRpcMessage) => void) | undefined): void {
        this._listener = listener;
        if (listener) {
            while (this._buffer.length > 0 && this._listener) {
                const m = this._buffer.shift()!;
                this._listener(m);
            }
        }
    }

    public dispose(): void {
        if (this._closed) return;
        this._closed = true;
        this._input.removeListener('data', this._onDataEvent);
        this._input.removeListener('end', this._onEndEvent);
        this._input.removeListener('close', this._onEndEvent);
        this._input.removeListener('error', this._onEndEvent);
        this._output.removeListener('error', this._onEndEvent);
        this._listener = undefined;
        this._buffer.length = 0;
        this._residualChunks.length = 0;
        this._onClose?.();
    }

    private _onData(chunk: string): void {
        if (!chunk) return;
        let nl = chunk.indexOf('\n');
        if (nl < 0) {
            this._residualChunks.push(chunk);
            return;
        }
        let firstLine: string;
        if (this._residualChunks.length > 0) {
            this._residualChunks.push(chunk.slice(0, nl));
            firstLine = this._residualChunks.join('');
            this._residualChunks.length = 0;
        } else {
            firstLine = chunk.slice(0, nl);
        }
        this._parseAndDeliver(firstLine);
        let start = nl + 1;
        while (!this._closed && (nl = chunk.indexOf('\n', start)) >= 0) {
            this._parseAndDeliver(chunk.slice(start, nl));
            start = nl + 1;
        }
        if (!this._closed && start < chunk.length) {
            this._residualChunks.push(chunk.slice(start));
        }
    }

    private _parseAndDeliver(rawLine: string): void {
        const line = rawLine.trim();
        if (!line) return;
        let parsed: JsonRpcMessage;
        try {
            parsed = JSON.parse(line) as JsonRpcMessage;
        } catch {
            return;
        }
        this._deliver(parsed);
    }

    private _deliver(m: JsonRpcMessage): void {
        if (this._listener) this._listener(m);
        else this._buffer.push(m);
    }
}
