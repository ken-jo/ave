import { createInterface, type Interface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { createLogger } from '../../lib/logger.js';
import { MemoryMapHostError } from './errors.js';
import { INFERENCE_FILES, INFERENCE_PREFIX_BYTES, checkedInferenceFrameBytes, checkedSessionTaskFrameBytes } from './inference-request.js';
import type { MemoryInferenceTask } from './worker-client.js';

const log = createLogger('memory-inference-session');

/** The running session child: its pipes and one idempotent way to end it. */
export interface SessionChild {
  readonly input: Readable;
  readonly output: Writable;
  /** A supervised transport owns its terminal frame and drain. */
  readonly drainOutput?: true;
  assertStillValid?(): void;
  stop(): void | Promise<void>;
}

export interface InferenceSessionOptions {
  /** Start the child in session mode, confined as the single-request child is. `signal` ends a start in progress. */
  spawn(signal: AbortSignal): Promise<SessionChild>;
  /** Write the first frame: the task and the model files, hashed again while they stream. */
  writeFirstFrame(output: Writable, folder: string, taskJson: string, lengths: readonly number[], assertCurrent: () => void): Promise<void>;
  /** The inference route admission; checked before every request is written and before every result is returned. */
  assertAdmitted(): void;
  /** Stop a child that has served nothing for this long. */
  idleMs: number;
  /** Stop a child whose request has run this long (a stuck child must not hold the queue). */
  requestTimeoutMs: number;
}

export type InferencePurpose = 'query' | 'backfill';

interface Job {
  readonly folder: string;
  readonly task: MemoryInferenceTask;
  readonly purpose: InferencePurpose;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly signal: AbortSignal;
  settled: boolean;
  detach?: () => void;
}

interface Running {
  readonly child: SessionChild;
  readonly folder: string;
  readonly lines: Interface;
  loaded: boolean;
  stopped: boolean;
}

function frameError(code: unknown): Error {
  return code === 'invalid-input' || code === 'model-integrity-failed' || code === 'catalog-too-large'
    ? new MemoryMapHostError(code) : new Error('Memory worker failed');
}

/**
 * One warm inference child for memory retrieval. The model is delivered and loaded once; later requests send only a task.
 * Requests run one at a time, a turn's query before queued backfill. A caller's abort during a cold start ends only its
 * wait, so the deadline does not throw the loading away; an abort of a request a warm child is running restarts the child,
 * since the request cannot be cancelled inside it. Admission is re-checked per request, and the child stops when it
 * fails, when the model folder changes, after an idle period, on a stuck request, and on `stop()`.
 */
export class InferenceSession {
  private readonly options: InferenceSessionOptions;
  private readonly queue: Job[] = [];
  private running: Running | undefined;
  private current: Job | undefined;
  private busy = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private lifetime = new AbortController();

  constructor(options: InferenceSessionOptions) {
    this.options = options;
  }

  run<T>(folder: string, task: MemoryInferenceTask, signal: AbortSignal, purpose: InferencePurpose): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Memory worker cancelled'));
    return new Promise<T>((resolve, reject) => {
      const job: Job = { folder, task, purpose, signal, settled: false, resolve: value => resolve(value as T), reject };
      const abort = () => {
        const running = this.running;
        this.settle(job, new Error('Memory worker cancelled'));
        // The protocol cannot cancel a request inside the child. A warm child still busy with an abandoned request would make
        // every later request queue behind it, so it is restarted; a child still loading the model is left to finish loading.
        if (this.current === job && running?.loaded) this.stopChild(running);
      };
      signal.addEventListener('abort', abort, { once: true });
      job.detach = () => signal.removeEventListener('abort', abort);
      this.queue.push(job);
      void this.pump();
    });
  }

  /** End the child and refuse everything queued; the next request starts a new child. */
  stop(): void {
    for (const job of this.queue.splice(0)) this.settle(job, new Error('Memory worker stopped'));
    if (this.current) this.settle(this.current, new Error('Memory worker stopped'));
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.stopChild();
  }

  private settle(job: Job, error?: Error, value?: unknown): void {
    if (job.settled) return;
    job.settled = true;
    job.detach?.();
    const index = this.queue.indexOf(job);
    if (index >= 0) this.queue.splice(index, 1);
    if (error) job.reject(error);
    else job.resolve(value);
  }

  private next(): Job | undefined {
    const index = this.queue.findIndex(job => job.purpose === 'query');
    return this.queue.splice(Math.max(index, 0), 1)[0];
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    const job = this.next();
    if (!job) return;
    this.busy = true;
    clearTimeout(this.idleTimer);
    try {
      if (!job.settled) await this.serve(job);
    } finally {
      this.current = undefined;
      this.busy = false;
      if (this.queue.length > 0) void this.pump();
      else if (this.running) this.armIdle();
    }
  }

  private armIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { if (!this.busy && this.queue.length === 0) this.stopChild(); }, this.options.idleMs);
    (this.idleTimer as { unref?: () => void }).unref?.();
  }

  private async serve(job: Job): Promise<void> {
    this.current = job;
    try {
      this.options.assertAdmitted();
    } catch (error) {
      this.stopChild();
      this.settle(job, error as Error);
      return;
    }
    if (this.running && (this.running.stopped || this.running.folder !== job.folder)) this.stopChild();
    let running = this.running;
    try {
      if (!running) {
        const lifetime = this.lifetime.signal;
        const child = await this.options.spawn(lifetime);
        // Stopped while it started (setting off, quit): the new child never receives the model.
        if (lifetime.aborted) {
          void Promise.resolve().then(() => child.stop()).catch((error: unknown) => log.warn(`inference session child stop failed: ${String(error)}`));
          this.settle(job, new Error('Memory worker stopped'));
          return;
        }
        running = { child, folder: job.folder, lines: createInterface({ input: child.input }), loaded: false, stopped: false };
        this.running = running;
        const started = running;
        const closed = () => {
          started.stopped = true;
          if (!this.current) this.stopChild(started);
        };
        const broken = () => { closed(); started.lines.emit('broken'); };
        started.lines.once('close', closed);
        // The line reader re-emits its input's errors.
        started.lines.on('error', broken);
        child.input.on('error', broken);
        child.output.on('error', broken);
      }
      running.child.assertStillValid?.();
      const value = await this.exchange(running, job);
      running.child.assertStillValid?.();
      this.options.assertAdmitted();
      this.settle(job, undefined, value);
    } catch (error) {
      if (running) this.stopChild(running);
      this.settle(job, error instanceof Error ? error : new Error('Memory worker failed'));
    }
  }

  private exchange(running: Running, job: Job): Promise<unknown> {
    const taskJson = JSON.stringify(job.task);
    const taskBytes = Buffer.byteLength(taskJson, 'utf8');
    const first = !running.loaded;
    const lengths = first ? [taskBytes, ...INFERENCE_FILES.map(file => file.bytes)] : [taskBytes, 0, 0, 0];
    if (first) checkedInferenceFrameBytes(lengths);
    else checkedSessionTaskFrameBytes(lengths);
    return new Promise<unknown>((resolve, reject) => {
      let done = false;
      const finish = (error?: Error, value?: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        running.lines.off('line', onLine);
        running.lines.off('close', onClose);
        running.lines.off('broken', onBroken);
        if (error) reject(error);
        else resolve(value);
      };
      const timer = setTimeout(() => finish(new Error('Memory worker timed out')), this.options.requestTimeoutMs);
      const onClose = () => finish(new Error('Memory worker exited before completion'));
      const onBroken = () => finish(new Error('Memory worker failed'));
      const onLine = (line: string) => {
        let message: { kind?: string; value?: unknown; error?: unknown };
        try { message = JSON.parse(line) as typeof message; } catch { finish(new Error('Memory worker failed')); return; }
        if (message.kind === 'progress') return;
        if (message.kind === 'result') {
          running.loaded = true;
          finish(undefined, message.value);
        } else finish(frameError(message.error));
      };
      running.lines.on('line', onLine);
      running.lines.once('close', onClose);
      running.lines.once('broken', onBroken);
      if (running.stopped) { onClose(); return; }
      const write = first
        ? this.options.writeFirstFrame(running.child.output, running.folder, taskJson, lengths, () => {
          this.options.assertAdmitted();
          running.child.assertStillValid?.();
        })
        : new Promise<void>((writeResolve, writeReject) => {
          const prefix = Buffer.alloc(INFERENCE_PREFIX_BYTES);
          for (const [index, bytes] of lengths.entries()) prefix.writeUInt32BE(bytes, index * 4);
          running.child.output.write(Buffer.concat([prefix, Buffer.from(taskJson, 'utf8')]), error => (error ? writeReject(error) : writeResolve()));
        });
      write.catch((error: unknown) => finish(error instanceof Error ? error : new Error('Memory worker failed')));
    });
  }

  private stopChild(only?: Running): void {
    const running = this.running;
    if (!running || (only && only !== running)) return;
    this.running = undefined;
    clearTimeout(this.idleTimer);
    running.stopped = true;
    running.lines.close();
    if (!running.child.drainOutput) running.child.output.end();
    void Promise.resolve().then(() => running.child.stop()).catch((error: unknown) => log.warn(`inference session child stop failed: ${String(error)}`));
  }
}
