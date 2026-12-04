import type { JsonValue, LinkRpcConnection } from '@hediet/linkrpc';
import { applyJsonDocumentEdit, type JsonDocumentEdit } from '../json-document/index';
import {
    type EmittedLogLevel,
    type LogDocument,
    type LogEntry,
    type LogError,
    type LogLevel,
    type LogStreamEvent,
    loggingInterface,
    logLevelSchema,
} from './index';

export function parseLogLevel(value: string | undefined, fallback: LogLevel = 'info'): LogLevel {
    const parsed = logLevelSchema.safeParse(value);
    return parsed.success ? parsed.data : fallback;
}

export interface LogScope {
    readonly active: boolean;
    trace(message: string, attributes?: Record<string, unknown>): void;
    debug(message: string, attributes?: Record<string, unknown>): void;
    info(message: string, attributes?: Record<string, unknown>): void;
    warn(message: string, attributes?: Record<string, unknown>): void;
    error(message: string, error?: unknown, attributes?: Record<string, unknown>): void;
    operation(level: EmittedLogLevel, message: string, attributes?: Record<string, unknown>): LogScope;
    end(attributes?: Record<string, unknown>): void;
    fail(error: unknown, attributes?: Record<string, unknown>): void;
}

export interface ServiceLogger extends LogScope {
    readonly document: LogDocument;
    readonly revision: number;
    getLevel(): LogLevel;
    setLevel(level: LogLevel): void;
    isEnabled(level: EmittedLogLevel): boolean;
    setState(path: string, value: unknown): void;
    watch(listener: (chunk: LogStreamEvent) => void): () => void;
}

const levelRank: Record<LogLevel, number> = {
    trace: 0,
    debug: 1,
    info: 2,
    warn: 3,
    error: 4,
    off: 5,
};

function clone<T>(value: T): T {
    return structuredClone(value);
}

function errorValue(error: unknown): LogError {
    if (error instanceof Error) {
        return {
            name: error.name,
            message: error.message,
            ...(error.stack !== undefined ? { stack: error.stack } : {}),
        };
    }
    return { message: String(error) };
}

interface MutableLogEntry {
    timestamp: string;
    level: EmittedLogLevel;
    message: string;
    attributes?: Record<string, unknown>;
    entries?: MutableLogEntry[];
    durationMs?: number;
    error?: LogError;
}

interface MutableLogDocument {
    schemaVersion: 1;
    service: string;
    startedAt: string;
    state: Record<string, unknown>;
    entries: MutableLogEntry[];
}

class Scope implements LogScope {
    private _ended = false;

    constructor(
        private readonly _owner?: InMemoryServiceLogger,
        private readonly _entry?: MutableLogEntry,
    ) {}

    private get _logger(): InMemoryServiceLogger {
        return this._owner ?? (this as unknown as InMemoryServiceLogger);
    }

    get active(): boolean {
        return this._entry !== undefined && !this._ended;
    }

    trace(message: string, attributes?: Record<string, unknown>): void {
        this._append('trace', message, attributes);
    }

    debug(message: string, attributes?: Record<string, unknown>): void {
        this._append('debug', message, attributes);
    }

    info(message: string, attributes?: Record<string, unknown>): void {
        this._append('info', message, attributes);
    }

    warn(message: string, attributes?: Record<string, unknown>): void {
        this._append('warn', message, attributes);
    }

    error(message: string, error?: unknown, attributes?: Record<string, unknown>): void {
        if (this._ended) return;
        this._logger.append(this._entry, {
            timestamp: new Date().toISOString(),
            level: 'error',
            message,
            ...(attributes !== undefined ? { attributes } : {}),
            ...(error !== undefined ? { error: errorValue(error) } : {}),
        });
    }

    operation(level: EmittedLogLevel, message: string, attributes?: Record<string, unknown>): LogScope {
        if (this._ended) return new Scope(this._logger);
        return this._logger.startOperation(this._entry, level, message, attributes);
    }

    end(attributes?: Record<string, unknown>): void {
        if (!this._entry || this._ended) return;
        this._ended = true;
        this._logger.finish(this._entry, undefined, attributes);
    }

    fail(error: unknown, attributes?: Record<string, unknown>): void {
        if (!this._entry || this._ended) return;
        this._ended = true;
        this._logger.finish(this._entry, errorValue(error), attributes);
    }

    private _append(level: EmittedLogLevel, message: string, attributes?: Record<string, unknown>): void {
        if (this._ended) return;
        this._logger.append(this._entry, {
            timestamp: new Date().toISOString(),
            level,
            message,
            ...(attributes !== undefined ? { attributes } : {}),
        });
    }
}

export interface InMemoryServiceLoggerOptions {
    service: string;
    level?: LogLevel;
    state?: Record<string, unknown>;
    maxRootEntries?: number;
}

export class InMemoryServiceLogger extends Scope implements ServiceLogger {
    private readonly _document: MutableLogDocument;
    private _revision = 0;
    private _level: LogLevel;
    private readonly _maxRootEntries: number;
    private readonly _listeners = new Set<(chunk: LogStreamEvent) => void>();

    constructor(options: InMemoryServiceLoggerOptions) {
        super();
        this._level = options.level ?? 'info';
        this._maxRootEntries = options.maxRootEntries ?? 1_000;
        this._document = {
            schemaVersion: 1,
            service: options.service,
            startedAt: new Date().toISOString(),
            state: clone(options.state ?? {}),
            entries: [],
        };
    }

    get document(): LogDocument {
        return this._document;
    }

    override get active(): boolean {
        return true;
    }

    get revision(): number {
        return this._revision;
    }

    getLevel(): LogLevel {
        return this._level;
    }

    setLevel(level: LogLevel): void {
        this._level = level;
    }

    isEnabled(level: EmittedLogLevel): boolean {
        return levelRank[level] >= levelRank[this._level];
    }

    setState(path: string, value: unknown): void {
        const suffix = path === '' ? '' : path.startsWith('/') ? path : `/${path}`;
        this._emit([{ op: 'set', path: `/state${suffix}`, value }]);
    }

    watch(listener: (chunk: LogStreamEvent) => void): () => void {
        listener({ type: 'snapshot', revision: this._revision, document: clone(this._document) });
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }

    append(parent: MutableLogEntry | undefined, entry: MutableLogEntry): void {
        if (!this.isEnabled(entry.level)) return;
        const target = parent ? `${this._pathOf(parent)}/entries` : '/entries';
        if (parent && !parent.entries) {
            throw new Error('cannot append to a completed log operation');
        }
        this._emit([{ op: 'insert', path: target, index: -1, value: entry }]);
        this._prune();
    }

    startOperation(
        parent: MutableLogEntry | undefined,
        level: EmittedLogLevel,
        message: string,
        attributes?: Record<string, unknown>,
    ): LogScope {
        if (!this.isEnabled(level)) return new Scope(this);
        const entry: MutableLogEntry = {
            timestamp: new Date().toISOString(),
            level,
            message,
            ...(attributes !== undefined ? { attributes } : {}),
            entries: [],
        };
        this.append(parent, entry);
        // applyJsonDocumentEdit clones inserted values, so bind the Scope to the retained entry.
        const container = parent ? parent.entries! : this._document.entries;
        const inserted = container[container.length - 1];
        return new Scope(this, inserted);
    }

    finish(entry: MutableLogEntry, error?: LogError, attributes?: Record<string, unknown>): void {
        const path = this._pathOf(entry);
        const edits: JsonDocumentEdit[] = [
            { op: 'set', path: `${path}/durationMs`, value: Date.now() - Date.parse(entry.timestamp) },
        ];
        if (attributes !== undefined) {
            edits.push({ op: 'set', path: `${path}/attributes`, value: { ...entry.attributes, ...attributes } });
        }
        if (error !== undefined) edits.push({ op: 'set', path: `${path}/error`, value: error });
        this._emit(edits);
        this._prune();
    }

    private _pathOf(target: MutableLogEntry): string {
        const find = (entries: readonly MutableLogEntry[], base: string): string | undefined => {
            for (let i = 0; i < entries.length; i++) {
                const entry = entries[i];
                if (!entry) continue;
                const path = `${base}/${i}`;
                if (entry === target) return path;
                if (entry.entries) {
                    const nested = find(entry.entries, `${path}/entries`);
                    if (nested) return nested;
                }
            }
            return undefined;
        };
        const path = find(this._document.entries, '/entries');
        if (!path) throw new Error('log scope is no longer retained');
        return path;
    }

    private _emit(edits: readonly JsonDocumentEdit[]): void {
        for (const edit of edits) {
            applyJsonDocumentEdit(this._document as unknown as JsonValue, edit);
        }
        this._revision++;
        const chunk: LogStreamEvent = { type: 'patch', revision: this._revision, edits: clone(edits) };
        for (const listener of this._listeners) listener(chunk);
    }

    private _prune(): void {
        while (this._document.entries.length > this._maxRootEntries) {
            const first = this._document.entries[0];
            if (!first) return;
            if (first.entries !== undefined && first.durationMs === undefined) return;
            this._emit([{ op: 'remove', path: '/entries/0' }]);
        }
    }
}

export function registerLoggingService(
    connection: LinkRpcConnection,
    logger: ServiceLogger,
    serviceId: string,
): void {
    connection.register(
        loggingInterface,
        {
            getLogLevel: () => Promise.resolve({ level: logger.getLevel() }),
            getLogSnapshot: () =>
                Promise.resolve({ revision: logger.revision, document: structuredClone(logger.document) }),
            setLogLevel: ({ level }) => {
                logger.setLevel(level);
                return Promise.resolve({});
            },
            watchLog: (_params, _ctx, stream) =>
                new Promise<Record<string, never>>((resolve) => {
                    if (stream.signal.aborted) {
                        resolve({});
                        return;
                    }
                    const dispose = logger.watch((chunk) => {
                        void stream.send(chunk);
                    });
                    stream.signal.addEventListener(
                        'abort',
                        () => {
                            dispose();
                            resolve({});
                        },
                        { once: true },
                    );
                }),
        },
        { serviceId },
    );
}
