import { describe, expect, it } from 'vitest';
import type { JsonValue } from '@hediet/linkrpc';
import { applyJsonDocumentEdits, diffJsonDocument, parseJsonPointer } from './index';

describe('JSON document edits', () => {
    it('round-trips escaped keys, growing and shrinking arrays, and literal JSON property names within budget', () => {
        const before = { 'a/b': { '~': [1, { message: 'ab' }, false] }, items: [], remove: true };
        const after = { 'a/b': { '~': [1, { message: 'abc' }] }, items: [{ id: 5 }], ['__proto__']: 'ordinary data' };
        const edits = diffJsonDocument(before, after, 8)!;
        expect(edits).toContainEqual({ op: 'append', path: '/a~1b/~0/1/message', value: 'c' });
        expect(applyJsonDocumentEdits(before, edits)).toEqual(after);
        expect(diffJsonDocument(before, after, 2)).toBeUndefined();
        expect(diffJsonDocument(before, structuredClone(before), 0)).toEqual([]);
    });

    it('applies set, remove, append, splice, and insert operations', () => {
        const document: JsonValue = {
            text: 'hello',
            nested: { value: 1, remove: true },
            items: ['a'],
        };

        const result = applyJsonDocumentEdits(document, [
            { op: 'append', path: '/text', value: ' world' },
            { op: 'splice', path: '/text', offset: 6, delete: 5, insert: 'LinkRPC' },
            { op: 'set', path: '/nested/value', value: 2 },
            { op: 'remove', path: '/nested/remove' },
            { op: 'insert', path: '/items', index: -1, value: 'b' },
            { op: 'insert', path: '/items', index: 1, value: 'between' },
        ]);

        expect(result).toEqual({
            text: 'hello LinkRPC',
            nested: { value: 2 },
            items: ['a', 'between', 'b'],
        });
    });

    it('supports replacing the document root', () => {
        expect(applyJsonDocumentEdits({ old: true }, [
            { op: 'set', path: '', value: { current: true } },
        ])).toEqual({ current: true });
    });

    it('applies batches atomically without mutating the source', () => {
        const source: JsonValue = { text: 'before', items: [] };
        expect(() => applyJsonDocumentEdits(source, [
            { op: 'set', path: '/text', value: 'changed' },
            { op: 'append', path: '/items', value: 'invalid' },
        ])).toThrow();
        expect(source).toEqual({ text: 'before', items: [] });
    });

    it('decodes RFC 6901 pointer escapes', () => {
        expect(parseJsonPointer('/a~1b/~0key')).toEqual(['a/b', '~key']);
    });

    it('rejects invalid paths and operation targets', () => {
        expect(() => parseJsonPointer('missing-slash')).toThrow('Invalid JSON Pointer');
        expect(() => applyJsonDocumentEdits({ items: [] }, [
            { op: 'append', path: '/items', value: 'x' },
        ])).toThrow('Append target is not a string');
        expect(() => applyJsonDocumentEdits({ items: [] }, [
            { op: 'insert', path: '/items', index: 2, value: 'x' },
        ])).toThrow('out of bounds');
    });
});
