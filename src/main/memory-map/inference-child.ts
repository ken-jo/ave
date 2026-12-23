import { hostExecutable } from "../host-resources.js";
import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { isOfflineHolderConfinementActive } from '../../permissions/os-sandbox.js';
import { raceWithAbort } from '../../shared/abortable-deadline.js';
import { posixExecutableReadRoot } from '../../shared/posix-executable-read-root.js';
import type { MemoryMapProgress } from '../../shared/memory-map.js';
import { buildSafeChildEnv } from '../../tools/safe-env.js';
import { spawnLinuxOfflineHolder, spawnSeatbeltOfflineHolder } from '../../sandbox/wrap-bundled-command.js';
import { createLogger } from '../../lib/logger.js';
import { mainDir } from '../main-paths.js';
import { MemoryMapHostError } from './errors.js';
import { checkedInferenceFrameBytes, INFERENCE_FILES, INFERENCE_PREFIX_BYTES, INFERENCE_SESSION_ARG } from './inference-request.js';
import { assertLocalEmbeddingRuntime } from './local-runtime.js';
import type { ModelFile } from './model-manifest.js';
import type { MemoryInferenceTask } from './worker-client.js';

// Set in the process environment at creation, where the native runtime reads it; the network block is the boundary, this is defense in depth.
const TELEMETRY_OPT_OUT = { ORT_DISABLE_TELEMETRY: '1' } as const;

function write(output: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => { output.write(chunk, error => { if (error) reject(error); else resolve(); }); });
}

// The child reads no model file: the host streams the verified bytes, so no grant reaches the model folder.
export async function writeRequest(output: Writable, folder: string, taskJson: string, lengths: readonly number[]): Promise<void> {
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

const log = createLogger('memory-map-inference');

/** The running child as the request loop sees it: its two pipes and one way to end it, idempotent. */
interface InferenceChild { readonly input: Readable; readonly output: Writable; stop(): void | Promise<void> }

async function spawnInferenceChild(signal: AbortSignal, extraArgs: readonly string[] = []): Promise<InferenceChild> {
  const linux = process.platform === 'linux';
  if (linux || isOfflineHolderConfinementActive()) {
    const command = hostExecutable();
    const launch = {
      // The app's own runtime is granted, never left to the read carve: a crowded folder around the app would close it.
      readRoots: [posixExecutableReadRoot(command)],
      label: 'memory-map-inference', command, args: [join(mainDir, 'memory-map-child.js'), ...extraArgs],
      baseEnv: buildSafeChildEnv({ ELECTRON_RUN_AS_NODE: '1', ...TELEMETRY_OPT_OUT }), holderEnv: { ...TELEMETRY_OPT_OUT },
    };
    const holder = await (linux ? spawnLinuxOfflineHolder({ ...launch, signal }) : spawnSeatbeltOfflineHolder(launch));
    holder.process.stderr.resume();
    void holder.process.completion.then(() => holder.release()).catch(() => {});
    return {
      input: holder.process.stdout, output: holder.process.stdin,
      stop: () => { void holder.release().catch((error: unknown) => log.warn(`offline holder release failed: ${String(error)}`)); },
    };
  }
  throw new MemoryMapHostError('local-runtime-unavailable');
}

/** The memory retrieval session child: the same confined launch, kept running across requests (see `InferenceSession`). */
export function spawnInferenceSessionChild(signal: AbortSignal): Promise<InferenceChild> {
  assertLocalEmbeddingRuntime();
  return spawnInferenceChild(signal, [INFERENCE_SESSION_ARG]);
}

/** Build or embed in a child the OS sandbox keeps off the network; without that sandbox local inference is unavailable. */
export function runInferenceChild<T>(folder: string, task: MemoryInferenceTask, signal: AbortSignal, onProgress?: (progress: MemoryMapProgress) => void): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const windows = process.platform === 'win32';
  const request = runInferenceRequest<T>(folder, task, signal, windows, onProgress);
  if (!windows) return request;
  return raceWithAbort(request, signal).catch((error: unknown) => {
    throw signal.aborted ? new Error('Memory worker cancelled') : error;
  });
}

async function runInferenceRequest<T>(folder: string, task: MemoryInferenceTask, signal: AbortSignal, windows: boolean, onProgress?: (progress: MemoryMapProgress) => void): Promise<T> {
  assertLocalEmbeddingRuntime();
  const taskJson = JSON.stringify(task);
  const lengths = [Buffer.byteLength(taskJson, 'utf8'), ...INFERENCE_FILES.map(file => file.bytes)];
  checkedInferenceFrameBytes(lengths);
  const { input, output, stop } = await spawnInferenceChild(signal);
  const result = new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, value?: T) => {
      if (settled) return; settled = true;
      signal.removeEventListener('abort', abort);
      if (!windows) stop();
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
    if (!windows || !signal.aborted) writeRequest(output, folder, taskJson, lengths).catch((error: unknown) => finish(error instanceof Error ? error : new Error('Memory worker failed')));
  });
  if (!windows) return result;
  return result.then(async value => { await stop(); return value; }, error => {
    void Promise.resolve(stop()).catch((cause: unknown) => log.warn(`Inference holder cleanup failed: ${String(cause)}`));
    throw error;
  });
}
