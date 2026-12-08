import { defineConfig } from 'tsdown';
import { fileURLToPath } from 'node:url';

export default defineConfig({
    entry: {
        'index': 'src/index.ts',
        'cli': 'src/cli.ts',
    },
    format: 'esm',
    platform: 'node',
    target: 'node22',
    sourcemap: true,
    clean: true,
    dts: true,
    alias: {
        '@hediet/linkrpc-hub-daemon/client': fileURLToPath(new URL('../linkrpc-hub-daemon/src/client.ts', import.meta.url)),
    },
    outExtensions: () => ({ js: '.js', dts: '.d.ts' }),
    deps: {
        alwaysBundle: ['@hediet/linkrpc-hub-daemon'],
    },
    outputOptions: {
        chunkFileNames: 'chunks/[name]-[hash].js',
    },
});
