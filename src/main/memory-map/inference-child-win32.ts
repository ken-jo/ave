import { hostExecutable } from "../host-resources.js";
import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { MxcProcessCleanupError, MxcProcessContractError } from '../../permissions/mxc-extension-errors.js';
import { mxcHolderAppEntry, mxcHolderExecutable } from '../../permissions/mxc-holder-host.js';
import { isSandboxHomeUnavailable } from '../../permissions/sandbox-process-home.js';
import { commitWindowsExtensionStart } from '../../permissions/windows-extension-start-integrity.js';
import { onSandboxStatusChanged } from '../../permissions/sandbox-capability.js';
import { onWindowsContainerEvidenceChanged } from '../../permissions/windows-confinement-evidence.js';
import { prepareManagedWindowsProcessHome, spawnMxcBundledHolder } from '../../sandbox/wrap-bundled-command.js';
import { commitUnderAdmission } from '../../shared/admission-commit.js';
import type { MemoryMapProgress } from '../../shared/memory-map.js';
import { win32SystemBinary } from '../../shared/windows-system-path.js';
import { buildSafeChildEnv } from '../../tools/safe-env.js';
import { mainDir } from '../main-paths.js';
import { ManagedExitUnconfirmedError, spawnManaged } from '../managed-child-processes.js';
import { MemoryMapHostError } from './errors.js';
import { checkedInferenceFrameBytes, INFERENCE_FILES, INFERENCE_PREFIX_BYTES, INFERENCE_SESSION_ARG } from './inference-request.js';
import { InferenceSession } from './inference-session.js';
import { assertLocalEmbeddingRuntime, bindLocalEmbeddingRuntime, refreshLocalInferenceAdmission, type LocalInferenceRoute } from './local-runtime-win32.js';
import type { ModelFile } from './model-manifest.js';
import type { MemoryInferenceTask } from './worker-client.js';
import type { OnInferenceAdmission } from './worker-client-win32.js';
import type { BeginMemoryWorker } from './build-registry-win32.js';

// Set in the process environment at creation, where the native runtime reads it; the network block is the boundary, this is defense in depth.
const TELEMETRY_OPT_OUT = { ORT_DISABLE_TELEMETRY: '1' } as const;
const INFERENCE_CHILD_LABEL = 'memory-map-inference';
const INFERENCE_EGRESS_OWNER = { kind: 'worker', role: 'worker', pluginId: undefined, instanceId: 'memory-map', network: 'offline' } as const;

// Every dispatch to the child crosses the admission boundary: a refusal sends nothing.
function send(output: Writable, chunk: Buffer, assertStillValid: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      commitUnderAdmission(assertStillValid, () => { output.write(chunk, error => { if (error) reject(error); else resolve(); }); });
    } catch (error) { reject(error as Error); }
  });
}

// The child reads no model file: the host streams the verified bytes, so no grant reaches the model folder.
async function writeRequest(output: Writable, folder: string, taskJson: string, lengths: readonly number[], assertStillValid: () => void): Promise<void> {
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
    await send(output, prefix, assertStillValid);
    await send(output, Buffer.from(taskJson, 'utf8'), assertStillValid);
    let frameTail: Buffer | undefined;
    for (const { handle, file } of opened) {
      if (frameTail !== undefined) await send(output, frameTail, assertStillValid);
      const hash = createHash('sha256');
      let received = 0;
      let finalChunk: Buffer | undefined;
      for await (const chunk of handle.createReadStream({ start: 0, end: file.bytes - 1, autoClose: false })) {
        const bytes = chunk as Buffer;
        received += bytes.length;
        hash.update(bytes);
        if (received === file.bytes) finalChunk = bytes;
        else await send(output, bytes, assertStillValid);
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
    await send(output, frameTail, assertStillValid);
  } finally { await Promise.all(handles.map(handle => handle.close())); }
}

function sandboxHomeOrRefusal(onExitConfirmed: () => void, onExitLost: () => void): ReturnType<typeof prepareManagedWindowsProcessHome> {
  try {
    return prepareManagedWindowsProcessHome(INFERENCE_CHILD_LABEL, undefined, onExitConfirmed, onExitLost);
  } catch (error) {
    if (isSandboxHomeUnavailable(error)) throw new MemoryMapHostError('sandbox-home-unavailable');
    throw error;
  }
}

async function spawnInferenceChild(readRoute: () => LocalInferenceRoute, signal: AbortSignal, beginWorker?: BeginMemoryWorker, session = false): Promise<{
  input: Readable; output: Writable; stop: () => void | Promise<void>; assertStillValid: () => void; drainOutput?: true;
}> {
  signal.throwIfAborted();
  const { route, assertStillValid: assertRoute } = bindLocalEmbeddingRuntime(readRoute);
  const assertStillValid = () => {
    signal.throwIfAborted();
    assertRoute();
  };
  const entry = join(mainDir, 'memory-map-child.js');
  const baseEnv = buildSafeChildEnv({ ELECTRON_RUN_AS_NODE: '1', ...TELEMETRY_OPT_OUT });
  if (route === 'mxc') {
    // Configured read denies omit OS content reachable only through package ACLs. A development build's container reads only
    // its staged copy: the holder image folder and the staged entry inside it.
    const runtimeReadRoots = [dirname(mxcHolderExecutable())];
    assertStillValid();
    const exit = beginWorker?.('container');
    const holder = await spawnMxcBundledHolder({
      label: INFERENCE_CHILD_LABEL,
      command: hostExecutable(),
      args: session ? [mxcHolderAppEntry(entry), INFERENCE_SESSION_ARG] : [mxcHolderAppEntry(entry)],
      ...(session ? { replacementScope: 'memory-retrieval-session' } : {}),
      baseEnv,
      holderEnv: TELEMETRY_OPT_OUT,
      allowRead: runtimeReadRoots,
      ownedReadRoots: runtimeReadRoots,
      allowWrite: [],
      egressOwner: INFERENCE_EGRESS_OWNER,
      workerTransport: 'stdio-control-v1',
      signal,
      assertStillValid,
    }).catch(error => {
      if (error instanceof MxcProcessCleanupError) exit?.lost();
      else exit?.confirmed();
      throw error;
    });
    const stop = async () => {
      try { await holder.release(); } catch (error) { exit?.lost(); throw error; }
      exit?.confirmed();
    };
    try {
      // Local inference runs only in a Windows container, whose supervisor owns the input fence.
      if (holder.confinement !== 'windows-mxc') throw new MxcProcessContractError('Local inference holder is not a Windows container');
      // The supervisor splits a write into frames across yields; each frame takes the same check.
      holder.process.fenceInput(assertStillValid);
      holder.process.stderr.resume();
      return { input: holder.process.stdout, output: holder.process.stdin, stop, assertStillValid, drainOutput: true };
    } catch (error) {
      await stop();
      throw error;
    }
  }

  if (session) throw new MemoryMapHostError('local-runtime-unavailable');
  const exit = beginWorker?.('unconfined');
  const home = sandboxHomeOrRefusal(() => exit?.confirmed(), () => exit?.lost());
  try {
    const cwd = win32SystemBinary('');
    if (!isAbsolute(entry)) throw new Error('Inference child entry must be absolute');
    assertStillValid();
    const running = commitWindowsExtensionStart(() => spawnManaged(hostExecutable(), [entry], {
      cwd, env: { ...baseEnv, ...home.env, ...TELEMETRY_OPT_OUT }, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    }, { label: INFERENCE_CHILD_LABEL }, home.onSpawn), 'ordinary-host');
    running.stderr?.resume();
    const { stdout, stdin } = running;
    if (!stdout || !stdin) throw new Error('[memory-map-inference] the child has no pipes');
    return { input: stdout, output: stdin, stop: home.stop, assertStillValid };
  } catch (error) {
    await home.stop();
    throw error;
  }
}

/** The original route receipt and the holder's input fence span the session.
 * Never start a replacement until its predecessor's exit was confirmed. */
export function createMxcRetrievalSession(assertAdmitted: () => void) {
  let closing: Promise<void> | undefined;
  const session = new InferenceSession({
    spawn: async signal => {
      const admission = await refreshLocalInferenceAdmission();
      await closing;
      const child = await spawnInferenceChild(() => {
        assertAdmitted();
        return assertLocalEmbeddingRuntime(false, admission);
      }, signal, undefined, true);
      const check = () => {
        try { child.assertStillValid(); } catch { session.stop(); }
      };
      const unwatchStatus = onSandboxStatusChanged(check);
      const unwatchEvidence = onWindowsContainerEvidenceChanged(check);
      return {
        ...child,
        stop: () => {
          unwatchStatus();
          unwatchEvidence();
          closing = Promise.resolve(child.stop());
          return closing;
        },
      };
    },
    writeFirstFrame: writeRequest,
    assertAdmitted,
    idleMs: 10 * 60_000,
    requestTimeoutMs: 120_000,
  });
  return session;
}

export async function runInferenceChild<T>(folder: string, task: MemoryInferenceTask, signal: AbortSignal,
  onProgress?: (progress: MemoryMapProgress) => void, readLocalInferencePreference?: () => boolean,
  onAdmission?: OnInferenceAdmission, beginWorker?: BeginMemoryWorker): Promise<T> {
  signal.throwIfAborted();
  const admission = await refreshLocalInferenceAdmission();
  const readRoute = () => assertLocalEmbeddingRuntime(readLocalInferencePreference?.(), admission);
  signal.throwIfAborted();
  const taskJson = JSON.stringify(task);
  const lengths = [Buffer.byteLength(taskJson, 'utf8'), ...INFERENCE_FILES.map(file => file.bytes)];
  checkedInferenceFrameBytes(lengths);
  const { input, output, stop, assertStillValid, drainOutput } = await spawnInferenceChild(readRoute, signal, beginWorker);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const lines = createInterface({ input });
    const finish = (error?: Error, value?: T) => {
      if (settled) return; settled = true;
      signal.removeEventListener('abort', abort);
      lines.close();
      // The holder drains its terminal frame.
      if (error && !drainOutput) {
        output.destroy();
        input.destroy();
      }
      void Promise.resolve().then(stop).then(
        () => {
          if (error) { reject(error); return; }
          // Cleanup yielded, so the result leaves under the receipt as it stands now.
          try {
            commitUnderAdmission(assertStillValid, () => {
              onAdmission?.(assertStillValid);
              resolve(value as T);
            });
          } catch (refusal) { reject(refusal as Error); }
        },
        (cleanupError: unknown) => reject(cleanupError instanceof ManagedExitUnconfirmedError || cleanupError instanceof MxcProcessCleanupError
          ? cleanupError : error ?? cleanupError),
      );
    };
    const abort = () => finish(new Error('Memory worker cancelled'));
    const failed = () => finish(new Error('Memory worker failed'));
    const refuse = (error: unknown) => finish(error instanceof Error ? error : new Error('Memory worker failed'));
    input.on('error', failed);
    output.on('error', failed);
    // The line reader re-emits its input's errors.
    lines.on('error', failed);
    lines.on('line', line => {
      if (settled) return;
      let message: { kind?: string; progress?: MemoryMapProgress; value?: unknown; error?: unknown };
      try { message = JSON.parse(line) as typeof message; } catch { finish(new Error('Memory worker failed')); return; }
      if (message.kind === 'progress') {
        const { progress } = message;
        if (progress === undefined || onProgress === undefined) return;
        try { commitUnderAdmission(assertStillValid, () => onProgress(progress)); } catch (error) { refuse(error); }
      }
      else if (message.kind === 'result') {
        try { assertStillValid(); } catch (error) { refuse(error); return; }
        finish(undefined, message.value as T);
      }
      else if (message.kind === 'error' && (message.error === 'invalid-input' || message.error === 'model-integrity-failed' || message.error === 'catalog-too-large')) finish(new MemoryMapHostError(message.error));
      else finish(new Error('Memory worker failed'));
    });
    lines.once('close', () => finish(new Error('Memory worker exited before completion')));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { abort(); return; }
    try { assertStillValid(); } catch (error) { refuse(error); return; }
    void writeRequest(output, folder, taskJson, lengths, assertStillValid).catch(refuse);
  });
}
