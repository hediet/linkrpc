import { applicationError, defineInterface, requestType } from '@hediet/linkrpc';
import { z } from 'zod';

/** The application error of generated methods for HTTP error responses and failed long-running operations. */
export const httpErrorType = 'openapi.httpError';

export const httpError = applicationError(httpErrorType, {
    message: 'HTTP request failed',
    data: z.object({ status: z.number().int(), code: z.string().optional(), message: z.string(), body: z.unknown().optional() }),
});

export const enabledBySchema = z.enum(['all', 'default', 'persistent', 'session'])
    .describe('Why it is enabled: the catalog loads all interfaces, it is a default, a caller enabled it with persist, or only until the service restarts');

/** Discovery and on-demand loading of the interfaces of an OpenAPI catalog. */
export const openApiCatalogInterface = defineInterface(
    {
        id: 'openapi.catalog',
        description: [
            'Typed LinkRPC interfaces generated from OpenAPI specs. Only enabled interfaces are registered on the hub;',
            '`search` and `listInterfaces` cover all of them. Enable an interface before calling it.',
        ].join(' '),
    },
    {
        search: requestType(
            z.object({
                text: z.string().describe('Words that must all occur in the interface id, method name, HTTP path or summary'),
                limit: z.number().int().positive().max(500).optional().describe('Default 50'),
            }),
            z.object({
                methods: z.array(z.object({
                    interfaceId: z.string(),
                    member: z.string(),
                    httpMethod: z.string(),
                    path: z.string(),
                    summary: z.string().optional(),
                    enabled: z.boolean(),
                })),
            }),
        ),
        listInterfaces: requestType(
            z.object({ enabledOnly: z.boolean().optional() }),
            z.object({
                interfaces: z.array(z.object({
                    id: z.string(),
                    title: z.string().optional(),
                    version: z.string(),
                    methodCount: z.number(),
                    enabledBy: enabledBySchema.optional(),
                })),
            }),
        ),
        describe: requestType(
            z.object({ interfaceId: z.string() }),
            z.object({ schema: z.unknown().describe('The LinkRPC interface schema, including its hash, whether or not it is enabled') }),
        ),
        enable: requestType(
            z.object({
                interfaceIds: z.array(z.string()).min(1),
                persist: z.boolean().optional().describe('Keep it enabled after the service restarts. Default false'),
            }),
            z.object({ enabled: z.array(z.string()) }),
        ),
        disable: requestType(
            z.object({
                interfaceIds: z.array(z.string()).min(1),
                persist: z.boolean().optional().describe('Keep it disabled after the service restarts, even if it is a default. Default false'),
            }),
            z.object({ disabled: z.array(z.string()) }),
        ),
    },
);
