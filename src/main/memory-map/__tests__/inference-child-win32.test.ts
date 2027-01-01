import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setProcessPlatform } from '../../../__tests__/support/process-platform.js';
import { deferred } from '../../../__tests__/support/deferred.js';
import { mainDir } from '../../main-paths.js';
import { MemoryMapHostError } from '../errors.js';
import type { LocalInferenceRoute } from '../local-runtime-win32.js';
import type { ConfinedChildSpec } from '../../../permissions/confined-child.js';
import { MxcProcessCleanupError } from '../../../permissions/mxc-extension-errors.js';
import { TOOL_TIMEOUT_POLICY } from '../../../shared/tool-timeout-policy.js';
import type { WindowsBackgroundAdmission } from '../../../permissions/windows-background-features.js';
import { runInferenceChild } from '../inference-child-win32.js';
import { MAX_INFERENCE_TASK_BYTES } from '../inference-request.js';
import { MODEL_FILES } from '../model-manifest.js';
import { windowsSubstrateFor } from '../../../boot/steps/windows-sandbox-plan.js';
import { __resetWindowsSandboxSubstrateForTest, getExtensionBackendPlan, setWindowsSandboxSubstrate } from '../../../permissions/sandbox-capability.js';
import { publishWindowsExtensionBootLauncher } from '../../../permissions/windows-extension-start-integrity.js';
import { MADE_UP_PID, withoutRealSignals } from "../../../__tests__/support/made-up-child.js";

withoutRealSignals();

const proof = vi.hoisted(() => ({ root: vi.fn(), launcher: vi.fn() }));
vi.mock('../../../permissions/mxc-runtime-root.js', async original => ({
  ...await original<typeof import('../../../permissions/mxc-runtime-root.js')>(),
  proveWindowsMxcRuntimeRoot: proof.root,
}));
vi.mock('../../../permissions/mxc-windows.js', async original => ({
  ...await original<typeof import('../../../permissions/mxc-windows.js')>(),
  assertHostWxcExecPin: proof.launcher,
}));
const { spawn, spawnMxc, spawnHost, route, refreshAdmission, createHome } = vi.hoisted(() => ({
  spawn: vi.fn<(spec: ConfinedChildSpec) => unknown>(), createHome: vi.fn(),
  spawnMxc: vi.fn(), spawnHost: vi.fn(),
  route: vi.fn<(_enabled?: boolean, _admission?: WindowsBackgroundAdmission) => LocalInferenceRoute>(() => 'unconfined'),
  refreshAdmission: vi.fn<() => Promise<WindowsBackgroundAdmission | undefined>>(async () => undefined),
}));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: spawnHost,
}));
vi.mock('../../../sandbox/wrap-bundled-command.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../sandbox/wrap-bundled-command.js')>(), spawnMxcBundledHolder: spawnMxc,
}));
vi.mock('../../../permissions/sandbox-process-home.js', () => ({
  createSandboxProcessHome: createHome,
  isSandboxHomeUnavailable: (error: unknown) => (error as { code?: unknown } | undefined)?.code === 'sandbox-home-unavailable',
}));
vi.mock('../local-runtime-win32.js', async importOriginal => ({
  ...await importOriginal<typeof import('../local-runtime-win32.js')>(),
  assertLocalEmbeddingRuntime: route,
  refreshLocalInferenceAdmission: refreshAdmission,
}));
vi.mock('../model-manifest.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../model-manifest.js')>();
  return { ...actual, MODEL_FILES: actual.MODEL_FILES.map(file => ({
    ...file, bytes: 131081, sha256: createHash('sha256').update(Buffer.alloc(131081)).digest('hex'),
  })) };
});

const HOST_PLATFORM = process.platform;
const FIXTURE_SYSTEM_ROOT = win32.join('C:\\', 'example', 'Windows');
let folder: string;
const TASK = { kind: 'embed', text: 'fixture' } as const;
const TASK_BYTES = Buffer.from(JSON.stringify(TASK));
const MODEL_BYTES = MODEL_FILES.slice(0, 3).map(file => Buffer.alloc(file.bytes));
const REQUEST_PREFIX = Buffer.alloc(16);
[TASK_BYTES, ...MODEL_BYTES].forEach((bytes, index) => { REQUEST_PREFIX.writeUInt32BE(bytes.length, index * 4); });
const REQUEST_FRAME = Buffer.concat([REQUEST_PREFIX, TASK_BYTES, ...MODEL_BYTES]);

beforeEach(async () => {
  setProcessPlatform('win32');
  vi.stubEnv('SystemRoot', FIXTURE_SYSTEM_ROOT);
  createHome.mockReset().mockImplementation(() => ({ env: {}, cleanup: vi.fn() }));
  spawn.mockReset();
  spawnMxc.mockReset();
  spawnHost.mockReset();
  route.mockReset();
  refreshAdmission.mockReset();
  proof.root.mockReset();
  proof.launcher.mockReset();
  folder = await mkdtemp(join(tmpdir(), 'inference-stream-'));
  for (const file of MODEL_FILES) writeFileSync(join(folder, file.name), Buffer.alloc(file.bytes));
});

afterEach(async () => {
  publishWindowsExtensionBootLauncher(undefined);
  __resetWindowsSandboxSubstrateForTest();
  vi.useRealTimers();
  setProcessPlatform(HOST_PLATFORM);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(folder, { recursive: true, force: true });
});

function serveReply(beforeWrite?: (received: number) => void | Promise<void>) {
  let received = 0;
  const stdout = new PassThrough();
  const completed = vi.fn();
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const receive = () => {
        received += chunk.length;
        if (received === REQUEST_FRAME.length) {
          completed();
          stdout.write('{"kind":"result","value":"embedded"}\n');
        }
        callback();
      };
      const pending = beforeWrite?.(received);
      if (pending) void pending.then(receive);
      else receive();
    },
  });
  const child = Object.assign(new EventEmitter(), {
    pid: MADE_UP_PID, stdin, stdout, stderr: new PassThrough(), exitCode: null, signalCode: null, kill: vi.fn(),
  });
  child.kill.mockImplementation(() => { queueMicrotask(() => child.emit("exit", 0, null)); return true; });
  spawnHost.mockReturnValue(child);
  return { child, completed };
}

describe('inference model stream', () => {
  it.each(['intact', 'root lost', 'launcher lost'])('checks %s MXC evidence before starting host inference', async evidence => {
    setWindowsSandboxSubstrate(windowsSubstrateFor({
      shellRequested: false, workerRequested: false, windowsBuild: null,
      mxc: { state: 'unavailable', reason: 'container-unavailable', containerBackendAbsent: true },
    }, 'none'));
    refreshAdmission.mockResolvedValue({ areSwitchesAvailable: () => true, searchIndexPolicy: () => 'enabled-with-recovery', isBackendOperational: () => false });
    publishWindowsExtensionBootLauncher('boot fixture');
    if (evidence === 'root lost') proof.root.mockImplementation(() => { throw new Error('root removed'); });
    if (evidence === 'launcher lost') proof.launcher.mockImplementation(() => { throw new Error('launcher changed'); });
    serveReply();

    const inference = runInferenceChild(folder, TASK, new AbortController().signal);
    if (evidence === 'intact') {
      await expect(inference).resolves.toBe('embedded');
      expect(proof.launcher).toHaveBeenCalledWith('boot fixture');
      expect(spawnHost).toHaveBeenCalledOnce();
    } else {
      await expect(inference).rejects.toMatchObject({ code: 'extension-readiness-refused' });
      expect(getExtensionBackendPlan()).toMatchObject({ readiness: 'rejected' });
      expect(spawnHost).not.toHaveBeenCalled();
    }
    expect(spawnMxc).not.toHaveBeenCalled();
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
    vi.stubEnv('SystemRoot', undefined);
    createHome.mockImplementationOnce(() => {
      throw Object.assign(new Error('sandboxed processes are unavailable'), { code: 'sandbox-home-unavailable' });
    });
    await expect(runInferenceChild(folder, TASK, new AbortController().signal))
      .rejects.toMatchObject({ name: 'MemoryMapHostError', code: 'sandbox-home-unavailable' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('withholds the final unconfined request bytes when a held write outlives its receipt', async () => {
    const admission: WindowsBackgroundAdmission = {
      areSwitchesAvailable: () => current === admission,
      searchIndexPolicy: () => 'inactive',
      isBackendOperational: () => false,
    };
    const replacement = { ...admission, areSwitchesAvailable: () => true };
    let current: WindowsBackgroundAdmission = admission;
    refreshAdmission.mockResolvedValue(admission);
    route.mockImplementation((_enabled, receipt) => {
      if (!receipt?.areSwitchesAvailable()) throw new MemoryMapHostError('local-runtime-unavailable');
      return 'unconfined';
    });
    const writing = deferred<void>();
    const release = deferred<void>();
    const { child, completed } = serveReply(received => {
      if (received !== 0) return;
      writing.resolve();
      return release.promise;
    });
    child.kill.mockImplementationOnce(() => { queueMicrotask(() => child.emit('exit', 0, null)); return true; });
    spawnHost.mockReturnValue(child);

    const inference = runInferenceChild(folder, TASK, new AbortController().signal);
    await writing.promise;
    current = replacement;
    refreshAdmission.mockResolvedValue(replacement);
    release.resolve();
    await expect.soft(inference).rejects.toMatchObject({ code: 'local-runtime-unavailable' });
    expect.soft(completed).not.toHaveBeenCalled();
    expect.soft(child.stdin.destroyed).toBe(true);
    expect.soft(child.stdout.destroyed).toBe(true);
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('discards a result that arrives after the dispatched route is superseded', async () => {
    const { child, completed } = serveReply();
    completed.mockImplementationOnce(() => {
      route.mockImplementation(() => { throw new MemoryMapHostError('local-runtime-unavailable'); });
    });
    await expect(runInferenceChild(folder, TASK, new AbortController().signal)).rejects.toMatchObject({ code: 'local-runtime-unavailable' });
    expect(completed).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledOnce();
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

it('streams verified bytes through the container holder and releases it', async () => {
  setProcessPlatform('win32');
  vi.stubEnv('SystemRoot', FIXTURE_SYSTEM_ROOT);
  route.mockReturnValue('mxc');
  const { child, completed } = serveReply();
  const release = vi.fn(async () => {});
  const fenceInput = vi.fn<(admit: () => void) => void>();
  spawnMxc.mockResolvedValue({ confinement: 'windows-mxc', process: Object.assign(child, { fenceInput }), release });
  const signal = new AbortController().signal;
  await expect(runInferenceChild(folder, TASK, signal)).resolves.toBe('embedded');
  // The holder's own frames take the request's admission: it refuses once the route is superseded.
  expect(fenceInput).toHaveBeenCalledOnce();
  const admitFrame = fenceInput.mock.calls[0]?.[0];
  if (admitFrame === undefined) throw new Error('Input was not fenced');
  expect(admitFrame).not.toThrow();
  route.mockReturnValue('unconfined');
  expect(admitFrame).toThrow(expect.objectContaining({ code: 'local-runtime-unavailable' }));
  expect(spawnMxc).toHaveBeenCalledWith(expect.objectContaining({
    workerTransport: 'stdio-control-v1', signal, allowWrite: [],
    allowRead: [dirname(process.execPath)], ownedReadRoots: [dirname(process.execPath)],
    egressOwner: expect.objectContaining({ network: 'offline' }),
    holderEnv: expect.objectContaining({ ORT_DISABLE_TELEMETRY: '1' }),
  }));
  expect(spawnMxc.mock.calls[0]?.[0]).not.toHaveProperty('cwd');
  expect(completed).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
  expect(spawnHost).not.toHaveBeenCalled();
});

// Host path semantics: the read root is the Windows folder of the staged image.
it.runIf(process.platform === 'win32')('runs a development build\'s container child from the staged copy and grants nothing outside it', async () => {
  const { _resetMxcDevHolderHostForTest, setMxcDevHolderHost } = await import('../../../permissions/mxc-holder-host.js');
  setProcessPlatform('win32');
  vi.stubEnv('SystemRoot', FIXTURE_SYSTEM_ROOT);
  route.mockReturnValue('mxc');
  const staged = win32.join('C:\\Users\\alice\\.ave', 'runtime', 'mxc-dev-holder', '0'.repeat(32));
  const main = win32.join(staged, 'resources', 'app.asar.unpacked', 'app-0123456789abcdef', 'dist', 'src', 'main');
  setMxcDevHolderHost({ executable: win32.join(staged, 'electron.exe'), resources: win32.join(staged, 'resources'),
    home: 'C:\\Users\\alice\\.ave', supervisorEntry: win32.join(main, 'mxc-extension-supervisor.js'),
    entries: { 'memory-map-child.js': win32.join(main, 'memory-map-child.js') } });
  const { child } = serveReply();
  spawnMxc.mockResolvedValue({ confinement: 'windows-mxc', process: Object.assign(child, { fenceInput: vi.fn() }), release: vi.fn(async () => {}) });
  try {
    await expect(runInferenceChild(folder, TASK, new AbortController().signal)).resolves.toBe('embedded');
    const request = spawnMxc.mock.calls[0]?.[0] as { args: string[]; allowRead: string[]; ownedReadRoots: string[] };
    expect(request.args).toEqual([win32.join(main, 'memory-map-child.js')]);
    expect(request.allowRead).toEqual([staged]);
    expect(request.ownedReadRoots).toEqual([staged]);
  } finally {
    _resetMxcDevHolderHostForTest();
  }
});

it('keeps a container start refusal instead of starting a host child', async () => {
  setProcessPlatform('win32');
  vi.stubEnv('SystemRoot', FIXTURE_SYSTEM_ROOT);
  route.mockReturnValue('mxc');
  spawnMxc.mockRejectedValue(new Error('Container refused'));
  await expect(runInferenceChild(folder, TASK, new AbortController().signal)).rejects.toThrow('Container refused');
  expect(spawnHost).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it('keeps the container cleanup refusal when Cancel stops an active inference', async () => {
  route.mockReturnValue('mxc');
  const writing = deferred<void>();
  const { child } = serveReply(() => { writing.resolve(); return new Promise(() => {}); });
  const failure = new MxcProcessCleanupError('Container exit unconfirmed');
  const release = vi.fn().mockRejectedValue(failure);
  spawnMxc.mockResolvedValue({ confinement: 'windows-mxc', process: Object.assign(child, { fenceInput: vi.fn() }), release });
  const controller = new AbortController();
  const outcome = runInferenceChild(folder, TASK, controller.signal).catch((error: unknown) => error);
  await writing.promise;
  controller.abort();
  expect(await outcome).toBe(failure);
  expect(release).toHaveBeenCalledOnce();
});

it.each([
  { finish: 'cancel', receivedExit: true }, { finish: 'cancel', receivedExit: false },
  { finish: 'result', receivedExit: true }, { finish: 'result', receivedExit: false },
] as const)('drains container output after $finish (exit received: $receivedExit)', async ({ finish, receivedExit }) => {
  route.mockReturnValue('mxc');
  const writing = deferred<void>();
  const queuedOutput = deferred<void>();
  const terminalFrame = deferred<void>();
  const { child } = serveReply(() => { writing.resolve(); return new Promise(() => {}); });
  const failure = new MxcProcessCleanupError('Container exit unconfirmed');
  const release = vi.fn(async () => {
    child.stdout.resume();
    try {
      for (const frame of [
        '{"kind":"progress","progress":{"phase":"embedding"}}\n',
        '{"kind":"result","value":"discarded"}\n',
      ]) {
        await new Promise<void>((resolve, reject) => {
          child.stdout.write(frame, error => error ? reject(error) : resolve());
        });
      }
    } catch {
      throw failure;
    } finally {
      queuedOutput.resolve();
    }
    await terminalFrame.promise;
    if (!receivedExit) throw failure;
  });
  spawnMxc.mockResolvedValue({ confinement: 'windows-mxc', process: Object.assign(child, { fenceInput: vi.fn() }), release });
  const controller = new AbortController();
  const onProgress = vi.fn();
  const confirmed = vi.fn();
  const lost = vi.fn();
  const settled = vi.fn();
  const outcome = runInferenceChild(folder, TASK, controller.signal, onProgress, undefined, undefined,
    () => ({ confirmed, lost })).catch((error: unknown) => error).then(value => { settled(value); return value; });

  await writing.promise;
  if (finish === 'cancel') controller.abort();
  else child.stdout.write('{"kind":"result","value":"embedded"}\n');
  await queuedOutput.promise;
  expect(child.stdout.destroyed).toBe(false);
  expect(settled).not.toHaveBeenCalled();
  expect(confirmed).not.toHaveBeenCalled();
  terminalFrame.resolve();
  const error = await outcome;
  expect(onProgress).not.toHaveBeenCalled();
  if (receivedExit) {
    expect(error).toEqual(finish === 'result' ? 'embedded' : new Error('Memory worker cancelled'));
    expect(confirmed).toHaveBeenCalledOnce();
    expect(lost).not.toHaveBeenCalled();
  } else {
    expect(error).toBe(failure);
    expect(confirmed).not.toHaveBeenCalled();
    expect(lost).toHaveBeenCalledOnce();
  }
});

it.each([
  { finish: 'cancel', confirmed: true }, { finish: 'cancel', confirmed: false },
  { finish: 'result', confirmed: true }, { finish: 'result', confirmed: false },
] as const)('waits for direct child exit after $finish (confirmed: $confirmed)', async ({ finish, confirmed }) => {
  route.mockReturnValue('unconfined');
  const stopped = deferred<void>();
  const removed = deferred<void>();
  const { child } = serveReply(() => new Promise(() => {}));
  const cleanup = vi.fn(() => removed.promise);
  const onExitConfirmed = vi.fn();
  createHome.mockReturnValue({ env: {}, cleanup });
  child.kill.mockImplementation(() => { stopped.resolve(); return true; });
  spawnHost.mockReturnValue(Object.assign(child, { pid: MADE_UP_PID }));
  const controller = new AbortController();
  const reply = vi.fn();
  const result = runInferenceChild(folder, TASK, controller.signal, undefined, undefined, undefined,
    () => ({ confirmed: onExitConfirmed, lost: vi.fn() })).then(reply, reply);
  await vi.waitFor(() => expect(spawnHost).toHaveBeenCalledOnce());
  vi.useFakeTimers();
  try {
    if (finish === 'cancel') controller.abort();
    else child.stdout.write('{"kind":"result","value":"embedded"}\n');
    await stopped.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(reply).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    if (!confirmed) {
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsInferenceTargetExitMs);
      await result;
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ name: 'ManagedExitUnconfirmedError' }));
      expect(onExitConfirmed).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
    }
    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(onExitConfirmed).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
    removed.resolve();
    await result;
    await vi.advanceTimersByTimeAsync(0);
    if (confirmed) expect(reply).toHaveBeenCalledWith(finish === 'result' ? 'embedded' : new Error('Memory worker cancelled'));
    expect(cleanup).toHaveBeenCalledOnce();
    expect(onExitConfirmed).toHaveBeenCalledOnce();
  } finally {
    removed.resolve();
    child.emit('exit', 0, null);
    vi.useRealTimers();
  }
});

it('streams verified bytes to a managed host child only for the unconfined route', async () => {
  setProcessPlatform('win32');
  vi.stubEnv('SystemRoot', FIXTURE_SYSTEM_ROOT);
  route.mockReturnValue('unconfined');
  vi.stubEnv('NODE_CHANNEL_FD', '3');
  const homeEnv = { HOME: 'C:/scratch/inference-home' };
  const cleanup = vi.fn();
  createHome.mockReturnValue({ env: homeEnv, cleanup });
  const { child, completed } = serveReply();
  const write = vi.spyOn(child.stdin, 'write');
  child.kill.mockImplementationOnce(() => child.emit('close'));
  spawnHost.mockReturnValue(child);
  await expect(runInferenceChild(folder, TASK, new AbortController().signal)).resolves.toBe('embedded');
  expect(spawnHost).toHaveBeenCalledExactlyOnceWith(process.execPath, [join(mainDir, 'memory-map-child.js')], expect.objectContaining({
    cwd: win32.join(FIXTURE_SYSTEM_ROOT, 'System32'), shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    env: expect.objectContaining({ ...homeEnv, ELECTRON_RUN_AS_NODE: '1', ORT_DISABLE_TELEMETRY: '1' }),
  }));
  expect(spawnHost.mock.calls[0]?.[2].env).not.toHaveProperty('NODE_CHANNEL_FD');
  expect(Buffer.concat(write.mock.calls.map(([chunk]) => chunk as Buffer))).toEqual(REQUEST_FRAME);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(completed).toHaveBeenCalledOnce();
  expect(child.kill).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
  expect(spawnMxc).not.toHaveBeenCalled();
});

it.each(['cancelled', 'disabled'] as const)('starts no child when shared admission is pending and inference is %s', async change => {
  setProcessPlatform('win32');
  vi.stubEnv('SystemRoot', FIXTURE_SYSTEM_ROOT);
  const refresh = deferred<undefined>();
  refreshAdmission.mockReturnValue(refresh.promise);
  route.mockImplementation(enabled => {
    if (enabled === false) throw new MemoryMapHostError('local-inference-disabled');
    return 'unconfined';
  });
  createHome.mockReturnValue({ env: {}, cleanup: vi.fn() });
  spawnHost.mockImplementation(() => { throw new Error('Unexpected host spawn'); });
  const controllers = [new AbortController(), new AbortController()];
  let enabled = true;
  const reason = new Error('Inference cancelled during admission');
  const runs = controllers.map(({ signal }) =>
    runInferenceChild(folder, TASK, signal, undefined, () => enabled).then(value => value, error => error),
  );
  expect(refreshAdmission).toHaveBeenCalledTimes(2);
  if (change === 'cancelled') for (const controller of controllers) controller.abort(reason);
  else enabled = false;
  refresh.resolve(undefined);
  const outcomes = await Promise.all(runs);

  expect.soft(spawnHost).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(spawnMxc).not.toHaveBeenCalled();
  if (change === 'cancelled') expect(outcomes).toEqual([reason, reason]);
  else expect(outcomes).toEqual([expect.objectContaining({ code: 'local-inference-disabled' }), expect.objectContaining({ code: 'local-inference-disabled' })]);
});

it('checks live preference again after preparing the host child', async () => {
  setProcessPlatform('win32');
  vi.stubEnv('SystemRoot', FIXTURE_SYSTEM_ROOT);
  let enabled = true;
  route.mockImplementation(preference => {
    if (preference === false) throw new MemoryMapHostError('local-inference-disabled');
    return 'unconfined';
  });
  const cleanup = vi.fn();
  createHome.mockImplementationOnce(() => {
    enabled = false;
    return { env: {}, cleanup };
  });
  spawnHost.mockImplementation(() => { throw new Error('Unexpected host spawn'); });

  await expect(runInferenceChild(folder, TASK, new AbortController().signal, undefined, () => enabled))
    .rejects.toMatchObject({ code: 'local-inference-disabled' });
  expect(spawnHost).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
});

describe('inference dispatch and delivery under a superseded receipt', () => {
  function supersedableRoute() {
    let live = true;
    route.mockImplementation(() => {
      if (!live) throw new MemoryMapHostError('local-runtime-unavailable');
      return 'unconfined';
    });
    return () => { live = false; };
  }

  it('sends no task or model bytes after a held prefix write outlives its receipt', async () => {
    const supersede = supersedableRoute();
    const writing = deferred<void>();
    const release = deferred<void>();
    const { child, completed } = serveReply(received => {
      if (received !== 0) return;
      writing.resolve();
      return release.promise;
    });
    const requestWrite = vi.spyOn(child.stdin, 'write');

    const inference = runInferenceChild(folder, TASK, new AbortController().signal);
    await writing.promise;
    supersede();
    release.resolve();
    await expect.soft(inference).rejects.toMatchObject({ code: 'local-runtime-unavailable' });
    expect.soft(requestWrite.mock.calls.map(([chunk]) => (chunk as Buffer).length)).toEqual([REQUEST_PREFIX.length]);
    expect(completed).not.toHaveBeenCalled();
  });

  it('refuses a result whose receipt is superseded while child cleanup is held', async () => {
    setProcessPlatform('win32');
    vi.stubEnv('SystemRoot', FIXTURE_SYSTEM_ROOT);
    let live = true;
    route.mockImplementation(() => {
      if (!live) throw new MemoryMapHostError('local-runtime-unavailable');
      return 'mxc';
    });
    const { child, completed } = serveReply();
    const releasing = deferred<void>();
    const released = deferred<void>();
    spawnMxc.mockResolvedValue({
      confinement: 'windows-mxc',
      process: Object.assign(child, { fenceInput: vi.fn() }),
      release: vi.fn(() => { releasing.resolve(); return released.promise; }),
    });

    const inference = runInferenceChild(folder, TASK, new AbortController().signal);
    await releasing.promise;
    expect(completed).toHaveBeenCalledOnce();
    live = false;
    released.resolve();
    await expect(inference).rejects.toMatchObject({ code: 'local-runtime-unavailable' });
  });

  it('forwards no progress once its receipt is superseded', async () => {
    const supersede = supersedableRoute();
    const progress = { jobId: 'job', phase: 'embedding', completed: 1, total: 2 } as const;
    const { child, completed } = serveReply(received => {
      if (received !== 0) return;
      child.stdout.write(`${JSON.stringify({ kind: 'progress', progress })}
`);
      return new Promise<void>(resolve => { setImmediate(() => { supersede(); child.stdout.write(`${JSON.stringify({ kind: 'progress', progress: { ...progress, completed: 2 } })}
`); setImmediate(resolve); }); });
    });
    const onProgress = vi.fn();

    await expect(runInferenceChild(folder, TASK, new AbortController().signal, onProgress)).rejects.toMatchObject({ code: 'local-runtime-unavailable' });
    expect(onProgress.mock.calls).toEqual([[progress]]);
    expect(completed).not.toHaveBeenCalled();
  });
});
