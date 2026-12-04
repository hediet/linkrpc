import { describe, expect, it } from 'vitest';
import type { OperationBinding } from './catalogFormat';
import { buildRequest, HttpOperationError, invokeOperation, type HttpResponse, type OpenApiAdapter, type OperationProgress } from './httpOperation';

const base = 'https://management.example.com';

/** Answers requests in order from a script and records them. */
function scriptedAdapter(responses: readonly HttpResponse[]): { adapter: OpenApiAdapter; requests: string[] } {
    const requests: string[] = [];
    let next = 0;
    const adapter: OpenApiAdapter = {
        baseUrl: base,
        lroPollIntervalMs: 0,
        transport: {
            send: async request => {
                requests.push(`${request.method} ${request.url.startsWith(base) ? request.url.slice(base.length) : request.url}${request.body === undefined ? '' : ` ${JSON.stringify(request.body)}`}`);
                const response = responses[next++];
                if (response === undefined) throw new Error(`unexpected request ${request.method} ${request.url}`);
                return response;
            },
        },
    };
    return { adapter, requests };
}

const resourcePath = '/subscriptions/{subscriptionId}/things/{name}';
const resourceParams: OperationBinding['params'] = [
    { name: 'subscriptionId', in: 'path', wireName: 'subscriptionId' },
    { name: 'name', in: 'path', wireName: 'name' },
];

async function run(binding: OperationBinding, params: Record<string, unknown>, responses: readonly HttpResponse[]) {
    const { adapter, requests } = scriptedAdapter(responses);
    const progress: OperationProgress[] = [];
    const result = await invokeOperation(adapter, binding, params, { signal: new AbortController().signal, onProgress: p => progress.push(p) })
        .catch(error => error instanceof HttpOperationError ? { error: error.data } : Promise.reject(error));
    return { result, requests, progress };
}

describe('invokeOperation', () => {
    it('builds paths, fixed and array query parameters, and headers', () => {
        expect(buildRequest(base, {
            method: 'GET',
            path: '/a/{plain}/b/{raw}',
            fixedQuery: { 'api-version': '2026-01-01' },
            params: [
                { name: 'plain', in: 'path', wireName: 'plain' },
                { name: 'raw', in: 'path', wireName: 'raw', skipEncoding: true },
                { name: 'filter', in: 'query', wireName: '$filter' },
                { name: 'ids', in: 'query', wireName: 'ids' },
                { name: 'tags', in: 'query', wireName: 'tag', explode: true },
                { name: 'clientId', in: 'header', wireName: 'x-client' },
            ],
        }, { plain: 'a b/c', raw: 'x/y', filter: "name eq 'z'", ids: [1, 2], tags: ['p', 'q'], clientId: 'c' })).toMatchInlineSnapshot(`
          {
            "headers": {
              "x-client": "c",
            },
            "url": "https://management.example.com/a/a%20b%2Fc/b/x/y?api-version=2026-01-01&%24filter=name+eq+%27z%27&ids=1%2C2&tag=p&tag=q",
          }
        `);
    });

    it('polls an Azure-AsyncOperation and returns the resource after a PUT', async () => {
        const binding: OperationBinding = {
            method: 'PUT', path: resourcePath, fixedQuery: {}, lro: { finalStateVia: 'azure-async-operation' },
            params: [...resourceParams, { name: 'body', in: 'body', wireName: 'body' }],
        };
        expect(await run(binding, { subscriptionId: 's', name: 'n', body: { location: 'x' } }, [
            { status: 201, headers: { 'azure-asyncoperation': `${base}/operations/1` }, body: { properties: { provisioningState: 'Accepted' } } },
            { status: 200, headers: {}, body: { status: 'InProgress', percentComplete: 50 } },
            { status: 200, headers: {}, body: { status: 'Succeeded' } },
            { status: 200, headers: {}, body: { name: 'n', properties: { provisioningState: 'Succeeded' } } },
        ])).toMatchInlineSnapshot(`
          {
            "progress": [
              {
                "percentComplete": 50,
                "status": "InProgress",
              },
              {
                "status": "Succeeded",
              },
            ],
            "requests": [
              "PUT /subscriptions/s/things/n {"location":"x"}",
              "GET /operations/1",
              "GET /operations/1",
              "GET /subscriptions/s/things/n",
            ],
            "result": {
              "name": "n",
              "properties": {
                "provisioningState": "Succeeded",
              },
            },
          }
        `);
    });

    it('polls a Location header until it stops answering 202, and reports failed operations', async () => {
        const binding: OperationBinding = { method: 'POST', path: resourcePath, fixedQuery: {}, lro: { finalStateVia: 'location' }, params: resourceParams };
        expect(await run(binding, { subscriptionId: 's', name: 'n' }, [
            { status: 202, headers: { location: `${base}/results/1`, 'retry-after': '0' } },
            { status: 202, headers: { 'retry-after': '0' } },
            { status: 200, headers: {}, body: { restarted: true } },
        ])).toMatchInlineSnapshot(`
          {
            "progress": [
              {
                "status": "InProgress",
              },
              {
                "status": "Succeeded",
              },
            ],
            "requests": [
              "POST /subscriptions/s/things/n",
              "GET /results/1",
              "GET /results/1",
            ],
            "result": {
              "restarted": true,
            },
          }
        `);
        const failed = await run({ ...binding, method: 'DELETE' }, { subscriptionId: 's', name: 'n' }, [
            { status: 202, headers: { 'azure-asyncoperation': `${base}/operations/2` } },
            { status: 200, headers: {}, body: { status: 'Failed', error: { code: 'Conflict', message: 'In use.' } } },
        ]);
        expect(failed.result).toMatchInlineSnapshot(`
          {
            "error": {
              "body": {
                "error": {
                  "code": "Conflict",
                  "message": "In use.",
                },
                "status": "Failed",
              },
              "code": "Conflict",
              "message": "In use.",
              "status": 200,
            },
          }
        `);
    });

    it('follows next links, maps error bodies and never leaves the base URL origin', async () => {
        const list: OperationBinding = {
            method: 'GET', path: '/subscriptions/{subscriptionId}/things', fixedQuery: {},
            params: [resourceParams[0]!], pageable: { itemName: 'value', nextLinkName: 'nextLink' },
        };
        expect(await run(list, { subscriptionId: 's' }, [
            { status: 200, headers: {}, body: { value: [1, 2], nextLink: `${base}/subscriptions/s/things?page=2` } },
            { status: 200, headers: {}, body: { value: [3] } },
        ])).toMatchObject({ result: { value: [1, 2, 3], truncated: false } });

        const get: OperationBinding = { method: 'GET', path: resourcePath, fixedQuery: {}, params: resourceParams };
        expect((await run(get, { subscriptionId: 's', name: 'n' }, [
            { status: 404, headers: {}, body: { error: { code: 'ResourceNotFound', message: 'Not found.' } } },
        ])).result).toMatchInlineSnapshot(`
          {
            "error": {
              "body": {
                "error": {
                  "code": "ResourceNotFound",
                  "message": "Not found.",
                },
              },
              "code": "ResourceNotFound",
              "message": "Not found.",
              "status": 404,
            },
          }
        `);

        await expect(run(list, { subscriptionId: 's' }, [
            { status: 200, headers: {}, body: { value: [1], nextLink: 'https://evil.example.com/steal' } },
        ])).rejects.toThrow('Refusing to send a request to https://evil.example.com');
    });

    it('takes the host from params and only accepts plain https URLs on allowed hosts', async () => {
        const binding: OperationBinding = {
            method: 'GET', path: '/projects/{project}/items', fixedQuery: { 'api-version': '1' },
            host: { template: '{endpoint}', allowedHosts: ['*.service.example.com'] },
            params: [
                { name: 'endpoint', in: 'host', wireName: 'endpoint', skipEncoding: true },
                { name: 'project', in: 'path', wireName: 'project' },
            ],
        };
        const { adapter, requests } = scriptedAdapter([{ status: 200, headers: {}, body: { ok: true } }]);
        const call = (endpoint: string) => invokeOperation({ ...adapter, baseUrl: undefined }, binding, { endpoint, project: 'p' }, { signal: new AbortController().signal })
            .then(() => 'sent', (error: Error) => error.message);
        expect({
            allowed: await call('https://tenant.service.example.com/'),
            requests: requests.map(r => r.replace(/^GET /, '')),
            otherHost: await call('https://evil.example.com'),
            sameSuffixOnly: await call('https://service.example.com'),
            credentials: await call('https://x@tenant.service.example.com'),
            http: await call('http://tenant.service.example.com'),
            path: await call('https://tenant.service.example.com/other'),
        }).toMatchInlineSnapshot(`
          {
            "allowed": "sent",
            "credentials": "Endpoint https://x@tenant.service.example.com is not allowed; expected https://<host> with a host matching *.service.example.com",
            "http": "Endpoint http://tenant.service.example.com is not allowed; expected https://<host> with a host matching *.service.example.com",
            "otherHost": "Endpoint https://evil.example.com is not allowed; expected https://<host> with a host matching *.service.example.com",
            "path": "Endpoint https://tenant.service.example.com/other is not allowed; expected https://<host> with a host matching *.service.example.com",
            "requests": [
              "https://tenant.service.example.com/projects/p/items?api-version=1",
            ],
            "sameSuffixOnly": "Endpoint https://service.example.com is not allowed; expected https://<host> with a host matching *.service.example.com",
          }
        `);
    });
});
