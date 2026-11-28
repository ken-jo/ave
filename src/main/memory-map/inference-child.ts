import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { cleanupAsrtSandboxAfterCommand, isOfflineHolderConfinementActive } from '../../permissions/asrt-sandbox.js';
import { NODE_PRESERVE_SYMLINK_FLAGS, spawnConfinedChild, srtWinTargetEnv } from '../../permissions/confined-child.js';
import { createSandboxProcessHome, isSandboxHomeUnavailable } from '../../permissions/sandbox-process-home.js';
import { CHILD_LOOPBACK_TRANSPORT_ARG, connectToAnnouncedChild, encodeChildEnv } from '../../plugins/isolation/child-loopback-link.js';
import type { MemoryMapProgress } from '../../shared/memory-map.js';
import { TOOL_TIMEOUT_POLICY } from '../../shared/tool-timeout-policy.js';
import { win32SystemBinary } from '../../shared/windows-system-path.js';
import { buildSafeChildEnv } from '../../tools/safe-env.js';
import { spawnSeatbeltOfflineHolder } from '../../sandbox/wrap-bundled-command.js';
import { createLogger } from '../../lib/logger.js';
import { mainDir } from '../main-paths.js';
import { MemoryMapHostError } from './errors.js';
import { checkedInferenceFrameBytes, INFERENCE_FILES, INFERENCE_PREFIX_BYTES } from './inference-request.js';
import { assertLocalEmbeddingRuntime } from './local-runtime.js';
import type { ModelFile } from './model-manifest.js';
import type { MemoryInferenceTask } from './worker-client.js';

// Set in the process environment at creation, where the native runtime reads it; the network block is the boundary, this is defense in depth.
const TELEMETRY_OPT_OUT = { ORT_DISABLE_TELEMETRY: '1' } as const;

function write(output: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => { output.write(chunk, error => { if (error) reject(error); else resolve(); }); });
}

// The child reads no model file: the host streams the verified bytes, so no grant reaches the model folder.
async function writeRequest(output: Writable, folder: string, taskJson: string, lengths: readonly number[]): Promise<void> {
  const handles: FileHandle[] = [];
  const opened: { handle: FileHandle; file: ModelFile; initial: BigIntStats }[] = [];
  try {
    for (const file of INFERENCE_FILES) {
      const handle = await open(join(folder, file.name), 'r');
      handles.push(handle);
      const initial = await handle.stat({ bigint: true });
      if (!initial.isFile() || initial.size !== BigInt(file.bytes)) throw new MemoryMapHostError('model-integrity-failed');
      opened.push({ handle, file, initial });
    }
    const prefix = Buffer.alloc(INFERENCE_PREFIX_BYTES);
    for (const [index, bytes] of lengths.entries()) prefix.writeUInt32BE(bytes, index * 4);
    await write(output, prefix);
    await write(output, Buffer.from(taskJson, 'utf8'));
    let frameTail: Buffer | undefined;
    for (const { handle, file } of opened) {
      if (frameTail !== undefined) await write(output, frameTail);
      const hash = createHash('sha256');
      let received = 0;
      let finalChunk: Buffer | undefined;
      for await (const chunk of handle.createReadStream({ start: 0, end: file.bytes - 1, autoClose: false })) {
        const bytes = chunk as Buffer;
        received += bytes.length;
        hash.update(bytes);
        if (received === file.bytes) finalChunk = bytes;
        else await write(output, bytes);
      }
      if (finalChunk === undefined || (await handle.stat()).size !== file.bytes || hash.digest('hex') !== file.sha256) {
        throw new MemoryMapHostError('model-integrity-failed');
      }
      frameTail = finalChunk;
    }
    // Withhold the end of the frame until every streamed file has passed its final check.
    await Promise.all(opened.map(async ({ handle, initial }) => {
      const current = await handle.stat({ bigint: true });
      if (current.size !== initial.size || current.mtimeNs !== initial.mtimeNs || current.ctimeNs !== initial.ctimeNs) {
        throw new MemoryMapHostError('model-integrity-failed');
      }
    }));
    if (frameTail === undefined) throw new MemoryMapHostError('model-integrity-failed');
    await write(output, frameTail);
  } finally { await Promise.all(handles.map(handle => handle.close())); }
}

function sandboxHomeOrRefusal(): ReturnType<typeof createSandboxProcessHome> {
  try {
    return createSandboxProcessHome();
  } catch (error) {
    if (isSandboxHomeUnavailable(error)) throw new MemoryMapHostError('sandbox-home-unavailable');
    throw error;
  }
}

const log = createLogger('memory-map-inference');

/** The running child as the request loop sees it: its two pipes and one way to end it, idempotent. */
interface InferenceChild { readonly input: Readable; readonly output: Writable; stop(): Promise<void> }

async function spawnInferenceChild(): Promise<InferenceChild> {
  if (isOfflineHolderConfinementActive()) {
    // macOS with its holder route on: an offline holder, its own HOME and temp, no network and no consent.
    const holder = await spawnSeatbeltOfflineHolder({
      label: 'memory-map-inference', command: process.execPath, args: [join(mainDir, 'memory-map-child.js')],
      baseEnv: buildSafeChildEnv({ ELECTRON_RUN_AS_NODE: '1', ...TELEMETRY_OPT_OUT }), holderEnv: { ...TELEMETRY_OPT_OUT },
    });
    holder.process.stderr.resume();
    void holder.process.completion.then(() => holder.release()).catch(() => {});
    return {
      input: holder.process.stdout, output: holder.process.stdin,
      stop: async () => { await holder.release().catch((error: unknown) => log.warn(`offline holder release failed: ${String(error)}`)); },
    };
  }
  const windows = process.platform === 'win32';
  const home = windows ? sandboxHomeOrRefusal() : undefined;
  let wrapped = false;
  const release = async () => {
    try { home?.cleanup(); }
    finally { if (wrapped) await cleanupAsrtSandboxAfterCommand(); }
  };
  let stop: InferenceChild['stop'] | undefined;
  try {
    const entry = join(mainDir, 'memory-map-child.js');
    const baseEnv = buildSafeChildEnv({ ELECTRON_RUN_AS_NODE: '1', ...TELEMETRY_OPT_OUT });
    const extraEnv = { ...home?.env, ...TELEMETRY_OPT_OUT };
    // Windows: srt-win delivers no spawn environment or stdin, so the child gets its environment on the cmd.exe line and an argument, and talks over authenticated loopback.
    const launch = home
      ? {
          args: [...NODE_PRESERVE_SYMLINK_FLAGS, entry, CHILD_LOOPBACK_TRANSPORT_ARG, encodeChildEnv(srtWinTargetEnv(baseEnv, extraEnv))],
          windowsShell: 'cmd' as const,
          windowsCommandLineEnv: { ELECTRON_RUN_AS_NODE: '1', ...TELEMETRY_OPT_OUT },
          cwd: win32SystemBinary(''),
        }
      : { args: [entry] };
    const { child: running } = await spawnConfinedChild({
      command: process.execPath,
      ...launch,
      label: 'memory-map-inference',
      egressOwner: { kind: 'worker', role: 'worker', pluginId: undefined, instanceId: 'memory-map', network: 'offline' },
      grantMode: 'deny-only',
      baseEnv,
      extraEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      onWrapped: () => { wrapped = true; },
    });
    const closed = new Promise<void>(resolve => { running.once('close', () => resolve()); });
    // Even a failed spawn emits close after error. Wait for the launcher and its pipes.
    running.on('error', () => {});
    stop = async () => {
      if (running.exitCode === null && running.signalCode === null) running.kill();
      await closed;
      await release();
    };
    running.stderr?.resume();
    const { stdout, stdin } = running;
    if (!stdout || !stdin) throw new Error('[memory-map-inference] the child has no pipes');
    if (!home) return { input: stdout, output: stdin, stop };
    const exited = new Promise<string>(resolve => {
      running.once('exit', (code, signal) => resolve(`code=${String(code)} signal=${String(signal)}`));
      running.once('error', error => resolve(error.message));
    });
    const socket = await connectToAnnouncedChild({ stdout, exited, timeoutMs: TOOL_TIMEOUT_POLICY.windowsInferenceChildConnectMs });
    return { input: socket, output: socket, stop };
  } catch (error) {
    if (stop) await stop();
    else await release();
    throw error;
  }
}

/** Build or embed in a child the OS sandbox keeps off the network; without that sandbox local inference is unavailable. */
export async function runInferenceChild<T>(folder: string, task: MemoryInferenceTask, signal: AbortSignal, onProgress?: (progress: MemoryMapProgress) => void): Promise<T> {
  signal.throwIfAborted();
  assertLocalEmbeddingRuntime();
  const taskJson = JSON.stringify(task);
  const lengths = [Buffer.byteLength(taskJson, 'utf8'), ...INFERENCE_FILES.map(file => file.bytes)];
  checkedInferenceFrameBytes(lengths);
  const { input, output, stop } = await spawnInferenceChild();
  const result = new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, value?: T) => {
      if (settled) return; settled = true;
      signal.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value as T);
    };
    const abort = () => finish(new Error('Memory worker cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const failed = () => finish(new Error('Memory worker failed'));
    input.on('error', failed);
    output.on('error', failed);
    const lines = createInterface({ input });
    // The line reader re-emits its input's errors.
    lines.on('error', failed);
    lines.on('line', line => {
      let message: { kind?: string; progress?: MemoryMapProgress; value?: unknown; error?: unknown };
      try { message = JSON.parse(line) as typeof message; } catch { finish(new Error('Memory worker failed')); return; }
      if (message.kind === 'progress') { if (message.progress !== undefined) onProgress?.(message.progress); }
      else if (message.kind === 'result') finish(undefined, message.value as T);
      else if (message.kind === 'error' && (message.error === 'invalid-input' || message.error === 'model-integrity-failed' || message.error === 'catalog-too-large')) finish(new MemoryMapHostError(message.error));
      else finish(new Error('Memory worker failed'));
    });
    lines.once('close', () => finish(new Error('Memory worker exited before completion')));
    writeRequest(output, folder, taskJson, lengths).catch((error: unknown) => finish(error instanceof Error ? error : new Error('Memory worker failed')));
  });
  try { return await result; }
  finally { await stop(); }
}
