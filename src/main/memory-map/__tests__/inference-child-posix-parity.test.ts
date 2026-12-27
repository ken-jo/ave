import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { posixExecutableReadRoot } from '../../../shared/posix-executable-read-root.js';
import { hostExecutable } from '../../host-resources.js';
import { MemoryMapHostError } from '../errors.js';
import { runInferenceChild } from '../inference-child.js';
import { MODEL_FILES } from '../model-manifest.js';

const state = vi.hoisted(() => ({
  assertReady: vi.fn(),
  offlineSpawn: vi.fn(),
}));
vi.mock('../local-runtime.js', async importOriginal => ({
  ...await importOriginal<typeof import('../local-runtime.js')>(),
  assertLocalEmbeddingRuntime: state.assertReady,
  refreshLocalInferenceAdmission: async () => ({}),
}));
vi.mock('../../../permissions/os-sandbox.js', () => ({ isOfflineHolderConfinementActive: () => true }));
vi.mock('../../../sandbox/wrap-bundled-command.js', () => ({
  spawnLinuxOfflineHolder: state.offlineSpawn,
  spawnSeatbeltOfflineHolder: state.offlineSpawn,
}));
vi.mock('../model-manifest.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../model-manifest.js')>();
  return { ...actual, MODEL_FILES: actual.MODEL_FILES.map(file => ({
    ...file, bytes: 1, sha256: createHash('sha256').update('a').digest('hex'),
  })) };
});

it.runIf(process.platform === 'linux' || process.platform === 'darwin')('finishes an already confined inference without rereading readiness', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'inference-readiness-'));
  let ready = true;
  let readsAtSpawn = 0;
  state.assertReady.mockImplementation(() => {
    if (!ready) throw new MemoryMapHostError('local-runtime-unavailable');
    return 'offline-sandbox';
  });
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout, stdin, stderr: new PassThrough(), exitCode: null, signalCode: null, kill: vi.fn(),
  });
  child.kill.mockImplementation(() => child.emit('close'));
  const start = () => {
    readsAtSpawn = state.assertReady.mock.calls.length;
    ready = false;
    setImmediate(() => stdout.write('{"kind":"result","value":"fixture-result"}\n'));
  };
  state.offlineSpawn.mockImplementation(async () => {
    start();
    return { process: { ...child, completion: new Promise(() => {}) }, release: async () => child.kill() };
  });
  try {
    await Promise.all(MODEL_FILES.map(file => writeFile(join(folder, file.name), 'a')));
    await expect(runInferenceChild(folder, { kind: 'embed', text: 'fixture' }, new AbortController().signal))
      .resolves.toBe('fixture-result');
    expect(state.assertReady).toHaveBeenCalledTimes(readsAtSpawn);
    expect(readsAtSpawn).toBe(1);
    // Without this grant the child reads its own runtime only while the sandbox's carve reaches the app's folder.
    const command = hostExecutable();
    expect(state.offlineSpawn).toHaveBeenCalledWith(expect.objectContaining({ command, readRoots: [posixExecutableReadRoot(command)] }));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
