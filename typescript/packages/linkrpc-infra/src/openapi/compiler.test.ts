import { describe, expect, it } from 'vitest';
import { compileOpenApi } from './compiler';
import { expandInterface } from './expandInterface';
import { SpecSet } from './specSet';

const common = {
    swagger: '2.0',
    info: { title: 'common', version: '1.0' },
    paths: {},
    definitions: {
        Resource: {
            type: 'object',
            properties: {
                id: { type: 'string', readOnly: true },
                name: { type: 'string', readOnly: true },
                tags: { type: 'object', additionalProperties: { type: 'string' } },
            },
        },
        ErrorResponse: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' } } } } },
    },
};

const service = {
    swagger: '2.0',
    info: { title: 'Pets', version: '2026-01-01' },
    paths: {
        '/subscriptions/{subscriptionId}/providers/Pets/pets': {
            get: {
                operationId: 'Pets_ListBySubscription',
                'x-ms-pageable': { nextLinkName: 'nextLink' },
                parameters: [
                    { name: 'subscriptionId', in: 'path', required: true, type: 'string' },
                    { name: 'api-version', in: 'query', required: true, type: 'string' },
                    { name: '$filter', in: 'query', type: 'string', description: 'OData filter.' },
                ],
                responses: { 200: { description: 'OK', schema: { $ref: '#/definitions/PetList' } } },
            },
        },
        '/subscriptions/{subscriptionId}/providers/Pets/pets/{petName}': {
            parameters: [
                { name: 'subscriptionId', in: 'path', required: true, type: 'string' },
                { name: 'petName', in: 'path', required: true, type: 'string', 'x-ms-skip-url-encoding': true },
                { name: 'api-version', in: 'query', required: true, type: 'string' },
            ],
            put: {
                operationId: 'Pets_CreateOrUpdate',
                'x-ms-long-running-operation': true,
                'x-ms-long-running-operation-options': { 'final-state-via': 'azure-async-operation' },
                parameters: [{ name: 'parameters', in: 'body', required: true, schema: { $ref: '#/definitions/Pet' } }],
                responses: { 200: { description: 'OK', schema: { $ref: '#/definitions/Pet' } }, 201: { description: 'Created', schema: { $ref: '#/definitions/Pet' } } },
            },
            head: { operationId: 'Pets_CheckExistence', responses: { 204: { description: 'Exists' }, 404: { description: 'Missing' } } },
            delete: {
                operationId: 'Pets_Delete',
                'x-ms-long-running-operation': true,
                responses: { 202: { description: 'Accepted' }, 204: { description: 'Gone' } },
            },
        },
        '/upload': {
            post: { operationId: 'Upload', consumes: ['multipart/form-data'], parameters: [{ name: 'file', in: 'formData', type: 'file' }], responses: { 200: { description: 'OK' } } },
        },
    },
    definitions: {
        Pet: {
            allOf: [{ $ref: './common.json#/definitions/Resource' }],
            properties: { properties: { $ref: '#/definitions/Animal' } },
            required: ['properties'],
        },
        Animal: {
            type: 'object',
            discriminator: 'kind',
            properties: { kind: { type: 'string' }, age: { type: 'integer', format: 'int32', 'x-nullable': true } },
            required: ['kind'],
        },
        Dog: { 'x-ms-discriminator-value': 'dog', allOf: [{ $ref: '#/definitions/Animal' }], properties: { barks: { type: 'boolean' } } },
        PetList: { type: 'object', properties: { value: { type: 'array', items: { $ref: '#/definitions/Pet' } }, nextLink: { type: 'string' } } },
    },
};

function specSet(files: Record<string, unknown>): SpecSet {
    return new SpecSet(file => {
        if (!(file in files)) throw new Error(`no file ${file}`);
        return JSON.stringify(files[file]);
    });
}

describe('compileOpenApi', () => {
    const specs = specSet({ 'specs/common.json': common, 'specs/pets.json': service });
    const result = compileOpenApi(specs, [{ id: 'test.pets', version: 'v1', files: ['specs/pets.json'] }], { source: {}, load: 'all', defaultEnabled: [] });

    it('maps operations to members and bindings, skipping unsupported ones', () => {
        expect({
            index: result.index.interfaces[0]!.methods,
            skipped: result.skipped,
            bindings: Object.fromEntries(Object.entries(result.interfaces[0]!.methods).map(([name, method]) => [name, method.binding])),
        }).toMatchInlineSnapshot(`
          {
            "bindings": {
              "pets.checkExistence": {
                "fixedQuery": {
                  "api-version": "2026-01-01",
                },
                "method": "HEAD",
                "params": [
                  {
                    "in": "path",
                    "name": "subscriptionId",
                    "wireName": "subscriptionId",
                  },
                  {
                    "in": "path",
                    "name": "petName",
                    "skipEncoding": true,
                    "wireName": "petName",
                  },
                ],
                "path": "/subscriptions/{subscriptionId}/providers/Pets/pets/{petName}",
              },
              "pets.createOrUpdate": {
                "fixedQuery": {
                  "api-version": "2026-01-01",
                },
                "lro": {
                  "finalStateVia": "azure-async-operation",
                },
                "method": "PUT",
                "params": [
                  {
                    "in": "path",
                    "name": "subscriptionId",
                    "wireName": "subscriptionId",
                  },
                  {
                    "in": "path",
                    "name": "petName",
                    "skipEncoding": true,
                    "wireName": "petName",
                  },
                  {
                    "in": "body",
                    "name": "body",
                    "wireName": "body",
                  },
                ],
                "path": "/subscriptions/{subscriptionId}/providers/Pets/pets/{petName}",
              },
              "pets.delete": {
                "fixedQuery": {
                  "api-version": "2026-01-01",
                },
                "lro": {
                  "finalStateVia": "location",
                },
                "method": "DELETE",
                "params": [
                  {
                    "in": "path",
                    "name": "subscriptionId",
                    "wireName": "subscriptionId",
                  },
                  {
                    "in": "path",
                    "name": "petName",
                    "skipEncoding": true,
                    "wireName": "petName",
                  },
                ],
                "path": "/subscriptions/{subscriptionId}/providers/Pets/pets/{petName}",
              },
              "pets.listBySubscription": {
                "fixedQuery": {
                  "api-version": "2026-01-01",
                },
                "method": "GET",
                "pageable": {
                  "itemName": "value",
                  "nextLinkName": "nextLink",
                },
                "params": [
                  {
                    "in": "path",
                    "name": "subscriptionId",
                    "wireName": "subscriptionId",
                  },
                  {
                    "in": "query",
                    "name": "filter",
                    "wireName": "$filter",
                  },
                ],
                "path": "/subscriptions/{subscriptionId}/providers/Pets/pets",
              },
            },
            "index": [
              {
                "httpMethod": "GET",
                "name": "pets.listBySubscription",
                "path": "/subscriptions/{subscriptionId}/providers/Pets/pets",
              },
              {
                "httpMethod": "PUT",
                "name": "pets.createOrUpdate",
                "path": "/subscriptions/{subscriptionId}/providers/Pets/pets/{petName}",
              },
              {
                "httpMethod": "DELETE",
                "name": "pets.delete",
                "path": "/subscriptions/{subscriptionId}/providers/Pets/pets/{petName}",
              },
              {
                "httpMethod": "HEAD",
                "name": "pets.checkExistence",
                "path": "/subscriptions/{subscriptionId}/providers/Pets/pets/{petName}",
              },
            ],
            "skipped": [
              {
                "interfaceId": "test.pets",
                "operation": "Upload",
                "reason": "form-data parameters",
              },
            ],
          }
        `);
    });

    it('flattens allOf, drops read-only input properties and expands polymorphic types', () => {
        const { schema } = expandInterface(result.interfaces[0]!, result.types);
        const method = schema.methods['pets.createOrUpdate']!;
        expect({ params: method.params, result: method.result, components: schema.components!.schemas }).toMatchInlineSnapshot(`
          {
            "components": {
              "Animal": {
                "discriminator": {
                  "propertyName": "kind",
                },
                "oneOf": [
                  {
                    "$ref": "#/components/schemas/AnimalBase",
                  },
                  {
                    "$ref": "#/components/schemas/Dog",
                  },
                ],
              },
              "AnimalBase": {
                "additionalProperties": true,
                "properties": {
                  "age": {
                    "anyOf": [
                      {
                        "format": "int32",
                        "type": "integer",
                      },
                      {
                        "type": "null",
                      },
                    ],
                  },
                  "kind": {
                    "type": "string",
                  },
                },
                "required": [
                  "kind",
                ],
                "type": "object",
              },
              "AnimalBaseInput": {
                "additionalProperties": false,
                "properties": {
                  "age": {
                    "anyOf": [
                      {
                        "format": "int32",
                        "type": "integer",
                      },
                      {
                        "type": "null",
                      },
                    ],
                  },
                  "kind": {
                    "type": "string",
                  },
                },
                "required": [
                  "kind",
                ],
                "type": "object",
              },
              "AnimalInput": {
                "discriminator": {
                  "propertyName": "kind",
                },
                "oneOf": [
                  {
                    "$ref": "#/components/schemas/AnimalBaseInput",
                  },
                  {
                    "$ref": "#/components/schemas/DogInput",
                  },
                ],
              },
              "Dog": {
                "additionalProperties": true,
                "properties": {
                  "age": {
                    "anyOf": [
                      {
                        "format": "int32",
                        "type": "integer",
                      },
                      {
                        "type": "null",
                      },
                    ],
                  },
                  "barks": {
                    "type": "boolean",
                  },
                  "kind": {
                    "const": "dog",
                  },
                },
                "required": [
                  "kind",
                ],
                "type": "object",
              },
              "DogInput": {
                "additionalProperties": false,
                "properties": {
                  "age": {
                    "anyOf": [
                      {
                        "format": "int32",
                        "type": "integer",
                      },
                      {
                        "type": "null",
                      },
                    ],
                  },
                  "barks": {
                    "type": "boolean",
                  },
                  "kind": {
                    "const": "dog",
                  },
                },
                "required": [
                  "kind",
                ],
                "type": "object",
              },
              "HttpError": {
                "additionalProperties": false,
                "description": "An HTTP error response.",
                "properties": {
                  "body": true,
                  "code": {
                    "description": "The service's error code, e.g. ResourceNotFound.",
                    "type": "string",
                  },
                  "message": {
                    "type": "string",
                  },
                  "status": {
                    "type": "integer",
                  },
                },
                "required": [
                  "status",
                  "message",
                ],
                "type": "object",
              },
              "Pet": {
                "additionalProperties": true,
                "properties": {
                  "id": {
                    "type": "string",
                  },
                  "name": {
                    "type": "string",
                  },
                  "properties": {
                    "$ref": "#/components/schemas/Animal",
                  },
                  "tags": {
                    "additionalProperties": {
                      "type": "string",
                    },
                    "type": "object",
                  },
                },
                "required": [
                  "properties",
                ],
                "type": "object",
              },
              "PetInput": {
                "additionalProperties": false,
                "properties": {
                  "properties": {
                    "$ref": "#/components/schemas/AnimalInput",
                  },
                  "tags": {
                    "additionalProperties": {
                      "type": "string",
                    },
                    "type": "object",
                  },
                },
                "required": [
                  "properties",
                ],
                "type": "object",
              },
            },
            "params": {
              "additionalProperties": false,
              "properties": {
                "body": {
                  "$ref": "#/components/schemas/PetInput",
                },
                "petName": {
                  "type": "string",
                },
                "subscriptionId": {
                  "type": "string",
                },
              },
              "required": [
                "subscriptionId",
                "petName",
                "body",
              ],
              "type": "object",
            },
            "result": {
              "$ref": "#/components/schemas/Pet",
            },
          }
        `);
    });

    it('stores a type shared by several interfaces once, including recursive types', () => {
        const tree = (description: string) => ({
            swagger: '2.0',
            info: { title: 't', version: '1' },
            paths: {
                '/tree': {
                    get: {
                        operationId: 'Tree_Get',
                        responses: { 200: { description: 'OK', schema: { $ref: '#/definitions/Node' } } },
                    },
                },
            },
            definitions: { Node: { type: 'object', description, properties: { children: { type: 'array', items: { $ref: '#/definitions/Node' } } } } },
        });
        const compiled = compileOpenApi(
            specSet({ 'a.json': tree('A tree node.'), 'b.json': tree('A tree node.'), 'c.json': tree('Another node.') }),
            [{ id: 'a', version: '1', files: ['a.json'] }, { id: 'b', version: '1', files: ['b.json'] }, { id: 'c', version: '1', files: ['c.json'] }],
            { source: {}, load: 'all', defaultEnabled: [] },
        );
        const resultRef = (index: number) => (compiled.interfaces[index]!.methods['tree.get']!.result as { $ref: string }).$ref;
        expect({ types: Object.keys(compiled.types).length, aEqualsB: resultRef(0) === resultRef(1), aEqualsC: resultRef(0) === resultRef(2) })
            .toMatchInlineSnapshot(`
              {
                "aEqualsB": true,
                "aEqualsC": false,
                "types": 2,
              }
            `);
    });
});
