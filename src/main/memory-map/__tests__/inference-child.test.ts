import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../__tests__/support/deferred.js';
import { setProcessPlatform } from '../../../__tests__/support/process-platform.js';
import { runInferenceChild } from '../inference-child.js';
import { MAX_INFERENCE_TASK_BYTES } from '../inference-request.js';
import { assertLocalEmbeddingRuntime } from '../local-runtime.js';
import { MODEL_FILES } from '../model-manifest.js';

const { offline, linuxOffline, holderRoute } = vi.hoisted(() => ({
  offline: vi.fn(), linuxOffline: vi.fn(), holderRoute: { on: true },
}));
vi.mock('../../../permissions/asrt-sandbox.js', () => ({ isOfflineHolderConfinementActive: () => holderRoute.on }));
vi.mock('../../../sandbox/wrap-bundled-command.js', () => ({ spawnSeatbeltOfflineHolder: offline, spawnLinuxOfflineHolder: linuxOffline }));
vi.mock('../local-runtime.js', () => ({ assertLocalEmbeddingRuntime: vi.fn() }));
vi.mock('../model-manifest.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../model-manifest.js')>();
  return { ...actual, MODEL_FILES: actual.MODEL_FILES.map(file => ({
    ...file, bytes: 131081, sha256: createHash('sha256').update(Buffer.alloc(131081)).digest('hex'),
  })) };
});

const HOST_PLATFORM = process.platform;
let folder: string;
const TASK = { kind: 'embed', text: 'fixture' } as const;
const TASK_BYTES = Buffer.from(JSON.stringify(TASK));
const MODEL_BYTES = MODEL_FILES.slice(0, 3).map(file => Buffer.alloc(file.bytes));
const REQUEST_PREFIX = Buffer.alloc(16);
[TASK_BYTES, ...MODEL_BYTES].forEach((bytes, index) => { REQUEST_PREFIX.writeUInt32BE(bytes.length, index * 4); });
const REQUEST_FRAME = Buffer.concat([REQUEST_PREFIX, TASK_BYTES, ...MODEL_BYTES]);

beforeEach(async () => {
  setProcessPlatform('darwin');
  holderRoute.on = true;
  offline.mockReset();
  linuxOffline.mockReset();
  folder = await mkdtemp(join(tmpdir(), 'inference-stream-'));
  for (const file of MODEL_FILES) writeFileSync(join(folder, file.name), Buffer.alloc(file.bytes));
});

afterEach(async () => {
  setProcessPlatform(HOST_PLATFORM);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(folder, { recursive: true, force: true });
});

function serveReply(beforeWrite?: (received: number) => void) {
  let received = 0;
  const stdout = new PassThrough();
  const completed = vi.fn();
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      beforeWrite?.(received);
      received += chunk.length;
      if (received === REQUEST_FRAME.length) {
        completed();
        stdout.write('{"kind":"result","value":"embedded"}\n');
      }
      callback();
    },
  });
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr: new PassThrough(), exitCode: null, signalCode: null, kill: vi.fn(),
  });
  child.kill.mockImplementation(() => child.emit('close'));
  const holder = {
    process: { ...child, completion: new Promise(() => {}) },
    release: vi.fn(async () => { child.kill(); }),
  };
  offline.mockResolvedValue(holder);
  linuxOffline.mockResolvedValue(holder);
  return { child, completed, holder };
}

describe('inference model stream', () => {
  describe.each(['linux', 'darwin'] as const)('request settlement on %s', platform => {
    beforeEach(() => { setProcessPlatform(platform); });

    it.each(['result', 'cancellation'] as const)('observes %s on the second microtask after stopping the child', async outcome => {
      const { child } = serveReply();
      const controller = new AbortController();
      const observed = vi.fn();
      const request = runInferenceChild(folder, TASK, controller.signal).then(observed, observed);
      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (outcome === 'result') child.stdout.write('{"kind":"result","value":"embedded"}\n');
        else controller.abort();

        expect(child.kill).toHaveBeenCalledOnce();
        await Promise.resolve();
        expect(observed).not.toHaveBeenCalled();
        await Promise.resolve();
        expect(observed).toHaveBeenCalledWith(outcome === 'result' ? 'embedded' : new Error('Memory worker cancelled'));
      } finally {
        await request;
      }
    });

    it('observes a preflight rejection on the first microtask', async () => {
      const failure = new Error('runtime unavailable');
      vi.mocked(assertLocalEmbeddingRuntime).mockImplementationOnce(() => { throw failure; });
      const rejected = vi.fn();
      const request = runInferenceChild(folder, TASK, new AbortController().signal).catch(rejected);

      await Promise.resolve();
      expect(rejected).toHaveBeenCalledWith(failure);
      await request;
    });

    it('observes a spawn rejection on the third microtask', async () => {
      const failure = new Error('launcher unavailable');
      (platform === "linux" ? linuxOffline : offline).mockRejectedValueOnce(failure);
      const rejected = vi.fn();
      const request = runInferenceChild(folder, TASK, new AbortController().signal).catch(rejected);

      await Promise.resolve();
      await Promise.resolve();
      expect(rejected).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(rejected).toHaveBeenCalledWith(failure);
      await request;
    });

    it('returns a rejected promise with the reason from an already aborted signal', async () => {
      const reason = new Error('cancelled before inference');
      await expect(runInferenceChild(folder, TASK, AbortSignal.abort(reason))).rejects.toBe(reason);
      expect(offline).not.toHaveBeenCalled();
      expect(linuxOffline).not.toHaveBeenCalled();
    });
  });

  it.each(['linux', 'darwin'] as const)('settles cancellation on %s while holder release is pending', async platform => {
    setProcessPlatform(platform);
    const { holder } = serveReply();
    const release = deferred<void>();
    holder.release.mockReturnValueOnce(release.promise);
    const controller = new AbortController();
    const outcome = vi.fn();
    const request = runInferenceChild(folder, TASK, controller.signal).catch(outcome);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      controller.abort();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(outcome).toHaveBeenCalledWith(new Error('Memory worker cancelled'));
      expect(holder.release).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await request;
    }
  });

  it('cancels a request whose holder finishes starting after cancellation', async () => {
    const { holder } = serveReply();
    const starting = deferred<typeof holder>();
    offline.mockReturnValueOnce(starting.promise);
    const controller = new AbortController();
    const request = runInferenceChild(folder, TASK, controller.signal);
    const outcome = expect(request).rejects.toThrow('Memory worker cancelled');
    controller.abort();
    expect(holder.release).not.toHaveBeenCalled();
    starting.resolve(holder);
    await outcome;
    expect(holder.release).toHaveBeenCalledOnce();
  });

  it('preserves the holder startup failure and opens no other route', async () => {
    const failure = new Error('Fixture holder startup failed');
    offline.mockRejectedValueOnce(failure);
    await expect(runInferenceChild(folder, TASK, new AbortController().signal)).rejects.toBe(failure);
    expect(offline).toHaveBeenCalledOnce();
    expect(linuxOffline).not.toHaveBeenCalled();
  });

  it.each([
    { platform: 'darwin', holder: offline },
    { platform: 'linux', holder: linuxOffline },
  ] as const)('streams inference through the proven $platform offline holder at the entry shared by attended and headless runs', async ({ platform, holder }) => {
    setProcessPlatform(platform);
    vi.stubEnv('NODE_CHANNEL_FD', '3');
    const { child, completed } = serveReply();
    const requestWrite = vi.spyOn(child.stdin, 'write');
    const released = deferred<void>();
    const release = vi.fn(() => released.promise);
    holder.mockResolvedValueOnce({ process: { stdin: child.stdin, stdout: child.stdout, stderr: new PassThrough(), completion: new Promise(() => {}) }, release });
    const outcome = vi.fn();
    const request = runInferenceChild(folder, TASK, new AbortController().signal).then(outcome, outcome);
    try {
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(outcome).toHaveBeenCalledWith('embedded');
    } finally {
      released.resolve();
      await request;
    }
    expect(completed).toHaveBeenCalledOnce();
    expect(Buffer.concat(requestWrite.mock.calls.map(([chunk]) => chunk as Buffer))).toEqual(REQUEST_FRAME);
    expect(holder.mock.calls[0]?.[0].baseEnv).not.toHaveProperty('NODE_CHANNEL_FD');
    expect(holder === linuxOffline ? offline : linuxOffline).not.toHaveBeenCalled();
    expect(holder).toHaveBeenCalledWith(expect.objectContaining({ label: 'memory-map-inference', command: process.execPath,
      baseEnv: expect.objectContaining({ ELECTRON_RUN_AS_NODE: '1' }) }));
    expect(release).toHaveBeenCalledOnce();
  });

  it('refuses an oversized UTF-8 task before allocating its wire buffer or launching the child', async () => {
    const batch = { kind: 'embed-batch' as const, texts: ['한글'], jobId: 'job' };
    const taskJson = JSON.stringify(batch);
    const measure = Buffer.byteLength;
    const byteLength = vi.spyOn(Buffer, 'byteLength').mockImplementation((value, encoding) =>
      value === taskJson ? MAX_INFERENCE_TASK_BYTES + 1 : measure(value, encoding));
    await expect(runInferenceChild(folder, batch, new AbortController().signal)).rejects.toMatchObject({ code: 'catalog-too-large' });
    expect(byteLength).toHaveBeenCalledWith(taskJson, 'utf8');
    expect(offline).not.toHaveBeenCalled();
    expect(linuxOffline).not.toHaveBeenCalled();
  });

  it('refuses a file with a mismatched manifest length before writing any frame bytes', async () => {
    appendFileSync(join(folder, MODEL_FILES[1].name), 'x');
    const { child } = serveReply();
    const requestWrite = vi.spyOn(child.stdin, 'write');
    await expect(runInferenceChild(folder, TASK, new AbortController().signal)).rejects.toMatchObject({ code: 'model-integrity-failed' });
    expect(requestWrite).not.toHaveBeenCalled();
  });

  it.each(['model-integrity-failed', 'catalog-too-large'])('preserves a %s refusal from the child', async code => {
    const { child } = serveReply(received => {
      if (received === 0) child.stdout.write(`${JSON.stringify({ kind: 'error', error: code })}\n`);
    });
    await expect(runInferenceChild(folder, TASK, new AbortController().signal)).rejects.toMatchObject({ code });
  });

  it('refuses with the named reason when there is no offline holder', async () => {
    holderRoute.on = false;
    await expect(runInferenceChild(folder, TASK, new AbortController().signal))
      .rejects.toMatchObject({ name: 'MemoryMapHostError', code: 'local-runtime-unavailable' });
    expect(offline).not.toHaveBeenCalled();
    expect(linuxOffline).not.toHaveBeenCalled();
  });

  it.each([
    ['grown', (file: string) => appendFileSync(file, 'x')],
    ['truncated', (file: string) => truncateSync(file, 31)],
    ['edited at the same size', (file: string) => writeFileSync(file, Buffer.alloc(32, 1))],
  ] as const)('rejects a model %s after the handle size check', async (_case, mutate) => {
    const [model] = MODEL_FILES;
    if (model === undefined) throw new Error('The fixture model manifest is empty');
    const { completed } = serveReply(received => { if (received === 0) mutate(join(folder, model.name)); });
    await expect(runInferenceChild(folder, TASK, new AbortController().signal)).rejects.toMatchObject({ code: 'model-integrity-failed' });
    expect(completed).not.toHaveBeenCalled();
  });
  it.each([
    ['grows', (path: string) => appendFileSync(path, 'x')],
    ['changes without growing', (path: string) => {
      writeFileSync(path, Buffer.alloc(MODEL_FILES[0].bytes, 1));
      utimesSync(path, 1, 1);
    }],
  ] as const)('rejects a frame if an earlier model %s while the next model streams', async (_case, mutate) => {
    const first = MODEL_FILES[0];
    let changed = false;
    const { completed } = serveReply(received => {
      if (received === REQUEST_PREFIX.length + TASK_BYTES.length + first.bytes) {
        mutate(join(folder, first.name));
        changed = true;
      }
    });
    const outcome = await runInferenceChild(folder, TASK, new AbortController().signal).catch(error => error);
    expect(changed).toBe(true);
    expect(completed).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ code: 'model-integrity-failed' });
  });
});
