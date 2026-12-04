import * as posix from 'node:path/posix';

export type JsonObject = { readonly [key: string]: unknown };

/** A node of a spec document, addressed by file and JSON pointer. */
export interface SpecNode {
    readonly file: string;
    /** JSON pointer within the file, e.g. `/definitions/Server`. */
    readonly pointer: string;
    readonly value: unknown;
}

/**
 * The OpenAPI documents of one compilation, read lazily by POSIX path relative to a root.
 * References between files (`../common-types/types.json#/definitions/Resource`) are resolved
 * relative to the referring file.
 */
export class SpecSet {
    private readonly _documents = new Map<string, unknown>();

    constructor(private readonly _readFile: (file: string) => string) { }

    document(file: string): JsonObject {
        let document = this._documents.get(file);
        if (document === undefined) {
            document = JSON.parse(this._readFile(file)) as unknown;
            this._documents.set(file, document);
        }
        if (!isObject(document)) throw new Error(`${file}: not a JSON object`);
        return document;
    }

    /** Resolves a `$ref` found in `fromFile`. */
    resolve(ref: string, fromFile: string): SpecNode {
        const hashIndex = ref.indexOf('#');
        const filePart = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
        const pointer = hashIndex === -1 ? '' : decodeURIComponent(ref.slice(hashIndex + 1));
        if (/^[a-z]+:/i.test(filePart)) throw new Error(`${fromFile}: unsupported remote reference ${ref}`);
        const file = filePart === '' ? fromFile : posix.normalize(posix.join(posix.dirname(fromFile), filePart));
        return { file, pointer, value: this.at(file, pointer) };
    }

    at(file: string, pointer: string): unknown {
        let value: unknown = this.document(file);
        if (pointer === '' || pointer === '/') return value;
        for (const segment of pointer.slice(1).split('/')) {
            const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
            if (!isObject(value) && !Array.isArray(value)) throw new Error(`${file}#${pointer}: not found`);
            value = (value as Record<string, unknown>)[key];
            if (value === undefined) throw new Error(`${file}#${pointer}: not found`);
        }
        return value;
    }

    /** Follows `$ref`s until a node without one (parameters and responses may be references). */
    deref(node: SpecNode): SpecNode {
        let current = node;
        for (let depth = 0; isObject(current.value) && typeof current.value.$ref === 'string'; depth++) {
            if (depth > 20) throw new Error(`${node.file}#${node.pointer}: reference cycle`);
            current = this.resolve(current.value.$ref, current.file);
        }
        return current;
    }

    /** The files loaded so far, e.g. to list what a compilation read. */
    get loadedFiles(): readonly string[] {
        return [...this._documents.keys()];
    }
}

export function isObject(value: unknown): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function childPointer(pointer: string, ...keys: readonly (string | number)[]): string {
    return pointer + keys.map(key => '/' + String(key).replace(/~/g, '~0').replace(/\//g, '~1')).join('');
}
