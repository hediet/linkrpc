import { identityStorageInterface, type LinkRpcConnection } from '@hediet/linkrpc';

export interface SafeParseSchema<T> {
    safeParse(input: unknown): { readonly success: true; readonly data: T } | { readonly success: false; readonly error: { readonly message: string } };
}

export interface ParseSchema<T> {
    parse(input: unknown): T;
}

export interface IKeyValueStorage {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<boolean>;
    list(prefix?: string): Promise<string[]>;
}

export function connectionKeyValueStorage(connection: LinkRpcConnection): IKeyValueStorage {
    const kv = connection.get(identityStorageInterface, { signerOverride: null });
    return {
        async get<T = unknown>(key: string): Promise<T | undefined> {
            const { value } = await kv.get({ key });
            return value as T | undefined;
        },
        async set(key: string, value: unknown): Promise<void> {
            await kv.set({ key, value });
        },
        async delete(key: string): Promise<boolean> {
            const { existed } = await kv.delete({ key });
            return existed;
        },
        async list(prefix?: string): Promise<string[]> {
            const { keys } = await kv.list(prefix === undefined ? {} : { prefix });
            return keys;
        },
    };
}

export async function readValidated<T>(
    storage: IKeyValueStorage,
    key: string,
    schema: SafeParseSchema<T>,
    onWarn: (message: string) => void = () => {},
): Promise<T | undefined> {
    const raw = await storage.get(key);
    if (raw === undefined) return undefined;
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
        onWarn(`kv value at '${key}' failed validation: ${parsed.error.message}`);
        return undefined;
    }
    return parsed.data;
}

export class InMemoryKeyValueStorage implements IKeyValueStorage {
    private readonly _map = new Map<string, string>();

    get<T = unknown>(key: string): Promise<T | undefined> {
        const raw = this._map.get(key);
        return Promise.resolve(raw === undefined ? undefined : (JSON.parse(raw) as T));
    }

    set(key: string, value: unknown): Promise<void> {
        this._map.set(key, JSON.stringify(value));
        return Promise.resolve();
    }

    delete(key: string): Promise<boolean> {
        return Promise.resolve(this._map.delete(key));
    }

    list(prefix?: string): Promise<string[]> {
        const keys = [...this._map.keys()];
        return Promise.resolve(prefix ? keys.filter((k) => k.startsWith(prefix)) : keys);
    }
}

export class PersistentSettings<T> {
    public static async load<T>(
        storage: Pick<IKeyValueStorage, 'get' | 'set'>,
        key: string,
        schema: ParseSchema<T>,
        defaults: T,
    ): Promise<PersistentSettings<T>> {
        const stored = await storage.get(key);
        return new PersistentSettings(storage, key, schema, schema.parse(stored === undefined ? defaults : stored));
    }

    private _writes: Promise<void> = Promise.resolve();

    private constructor(
        private readonly _storage: Pick<IKeyValueStorage, 'get' | 'set'>,
        private readonly _key: string,
        private readonly _schema: ParseSchema<T>,
        private _value: T,
    ) {}

    get(): T {
        return structuredClone(this._value);
    }

    set(value: T): Promise<void> {
        const parsed = this._schema.parse(value);
        const result = this._writes.then(async () => {
            await this._storage.set(this._key, parsed);
            this._value = parsed;
        });
        this._writes = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }
}
