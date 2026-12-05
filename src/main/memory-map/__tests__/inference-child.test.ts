import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair, PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { cleanupAsrtSandboxAfterCommand } from '../../../permissions/asrt-sandbox.js';
import { deferred } from '../../../__tests__/support/deferred.js';
import { setProcessPlatform } from '../../../__tests__/support/process-platform.js';
import type { ConfinedChildSpec } from '../../../permissions/confined-child.js';
import { parseChildLaunchArgs } from '../../../plugins/isolation/child-loopback-link.js';
import { TOOL_TIMEOUT_POLICY } from '../../../shared/tool-timeout-policy.js';
import { forceKillManagedChildProcess, retainUnterminatedChildProcess } from '../../managed-child-processes.js';
import { runInferenceChild } from '../inference-child.js';
import { MAX_INFERENCE_TASK_BYTES } from '../inference-request.js';
import { assertLocalEmbeddingRuntime } from '../local-runtime.js';
import { MODEL_FILES } from '../model-manifest.js';

const { spawn, grant, createHome, connectLoopback, offline, linuxOffline, holderRoute } = vi.hoisted(() => ({
  spawn: vi.fn<(spec: ConfinedChildSpec) => unknown>(), grant: vi.fn(), createHome: vi.fn(), connectLoopback: vi.fn(),
  offline: vi.fn(), linuxOffline: vi.fn(), holderRoute: { on: false },
}));
vi.mock('../../../permissions/confined-child.js', () => ({
  spawnConfinedChild: spawn, NODE_PRESERVE_SYMLINK_FLAGS: [], srtWinTargetEnv: (_base: unknown, extra: unknown) => extra,
}));
vi.mock('../../../plugins/isolation/child-loopback-link.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../plugins/isolation/child-loopback-link.js')>(),
  connectToAnnouncedChild: connectLoopback,
}));
vi.mock('../../../permissions/windows-acl-grant-holder.js', () => ({ holdWindowsFilesystemGrant: grant }));
vi.mock('../../../permissions/sandbox-process-home.js', () => ({
  createSandboxProcessHome: createHome,
  isSandboxHomeUnavailable: (error: unknown) => (error as { code?: unknown } | undefined)?.code === 'sandbox-home-unavailable',
}));
vi.mock('../../../permissions/asrt-sandbox.js', () => ({ cleanupAsrtSandboxAfterCommand: vi.fn(), isOfflineHolderConfinementActive: () => holderRoute.on }));
vi.mock('../../../sandbox/wrap-bundled-command.js', () => ({ spawnSeatbeltOfflineHolder: offline, spawnLinuxOfflineHolder: linuxOffline }));
vi.mock('../../managed-child-processes.js', () => ({
  forceKillManagedChildProcess: vi.fn(),
  retainUnterminatedChildProcess: vi.fn(),
}));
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
  spawn.mockReset();
  connectLoopback.mockReset();
  offline.mockReset();
  linuxOffline.mockReset();
  vi.mocked(forceKillManagedChildProcess).mockReset();
  vi.mocked(retainUnterminatedChildProcess).mockReset();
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

function serveReply(beforeWrite?: (received: number) => void, autoClose = true) {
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
        if (process.platform === 'win32' && autoClose) setImmediate(() => child.emit('close'));
      }
      callback();
    },
  });
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr: new PassThrough(), exitCode: null, signalCode: null, kill: vi.fn(),
  });
  child.kill.mockImplementation(() => child.emit('close'));
  spawn.mockResolvedValue({ child });
  linuxOffline.mockResolvedValue({
    process: { ...child, completion: new Promise(() => {}) },
    release: async () => { child.kill(); },
  });
  return { child, completed };
}

function launchWindowsReply() {
  setProcessPlatform('win32');
  vi.stubEnv('SystemRoot', 'C:/Windows');
  const cleanupHome = vi.fn(async () => {});
  createHome.mockReturnValue({ env: {}, cleanup: cleanupHome });
  const { child } = serveReply(undefined, false);
  const [socket, peer] = duplexPair();
  onTestFinished(() => { socket.destroy(); peer.destroy(); });
  peer.pipe(child.stdin);
  child.stdout.pipe(peer);
  connectLoopback.mockResolvedValueOnce(socket);
  spawn.mockImplementationOnce(async spec => {
    spec.onWrapped?.();
    return { child };
  });
  const stopping = deferred<void>();
  socket.once('close', () => stopping.resolve());
  return { child, cleanupHome, stopping: stopping.promise };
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
      (platform === "linux" ? linuxOffline : spawn).mockRejectedValueOnce(failure);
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
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  it.each(['linux', 'darwin', 'win32'] as const)('settles cancellation on %s while the launcher is still open', async platform => {
    setProcessPlatform(platform);
    vi.stubEnv('SystemRoot', 'C:/Windows');
    const cleanupHome = vi.fn();
    createHome.mockReturnValue({ env: {}, cleanup: cleanupHome });
    const { child } = serveReply();
    const [socket, peer] = duplexPair();
    connectLoopback.mockResolvedValue(socket);
    child.kill.mockReturnValue(false);
    const controller = new AbortController();
    const outcome = vi.fn();
    const request = runInferenceChild(folder, TASK, controller.signal).catch(outcome);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      controller.abort();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(outcome).toHaveBeenCalledWith(new Error('Memory worker cancelled'));
      expect(cleanupHome).not.toHaveBeenCalled();
    } finally {
      child.emit('close');
      await request;
      socket.destroy();
      peer.destroy();
    }
  });

  it('keeps Windows helper disposal behind launcher close and sandbox cleanup', async () => {
    const { child, cleanupHome, stopping } = launchWindowsReply();
    const cleanupCommand = deferred<void>();
    const removed = deferred<void>();
    cleanupHome.mockReturnValueOnce(removed.promise);
    vi.mocked(cleanupAsrtSandboxAfterCommand).mockReturnValueOnce(cleanupCommand.promise);
    const disposeHelper = vi.fn();
    const disposal = runInferenceChild(folder, TASK, new AbortController().signal).finally(disposeHelper);
    try {
      await stopping;
      // Let the result promise propagate while the launcher is still open.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(disposeHelper).not.toHaveBeenCalled();
      expect(cleanupHome).not.toHaveBeenCalled();
      child.emit('close');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(cleanupHome).not.toHaveBeenCalled();
      expect(disposeHelper).not.toHaveBeenCalled();
      cleanupCommand.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(cleanupHome).toHaveBeenCalledOnce();
      expect(cleanupHome).toHaveBeenCalledWith({ waitForRemoval: true });
      expect(disposeHelper).not.toHaveBeenCalled();
    } finally {
      child.emit('close');
      cleanupCommand.resolve();
      removed.resolve();
      await disposal;
    }
    expect(disposeHelper).toHaveBeenCalledOnce();
  });

  it('bounds a successful Windows reply when termination fails and releases resources after a late close', async () => {
    const { child, cleanupHome, stopping } = launchWindowsReply();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const request = runInferenceChild(folder, TASK, new AbortController().signal);
    const outcome = expect(request).rejects.toThrow('Inference launcher cleanup did not complete');
    await stopping;
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsInferenceLauncherStopMs);
    await outcome;
    expect(retainUnterminatedChildProcess).toHaveBeenCalledWith(child, 'memory-map-inference');
    expect(forceKillManagedChildProcess).toHaveBeenCalledOnce();
    expect(cleanupHome).not.toHaveBeenCalled();
    child.emit('close');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(cleanupHome).toHaveBeenCalledOnce();
  });

  it('drains retained pipes for a bounded time after the Windows launcher exits', async () => {
    const { child, cleanupHome, stopping } = launchWindowsReply();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    child.stdout.once('close', () => child.emit('close'));
    const request = runInferenceChild(folder, TASK, new AbortController().signal);
    await stopping;
    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(child.stdout.destroyed).toBe(false);
    expect(cleanupHome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsInferenceLauncherPipeDrainMs);
    await expect(request).resolves.toBe('embedded');
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
    expect(forceKillManagedChildProcess).not.toHaveBeenCalled();
    expect(cleanupHome).toHaveBeenCalledOnce();
  });

  it('cancels a Windows reply while containment cleanup is pending', async () => {
    const { child, cleanupHome, stopping } = launchWindowsReply();
    const controller = new AbortController();
    const request = runInferenceChild(folder, TASK, controller.signal);
    const outcome = expect(request).rejects.toThrow('Memory worker cancelled');
    await stopping;
    controller.abort();
    await outcome;
    expect(cleanupHome).not.toHaveBeenCalled();
    child.emit('close');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(cleanupHome).toHaveBeenCalledOnce();
  });

  it('preserves the Windows handshake failure while the launcher is still open', async () => {
    setProcessPlatform('win32');
    vi.stubEnv('SystemRoot', 'C:/Windows');
    const cleanupHome = vi.fn(async () => {});
    createHome.mockReturnValue({ env: {}, cleanup: cleanupHome });
    const { child } = serveReply(undefined, false);
    child.kill.mockReturnValue(false);
    const failure = new Error('Fixture handshake failed');
    connectLoopback.mockRejectedValueOnce(failure);
    const outcome = vi.fn();
    const request = runInferenceChild(folder, TASK, new AbortController().signal).catch(outcome);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(outcome).toHaveBeenCalledWith(failure);
      expect(cleanupHome).not.toHaveBeenCalled();
    } finally {
      child.emit('close');
      await request;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect(cleanupHome).toHaveBeenCalledOnce();
  });

  it.each([
    { platform: 'darwin', holder: offline },
    { platform: 'linux', holder: linuxOffline },
  ] as const)('streams inference through the proven $platform offline holder at the entry shared by attended and headless runs', async ({ platform, holder }) => {
    setProcessPlatform(platform);
    holderRoute.on = true;
    onTestFinished(() => { holderRoute.on = false; });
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
    expect(spawn).not.toHaveBeenCalled();
    expect(connectLoopback).not.toHaveBeenCalled();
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
    spawn.mockRejectedValue(new Error('Unexpected child launch'));
    await expect(runInferenceChild(folder, batch, new AbortController().signal)).rejects.toMatchObject({ code: 'catalog-too-large' });
    expect(byteLength).toHaveBeenCalledWith(taskJson, 'utf8');
    expect(spawn).not.toHaveBeenCalled();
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

  it('refuses with the named reason, launching nothing, when no Windows sandbox HOME can be made', async () => {
    setProcessPlatform('win32');
    createHome.mockImplementationOnce(() => {
      throw Object.assign(new Error('sandboxed processes are unavailable'), { code: 'sandbox-home-unavailable' });
    });
    await expect(runInferenceChild(folder, TASK, new AbortController().signal))
      .rejects.toMatchObject({ name: 'MemoryMapHostError', code: 'sandbox-home-unavailable' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(['darwin', 'win32'] as const)('delivers the request through the protocol transport using exactly three pipes on %s', async platform => {
    setProcessPlatform(platform);
    vi.stubEnv('NODE_CHANNEL_FD', '3');
    const { child, completed } = serveReply();
    const requestWrite = vi.spyOn(child.stdin, 'write');
    const processStdin = new PassThrough();
    const stdioWrite = vi.spyOn(processStdin, 'write');
    if (platform === 'win32') {
      vi.stubEnv('SystemRoot', 'C:/Windows');
      createHome.mockReturnValue({ env: {}, cleanup: vi.fn(async () => {}) });
      const [socket, peer] = duplexPair();
      peer.pipe(child.stdin);
      child.stdout.pipe(peer);
      connectLoopback.mockResolvedValueOnce(socket);
      child.stdin = processStdin;
      child.stdout = new PassThrough();
    }
    await expect(runInferenceChild(folder, TASK, new AbortController().signal)).resolves.toBe('embedded');
    expect(completed).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
    const launch = spawn.mock.calls[0]?.[0];
    expect(launch?.stdio).toStrictEqual(['pipe', 'pipe', 'pipe']);
    const mode = parseChildLaunchArgs(launch?.args.slice(1) ?? []);
    const env = { ...launch?.baseEnv, ...launch?.extraEnv, ...launch?.windowsCommandLineEnv, ...(mode.transport === 'loopback' ? mode.env : {}) };
    expect(Object.keys(env).map(name => name.toUpperCase())).not.toContain('NODE_CHANNEL_FD');
    expect(Buffer.concat(requestWrite.mock.calls.map(([chunk]) => chunk as Buffer))).toEqual(REQUEST_FRAME);
    if (platform === 'win32') {
      expect(mode.transport).toBe('loopback');
      expect(connectLoopback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stdout: child.stdout }));
      expect(stdioWrite).not.toHaveBeenCalled();
    } else {
      expect(mode.transport).toBe('stdio');
      expect(connectLoopback).not.toHaveBeenCalled();
    }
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

it('uses the Windows system directory as cwd without a profile ACL grant', async () => {
  setProcessPlatform('win32');
  vi.stubEnv('SystemRoot', 'C:/Windows');
  const home = { path: 'C:/scratch/inference-home', env: { HOME: 'C:/scratch/inference-home' }, cleanup: vi.fn(async () => {}) };
  createHome.mockReturnValue(home);
  grant.mockReturnValue({ release: vi.fn() });
  const refused = new Error('spawn refused by fixture');
  spawn.mockRejectedValue(refused);
  await expect(runInferenceChild(folder, TASK, new AbortController().signal)).rejects.toBe(refused);
  expect(grant).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledWith(expect.objectContaining({
    cwd: 'C:\\Windows\\System32', grantMode: 'deny-only', extraEnv: expect.objectContaining(home.env),
  }));
  expect(home.cleanup).toHaveBeenCalledOnce();
});
