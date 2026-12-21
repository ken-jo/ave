import type { Readable, Writable } from 'node:stream';
import { acceptHostOverLoopback, parseChildLaunchArgs } from '../../plugins/isolation/child-loopback-link.js';
import type { MemoryMapProgress } from '../../shared/memory-map.js';
import { TOOL_TIMEOUT_POLICY } from '../../shared/tool-timeout-policy.js';
import type { LocalModelBytes } from './embedding.js';
import { MemoryMapHostError } from './errors.js';
import { checkedInferenceFrameBytes, checkedSessionTaskFrameBytes, INFERENCE_ACCOUNT_RELAY_ARG, INFERENCE_PREFIX_BYTES, writeInferenceAccountExitReceipt } from './inference-request.js';
import type { MemoryInferenceTask } from './worker-client.js';

export type InferenceHandler = (task: MemoryInferenceTask, files: LocalModelBytes, onProgress: (progress: MemoryMapProgress) => void) => Promise<unknown>;

async function readRequest(input: Readable): Promise<{ task: MemoryInferenceTask; files: LocalModelBytes }> {
  const prefix = Buffer.alloc(INFERENCE_PREFIX_BYTES);
  let prefixBytes = 0;
  let payload: Buffer | undefined;
  let payloadBytes = 0;
  // The request and response can share a socket, so keep its write side open.
  for await (const data of input.iterator({ destroyOnReturn: false })) {
    const chunk = data as Buffer;
    let offset = 0;
    if (payload === undefined) {
      offset = chunk.copy(prefix, prefixBytes);
      prefixBytes += offset;
      if (prefixBytes < prefix.length) continue;
      const lengths = [prefix.readUInt32BE(0), prefix.readUInt32BE(4), prefix.readUInt32BE(8), prefix.readUInt32BE(12)];
      const payloadSize = checkedInferenceFrameBytes(lengths) - prefix.length;
      if (chunk.length - offset > payloadSize) throw new MemoryMapHostError('invalid-input');
      payload = Buffer.allocUnsafe(payloadSize);
    }
    if (payloadBytes + chunk.length - offset > payload.length) throw new MemoryMapHostError('invalid-input');
    payloadBytes += chunk.copy(payload, payloadBytes, offset);
    if (payloadBytes !== payload.length) continue;
    const modelAt = prefix.readUInt32BE(0);
    const tokenizerAt = modelAt + prefix.readUInt32BE(4);
    const configAt = tokenizerAt + prefix.readUInt32BE(8);
    return {
      task: JSON.parse(payload.subarray(0, modelAt).toString('utf8')) as MemoryInferenceTask,
      files: { model: payload.subarray(modelAt, tokenizerAt), tokenizer: payload.subarray(tokenizerAt, configAt), tokenizerConfig: payload.subarray(configAt) },
    };
  }
  throw new Error('The inference request ended early');
}

/** One session frame, or `undefined` when the host closed the pipe between frames. */
async function readSessionFrame(input: Readable, loaded: boolean): Promise<{ task: MemoryInferenceTask; files?: LocalModelBytes } | undefined> {
  const prefix = Buffer.alloc(INFERENCE_PREFIX_BYTES);
  let prefixBytes = 0;
  let payload: Buffer | undefined;
  let payloadBytes = 0;
  for await (const data of input.iterator({ destroyOnReturn: false })) {
    const chunk = data as Buffer;
    let offset = 0;
    if (payload === undefined) {
      offset = chunk.copy(prefix, prefixBytes);
      prefixBytes += offset;
      if (prefixBytes < prefix.length) continue;
      const lengths = [prefix.readUInt32BE(0), prefix.readUInt32BE(4), prefix.readUInt32BE(8), prefix.readUInt32BE(12)];
      // The host sends the model once; every later frame is a task alone.
      const payloadSize = (loaded ? checkedSessionTaskFrameBytes(lengths) : checkedInferenceFrameBytes(lengths)) - prefix.length;
      // The host writes the next frame only after this one's reply, so a chunk never runs past the frame.
      if (chunk.length - offset > payloadSize) throw new MemoryMapHostError('invalid-input');
      payload = Buffer.allocUnsafe(payloadSize);
    }
    if (payloadBytes + chunk.length - offset > payload.length) throw new MemoryMapHostError('invalid-input');
    payloadBytes += chunk.copy(payload, payloadBytes, offset);
    if (payloadBytes !== payload.length) continue;
    const modelAt = prefix.readUInt32BE(0);
    const task = JSON.parse(payload.subarray(0, modelAt).toString('utf8')) as MemoryInferenceTask;
    if (loaded) return { task };
    const tokenizerAt = modelAt + prefix.readUInt32BE(4);
    const configAt = tokenizerAt + prefix.readUInt32BE(8);
    return { task, files: { model: payload.subarray(modelAt, tokenizerAt), tokenizer: payload.subarray(tokenizerAt, configAt), tokenizerConfig: payload.subarray(configAt) } };
  }
  if (prefixBytes !== 0) throw new Error('The inference request ended early');
  return undefined;
}

export interface InferenceSessionHandler<M> {
  /** Load the model from the first frame's verified bytes. */
  open(files: LocalModelBytes): Promise<M>;
  run(model: M, task: MemoryInferenceTask, onProgress: (progress: MemoryMapProgress) => void): Promise<unknown>;
  close(model: M): Promise<void>;
}

/**
 * The child's side of a session over stdio (macOS and Linux holders): one reply line per frame, the model loaded once
 * from the first frame, until the host closes the pipe. A frame that cannot be read ends the session.
 */
export async function serveInferenceSession<M>(handler: InferenceSessionHandler<M>, input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  const send = (message: object) => new Promise<void>(resolve => { output.write(`${JSON.stringify(message)}\n`, () => resolve()); });
  let model: M | undefined;
  try {
    for (;;) {
      let frame: Awaited<ReturnType<typeof readSessionFrame>>;
      try {
        frame = await readSessionFrame(input, model !== undefined);
      } catch (error) {
        await send({ kind: 'error', error: error instanceof MemoryMapHostError ? error.code : 'graph-build-failed' });
        return;
      }
      if (!frame) return;
      try {
        if (model === undefined) {
          if (!frame.files) throw new MemoryMapHostError('invalid-input');
          model = await handler.open(frame.files);
        }
        const value = await handler.run(model, frame.task, progress => { void send({ kind: 'progress', progress }); });
        await send({ kind: 'result', value });
      } catch (error) {
        await send({ kind: 'error', error: error instanceof MemoryMapHostError ? error.code : 'graph-build-failed' });
        // A model that failed to load is not retried in this process.
        if (model === undefined) return;
      }
    }
  } finally {
    if (model !== undefined) await handler.close(model);
  }
}

async function serve(input: Readable, output: Writable, handle: InferenceHandler): Promise<void> {
  const send = (message: object) => new Promise<void>(resolve => { output.write(`${JSON.stringify(message)}\n`, () => resolve()); });
  try {
    const { task, files } = await readRequest(input);
    const value = await handle(task, files, progress => { void send({ kind: 'progress', progress }); });
    await send({ kind: 'result', value });
  } catch (error) {
    await send({ kind: 'error', error: error instanceof MemoryMapHostError ? error.code : 'graph-build-failed' });
  }
}

/** The child's side of one request: stdio where the host owns the pipes, the authenticated loopback channel under the Windows sandbox. */
export async function serveInferenceChild(handle: InferenceHandler): Promise<void> {
  const args = process.argv.slice(2);
  const accountRelay = args[0] === INFERENCE_ACCOUNT_RELAY_ARG;
  if (accountRelay) {
    let serveRelay: typeof import('./inference-account-relay.js').serveInferenceAccountRelay;
    let env: Readonly<Record<string, string>>;
    try {
      const mode = parseChildLaunchArgs(args.slice(1));
      if (mode.transport !== 'loopback') throw new Error('Inference account relay requires loopback');
      ({ serveInferenceAccountRelay: serveRelay } = await import('./inference-account-relay.js'));
      env = mode.env;
    } catch (error) {
      if (process.platform === 'win32') await writeInferenceAccountExitReceipt();
      throw error;
    }
    return serveRelay(env);
  }
  const mode = parseChildLaunchArgs(args);
  if (mode.transport === 'relay') throw new Error('The inference child has no relay transport');
  if (mode.transport === 'stdio') return serve(process.stdin, process.stdout, handle);
  for (const [name, value] of Object.entries(mode.env)) process.env[name] = value;
  const socket = await acceptHostOverLoopback({
    announce: line => { process.stdout.write(line); },
    acceptTimeoutMs: TOOL_TIMEOUT_POLICY.windowsInferenceChildAcceptMs,
    handshakeTimeoutMs: TOOL_TIMEOUT_POLICY.windowsInferenceChildHandshakeMs,
  });
  await serve(socket, socket, handle);
}
