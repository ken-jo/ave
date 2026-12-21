import { rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalModelManager } from '../model-manager.js';
import { LocalModelManager as WindowsLocalModelManager } from '../model-manager-win32.js';
import { createModelManagerFixtures } from './model-manager-fixtures.js';

const reads = vi.hoisted(() => ({ count: 0 }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, createReadStream: ((...args: Parameters<typeof actual.createReadStream>) => { reads.count++; return actual.createReadStream(...args); }) as typeof actual.createReadStream };
});

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

describe.each([
  ['posix', LocalModelManager],
  ['windows', WindowsLocalModelManager as unknown as typeof LocalModelManager],
] as const)('%s verified model folder cache', (_, Manager) => {
  const { fixture } = createModelManagerFixtures(Manager, roots);

  it('hashes once while the files keep their identity, and again when a file is rewritten', async () => {
    const f = await fixture();
    expect(await f.manager.download()).toMatchObject({ status: 'ready' });
    reads.count = 0;
    const folder = await f.manager.validatedPath();
    expect(reads.count).toBe(1);
    expect(await f.manager.validatedPath()).toBe(folder);
    expect(await f.manager.validatedPath()).toBe(folder);
    expect(reads.count).toBe(1);

    // Same size, same modify time: only the change time and the bytes differ, and the hash runs again and refuses them.
    const weights = join(folder, 'weights.bin');
    await writeFile(weights, 'wrong');
    await utimes(weights, new Date(0), new Date(0));
    await expect(f.manager.validatedPath()).rejects.toMatchObject({ code: 'model-integrity-failed' });
    expect(reads.count).toBe(2);
    await writeFile(weights, 'model');
    expect(await f.manager.validatedPath()).toBe(folder);
    expect(reads.count).toBe(3);
  });

  it('stops a hash on abort and keeps no verdict from it', async () => {
    const f = await fixture();
    expect(await f.manager.download()).toMatchObject({ status: 'ready' });
    const aborted = new AbortController();
    aborted.abort(new Error('turn ended'));
    reads.count = 0;
    await expect(f.manager.validatedPath(aborted.signal)).rejects.toThrow('turn ended');
    expect(reads.count).toBe(0);
    await f.manager.validatedPath();
    expect(reads.count).toBe(1);
  });

  it('drops the verdict when the configured folder changes', async () => {
    const f = await fixture();
    expect(await f.manager.download()).toMatchObject({ status: 'ready' });
    const folder = await f.manager.validatedPath();
    f.setSaved(join(f.root, 'elsewhere'));
    await expect(f.manager.validatedPath()).rejects.toMatchObject({ code: 'model-integrity-failed' });
    f.setSaved(folder);
    reads.count = 0;
    expect(await f.manager.validatedPath()).toBe(folder);
    expect(reads.count).toBe(1);
  });
});
