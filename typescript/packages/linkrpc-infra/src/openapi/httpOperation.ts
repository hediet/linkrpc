import type { OperationBinding } from './catalogFormat';

export interface HttpRequest {
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    /** JSON body. */
    readonly body?: unknown;
    readonly signal: AbortSignal;
}

export interface HttpResponse {
    readonly status: number;
    /** Lowercase names; at least `location`, `azure-asyncoperation`, `operation-location` and `retry-after` when present. */
    readonly headers: Readonly<Record<string, string>>;
    /** Parsed JSON, or the text if it is not JSON; undefined for an empty body. */
    readonly body?: unknown;
}

/** Sends requests with the service's credentials. Only called with URLs on the origin of the operation's base URL. */
export interface HttpTransport {
    send(request: HttpRequest): Promise<HttpResponse>;
}

export interface OpenApiAdapter {
    /** For example `https://management.azure.com`. Used by operations without a parameterized host. */
    readonly baseUrl?: string;
    readonly transport: HttpTransport;
    /** Default 10000. Pages are followed until this many items are collected. */
    readonly maxItems?: number;
    /** Default 60 minutes. */
    readonly lroMaxWaitMs?: number;
    /** Default 5000; a `retry-after` header takes precedence. */
    readonly lroPollIntervalMs?: number;
}

export interface HttpErrorData {
    readonly status: number;
    readonly code?: string;
    readonly message: string;
    readonly body?: unknown;
}

export class HttpOperationError extends Error {
    constructor(readonly data: HttpErrorData) {
        super(data.message);
    }
}

export interface OperationProgress {
    readonly status: string;
    readonly percentComplete?: number;
}

const terminalStatuses = new Set(['succeeded', 'failed', 'canceled', 'cancelled']);
const maxThrottleRetries = 3;

/** Performs one operation: builds the request from `params`, waits for long-running operations and collects pages. */
export async function invokeOperation(
    adapter: OpenApiAdapter,
    binding: OperationBinding,
    params: Readonly<Record<string, unknown>>,
    options: { readonly signal: AbortSignal; readonly onProgress?: (progress: OperationProgress) => void },
): Promise<unknown> {
    const request = buildRequest(adapter.baseUrl, binding, params);
    // Polling URLs and next links must stay on the origin the caller addressed.
    const http = new BoundHttp(adapter, new URL(request.url).origin, options.signal);
    const response = await http.send(binding.method, request.url, request.headers, request.body, { allowNotFound: binding.method === 'HEAD' });
    if (binding.method === 'HEAD') return response.status !== 404;
    if (binding.lro !== undefined) {
        return await completeLongRunningOperation(http, adapter, binding, request.url, response, options.onProgress);
    }
    if (binding.pageable !== undefined) {
        return await collectPages(http, binding.pageable, response.body, adapter.maxItems ?? 10_000);
    }
    return response.body ?? null;
}

export function buildRequest(
    baseUrl: string | undefined,
    binding: OperationBinding,
    params: Readonly<Record<string, unknown>>,
): { url: string; headers: Record<string, string>; body?: unknown } {
    const substitute = (template: string, where: 'host' | 'path') => {
        const byWireName = new Map(binding.params.filter(param => param.in === where).map(param => [param.wireName, param]));
        return template.replace(/\{([^}]+)\}/g, (_, wireName: string) => {
            const param = byWireName.get(wireName);
            const value = param === undefined ? undefined : params[param.name];
            if (value === undefined) throw new Error(`Missing ${where} parameter ${param?.name ?? wireName}`);
            const text = String(value);
            return param!.skipEncoding === true ? text : encodeURIComponent(text);
        });
    };
    const base = binding.host !== undefined ? checkedHostBase(substitute(binding.host.template, 'host'), binding.host.allowedHosts) : baseUrl;
    if (base === undefined) throw new Error('The adapter has no base URL for this operation');
    const url = new URL(base.replace(/\/$/, '') + substitute(binding.path, 'path'));
    for (const [name, value] of Object.entries(binding.fixedQuery)) url.searchParams.set(name, value);
    const headers: Record<string, string> = {};
    let body: unknown;
    for (const param of binding.params) {
        const value = params[param.name];
        if (value === undefined) continue;
        if (param.in === 'query') {
            if (Array.isArray(value) && param.explode === true) {
                for (const item of value) url.searchParams.append(param.wireName, scalarText(item));
            } else {
                url.searchParams.set(param.wireName, Array.isArray(value) ? value.map(scalarText).join(',') : scalarText(value));
            }
        } else if (param.in === 'header') {
            headers[param.wireName] = Array.isArray(value) ? value.map(scalarText).join(',') : scalarText(value);
        } else if (param.in === 'body') {
            body = value;
        }
    }
    return { url: url.toString(), headers, ...(body === undefined ? {} : { body }) };
}

/** The transport plus origin checks, throttling retries, error mapping and cancellation. */
class BoundHttp {
    constructor(private readonly _adapter: OpenApiAdapter, private readonly _origin: string, readonly signal: AbortSignal) { }

    async send(method: string, url: string, headers: Record<string, string>, body: unknown, options: { allowNotFound?: boolean } = {}): Promise<HttpResponse> {
        if (new URL(url).origin !== this._origin) throw new Error(`Refusing to send a request to ${new URL(url).origin}; only ${this._origin} is allowed`);
        for (let attempt = 0; ; attempt++) {
            this.signal.throwIfAborted();
            const response = await this._adapter.transport.send({ method, url, headers, ...(body === undefined ? {} : { body }), signal: this.signal });
            if (response.status === 429 && attempt < maxThrottleRetries) {
                await sleep(retryAfterMs(response) ?? 2 ** attempt * 1000, this.signal);
                continue;
            }
            if (response.status >= 400 && !(options.allowNotFound === true && response.status === 404)) {
                throw new HttpOperationError(errorData(response));
            }
            return response;
        }
    }

    get(url: string): Promise<HttpResponse> {
        return this.send('GET', url, {}, undefined);
    }
}

async function completeLongRunningOperation(
    http: BoundHttp,
    adapter: OpenApiAdapter,
    binding: OperationBinding,
    originalUrl: string,
    initial: HttpResponse,
    onProgress: ((progress: OperationProgress) => void) | undefined,
): Promise<unknown> {
    const method = binding.method;
    const asyncUrl = initial.headers['azure-asyncoperation'] ?? initial.headers['operation-location'];
    const locationUrl = initial.headers['location'];
    const deadline = Date.now() + (adapter.lroMaxWaitMs ?? 60 * 60 * 1000);
    const interval = adapter.lroPollIntervalMs ?? 5000;
    const wait = async (response: HttpResponse, pollUrl: string) => {
        if (Date.now() > deadline) {
            throw new HttpOperationError({
                status: response.status,
                code: 'LongRunningOperationTimeout',
                message: `The operation is still running; poll ${pollUrl} to follow it.`,
                body: { operationUrl: pollUrl },
            });
        }
        await sleep(retryAfterMs(response) ?? interval, http.signal);
    };

    if (asyncUrl !== undefined) {
        let response = initial;
        let operation: unknown;
        for (;;) {
            await wait(response, asyncUrl);
            response = await http.get(asyncUrl);
            operation = response.body;
            const status = statusOf(operation) ?? 'InProgress';
            onProgress?.({ status, ...percentOf(operation) });
            if (terminalStatuses.has(status.toLowerCase())) {
                if (status.toLowerCase() !== 'succeeded') throw new HttpOperationError(operationFailure(status, operation));
                break;
            }
        }
        if (method === 'DELETE') return null;
        if (method === 'PUT' || (method === 'PATCH' && !(binding.lro!.finalStateVia === 'location' && locationUrl !== undefined))) {
            return (await http.get(originalUrl)).body ?? null;
        }
        if (binding.lro!.finalStateVia === 'location' && locationUrl !== undefined) return (await http.get(locationUrl)).body ?? null;
        if (binding.lro!.finalStateVia === 'original-uri') return (await http.get(originalUrl)).body ?? null;
        // Azure Core (operation-location) status bodies are the result; ARM async operations nest it in `properties`.
        if (initial.headers['azure-asyncoperation'] === undefined) return operation ?? null;
        return isObject(operation) && operation.properties !== undefined ? operation.properties : null;
    }

    if (locationUrl !== undefined) {
        let response = initial;
        for (;;) {
            await wait(response, locationUrl);
            response = await http.get(locationUrl);
            if (response.status !== 202) break;
            onProgress?.({ status: 'InProgress' });
        }
        onProgress?.({ status: 'Succeeded' });
        if (method === 'DELETE') return null;
        if (method === 'PUT' || method === 'PATCH') return (await http.get(originalUrl)).body ?? null;
        return response.body ?? null;
    }

    // No polling headers: done, unless a PUT/PATCH reports a provisioning state that is still changing.
    let response = initial;
    while ((method === 'PUT' || method === 'PATCH') && !isTerminalProvisioning(response.body)) {
        onProgress?.({ status: provisioningStateOf(response.body) ?? 'InProgress' });
        await wait(response, originalUrl);
        response = await http.get(originalUrl);
    }
    const state = provisioningStateOf(response.body);
    if (state !== undefined && ['failed', 'canceled', 'cancelled'].includes(state.toLowerCase())) {
        throw new HttpOperationError(operationFailure(state, response.body));
    }
    return method === 'DELETE' ? null : response.body ?? null;
}

async function collectPages(
    http: BoundHttp,
    pageable: NonNullable<OperationBinding['pageable']>,
    firstPage: unknown,
    maxItems: number,
): Promise<{ value: unknown[]; truncated: boolean }> {
    const value: unknown[] = [];
    let page = firstPage;
    for (;;) {
        const items = isObject(page) ? page[pageable.itemName] : undefined;
        if (Array.isArray(items)) value.push(...items);
        const next = pageable.nextLinkName === null || !isObject(page) ? undefined : page[pageable.nextLinkName];
        if (typeof next !== 'string' || next === '') return { value: value.slice(0, maxItems), truncated: value.length > maxItems };
        if (value.length >= maxItems) return { value: value.slice(0, maxItems), truncated: true };
        page = (await http.get(next)).body;
    }
}

/**
 * A caller-supplied base URL must be plain https on an allowed host: no credentials, port, path,
 * query or fragment, so the token cannot be sent anywhere else.
 */
function checkedHostBase(base: string, allowedHosts: readonly string[]): string {
    let url: URL;
    try {
        url = new URL(base);
    } catch {
        throw new HttpHostError(`Invalid endpoint ${base}`);
    }
    const plain = url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === ''
        && (url.pathname === '/' || url.pathname === '') && url.search === '' && url.hash === '';
    const host = url.hostname.toLowerCase();
    const allowed = allowedHosts.some(pattern => {
        const lower = pattern.toLowerCase();
        return lower.startsWith('*.') ? host.endsWith(lower.slice(1)) && host.length > lower.length - 1 : host === lower;
    });
    if (!plain || !allowed) throw new HttpHostError(`Endpoint ${base} is not allowed; expected https://<host> with a host matching ${allowedHosts.join(', ')}`);
    return url.origin;
}

export class HttpHostError extends Error { }

function errorData(response: HttpResponse): HttpErrorData {
    const body = response.body;
    const error = isObject(body) && isObject(body.error) ? body.error : isObject(body) ? body : undefined;
    const code = error !== undefined && typeof error.code === 'string' ? error.code : undefined;
    const message = error !== undefined && typeof error.message === 'string' ? error.message
        : typeof body === 'string' && body.trim() !== '' ? body.trim().slice(0, 2000)
        : `HTTP ${response.status}`;
    return { status: response.status, ...(code === undefined ? {} : { code }), message, ...(body === undefined ? {} : { body }) };
}

function operationFailure(status: string, operation: unknown): HttpErrorData {
    const error = isObject(operation) && isObject(operation.error) ? operation.error : undefined;
    return {
        status: 200,
        code: error !== undefined && typeof error.code === 'string' ? error.code : `Operation${status}`,
        message: error !== undefined && typeof error.message === 'string' ? error.message : `The operation ended with status ${status}.`,
        ...(operation === undefined ? {} : { body: operation }),
    };
}

function statusOf(operation: unknown): string | undefined {
    return isObject(operation) && typeof operation.status === 'string' ? operation.status : undefined;
}

function percentOf(operation: unknown): { percentComplete?: number } {
    return isObject(operation) && typeof operation.percentComplete === 'number' ? { percentComplete: operation.percentComplete } : {};
}

function provisioningStateOf(body: unknown): string | undefined {
    const properties = isObject(body) && isObject(body.properties) ? body.properties : undefined;
    return properties !== undefined && typeof properties.provisioningState === 'string' ? properties.provisioningState : undefined;
}

function isTerminalProvisioning(body: unknown): boolean {
    const state = provisioningStateOf(body);
    return state === undefined || terminalStatuses.has(state.toLowerCase());
}

function retryAfterMs(response: HttpResponse): number | undefined {
    const header = response.headers['retry-after'];
    if (header === undefined) return undefined;
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 0), 120) * 1000;
    const date = Date.parse(header);
    return Number.isFinite(date) ? Math.min(Math.max(date - Date.now(), 0), 120_000) : undefined;
}

function scalarText(value: unknown): string {
    return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason);
            return;
        }
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
