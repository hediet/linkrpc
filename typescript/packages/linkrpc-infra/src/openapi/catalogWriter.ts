import { mkdir, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { catalogFiles } from './catalogFormat';
import type { CompileResult } from './compiler';

/** Writes a compiled catalog into an empty (or replaced) directory. */
export async function writeCatalog(directory: string, result: CompileResult): Promise<void> {
    await rm(directory, { recursive: true, force: true });
    await mkdir(path.join(directory, 'interfaces'), { recursive: true });
    await writeFile(path.join(directory, catalogFiles.index), JSON.stringify(result.index));
    await writeFile(path.join(directory, catalogFiles.types), JSON.stringify(result.types));
    for (const compiled of result.interfaces) {
        await writeFile(path.join(directory, catalogFiles.interfaceFile(compiled.id)), JSON.stringify(compiled));
    }
}
