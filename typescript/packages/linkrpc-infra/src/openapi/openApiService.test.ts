import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeCatalog } from './catalogWriter';
import { compileOpenApi } from './compiler';
import { SpecSet } from './specSet';
import { Catalog } from './catalog';
import { OpenApiService, type InterfaceRegistry } from './openApiService';

function spec(group: string) {
    return {
        swagger: '2.0',
        info: { title: group, version: '1' },
        paths: { [`/${group}`]: { get: { operationId: `${group}_List`, responses: { 200: { description: 'OK', schema: { type: 'object' } } } } } },
    };
}

async function createService(directory: string) {
    const files: Record<string, unknown> = { 'a.json': spec('A'), 'b.json': spec('B'), 'c.json': spec('C') };
    const compiled = compileOpenApi(
        new SpecSet(file => JSON.stringify(files[file])),
        ['a', 'b', 'c'].map(id => ({ id, version: '1', files: [`${id}.json`] })),
        { source: {}, load: 'onDemand', defaultEnabled: ['a'] },
    );
    await writeCatalog(path.join(directory, 'catalog'), compiled);
    const registered = new Set<string>();
    const registry: InterfaceRegistry = {
        register: definition => {
            registered.add(definition.info.id);
            return { dispose: () => registered.delete(definition.info.id) };
        },
    };
    const service = await OpenApiService.create({
        catalog: await Catalog.load(path.join(directory, 'catalog')),
        adapterFor: () => ({ baseUrl: 'https://example.com', transport: { send: () => Promise.reject(new Error('no requests')) } }),
        statePath: path.join(directory, 'state', 'openapi-state.json'),
    });
    await service.attach(registry);
    return { service, registered: () => [...registered].sort() };
}

describe('OpenApiService', () => {
    it('registers defaults, enables on demand and keeps persistent choices across restarts', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'openapi-service-'));
        const first = await createService(directory);
        expect(first.registered()).toEqual(['a', 'openapi.catalog']);

        await first.service.enable(['b'], false);
        await first.service.enable(['c'], true);
        await first.service.disable(['a'], true);
        expect(first.registered()).toEqual(['b', 'c', 'openapi.catalog']);
        expect(JSON.parse(await readFile(path.join(directory, 'state', 'openapi-state.json'), 'utf8'))).toEqual({ enabled: ['c'], disabled: ['a'] });

        const restarted = await createService(directory);
        expect(restarted.registered()).toEqual(['c', 'openapi.catalog']);
        await expect(restarted.service.enable(['missing'], false)).rejects.toThrow('Unknown interfaces: missing');
    });
});
