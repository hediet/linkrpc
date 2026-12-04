import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import {
    catalogFiles,
    type CatalogIndex, type CompiledInterface, type HttpMethod, type InterfaceIndexEntry, type TypeTable,
} from './catalogFormat';
import { expandInterface, type ExpandedInterface } from './expandInterface';

export interface SearchHit {
    readonly interfaceId: string;
    readonly member: string;
    readonly httpMethod: HttpMethod;
    readonly path: string;
    readonly summary?: string;
}

/**
 * A compiled catalog directory (see {@link CatalogIndex}). Only the index is read up front; an
 * interface file and the shared type table are read when an interface is first expanded.
 */
export class Catalog {
    static async load(directory: string): Promise<Catalog> {
        const index = JSON.parse(await readFile(path.join(directory, catalogFiles.index), 'utf8')) as CatalogIndex;
        if (index.formatVersion !== 1) throw new Error(`${directory}: unsupported catalog format ${String(index.formatVersion)}`);
        return new Catalog(directory, index);
    }

    private readonly _byId: ReadonlyMap<string, InterfaceIndexEntry>;
    private _types: Promise<TypeTable> | undefined;
    private _releaseTypes: NodeJS.Timeout | undefined;

    private constructor(
        private readonly _directory: string,
        readonly index: CatalogIndex,
    ) {
        this._byId = new Map(index.interfaces.map(entry => [entry.id, entry]));
    }

    get(interfaceId: string): InterfaceIndexEntry | undefined {
        return this._byId.get(interfaceId);
    }

    /** Methods whose interface, name, path or summary contain every word of `text` (case-insensitive). */
    search(text: string, limit: number): SearchHit[] {
        const words = text.toLowerCase().split(/\s+/).filter(word => word !== '');
        const hits: { hit: SearchHit; score: number }[] = [];
        for (const entry of this.index.interfaces) {
            const interfaceText = `${entry.id} ${entry.title ?? ''}`.toLowerCase();
            for (const method of entry.methods) {
                const nameText = `${method.name} ${method.path}`.toLowerCase();
                const summaryText = (method.summary ?? '').toLowerCase();
                let score = 0;
                const allMatch = words.every(word => {
                    const inName = nameText.includes(word);
                    const inInterface = interfaceText.includes(word);
                    const inSummary = summaryText.includes(word);
                    score += (inName ? 3 : 0) + (inInterface ? 2 : 0) + (inSummary ? 1 : 0);
                    return inName || inInterface || inSummary;
                });
                if (!allMatch) continue;
                hits.push({
                    score,
                    hit: {
                        interfaceId: entry.id,
                        member: method.name,
                        httpMethod: method.httpMethod,
                        path: method.path,
                        ...(method.summary === undefined ? {} : { summary: method.summary }),
                    },
                });
            }
        }
        hits.sort((a, b) => b.score - a.score);
        return hits.slice(0, limit).map(entry => entry.hit);
    }

    async expand(interfaceId: string): Promise<ExpandedInterface> {
        if (!this._byId.has(interfaceId)) throw new Error(`Unknown interface ${interfaceId}`);
        const [compiled, types] = await Promise.all([
            readFile(path.join(this._directory, catalogFiles.interfaceFile(interfaceId)), 'utf8').then(text => JSON.parse(text) as CompiledInterface),
            this._loadTypes(),
        ]);
        return expandInterface(compiled, types);
    }

    private _loadTypes(): Promise<TypeTable> {
        if (this._types === undefined) {
            this._types = readFile(path.join(this._directory, catalogFiles.types), 'utf8').then(text => JSON.parse(text) as TypeTable);
            this._types.catch(() => { this._types = undefined; });
        }
        // Expansions usually come in bursts (startup, an enable call); the table is large, so let it go afterwards.
        clearTimeout(this._releaseTypes);
        this._releaseTypes = setTimeout(() => { this._types = undefined; }, 30_000);
        this._releaseTypes.unref();
        return this._types;
    }
}
