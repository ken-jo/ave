import { duplexPair, PassThrough, type Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serveInferenceSession } from '../inference-child-serve.js';
import { InferenceSession, type InferenceSessionOptions, type SessionChild } from '../inference-session.js';
import { MemoryMapHostError } from '../errors.js';
import type { MemoryInferenceTask } from '../worker-client.js';

vi.mock('../model-manifest.js', () => ({ MODEL_FILES: [{ bytes: 2 }, { bytes: 3 }, { bytes: 4 }] }));

const FILES = [Buffer.from('mm'), Buffer.from('tok'), Buffer.from('conf')];
const embed = (text: string): MemoryInferenceTask => ({ kind: 'embed-batch', texts: [text], jobId: 'job' });

async function writeFirstFrame(output: Writable, _folder: string, taskJson: string, lengths: readonly number[]): Promise<void> {
  const prefix = Buffer.alloc(16);
  for (const [index, bytes] of lengths.entries()) prefix.writeUInt32BE(bytes, index * 4);
  output.write(Buffer.concat([prefix, Buffer.from(taskJson), ...FILES]));
}

/** A session whose child is the real session server over an in-process pipe, with a handler that counts model loads. */
function realChildSession(overrides: Partial<InferenceSessionOptions> = {}) {
  const loads: string[] = [];
  const served: string[] = [];
  const spawn = vi.fn(async (): Promise<SessionChild> => {
    const [host, child] = duplexPair();
    void serveInferenceSession({
      open: async (files) => { loads.push(files.model.toString()); return { id: loads.length }; },
      run: async (model, task) => {
        if (task.kind !== 'embed-batch') throw new Error('unexpected task');
        served.push(task.texts[0] ?? '');
        return task.texts.map(() => [model.id]);
      },
      close: async () => {},
    }, child, child);
    return { input: host, output: host, stop: () => { host.destroy(); } };
  });
  const session = new InferenceSession({
    spawn, writeFirstFrame, assertAdmitted: () => {}, idleMs: 60_000, requestTimeoutMs: 60_000, ...overrides,
  });
  return { session, spawn, loads, served };
}

/** A scripted child: each frame the host writes waits until the test answers it. */
function scriptedSession(
  overrides: Partial<InferenceSessionOptions> = {},
  childOptions: Pick<SessionChild, 'assertStillValid' | 'drainOutput'> = {},
) {
  const frames: Array<{ answer: (value: unknown) => void; fail: () => void }> = [];
  const children: PassThrough[] = [];
  const outputs: PassThrough[] = [];
  const stops = vi.fn();
  const spawn = vi.fn(async (): Promise<SessionChild> => {
    const input = new PassThrough();
    const output = new PassThrough();
    children.push(input);
    outputs.push(output);
    output.on('data', () => {
      frames.push({
        answer: (value) => input.write(`${JSON.stringify({ kind: 'result', value })}\n`),
        fail: () => input.end(),
      });
    });
    return { ...childOptions, input, output, stop: () => { stops(); input.end(); } };
  });
  const session = new InferenceSession({
    spawn, writeFirstFrame, assertAdmitted: () => {}, idleMs: 60_000, requestTimeoutMs: 60_000, ...overrides,
  });
  return { session, spawn, frames, stops, children, outputs };
}

const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error('not yet'); });

afterEach(() => { vi.useRealTimers(); });

describe('memory retrieval inference session', () => {
  it('releases an idle child that exits before the idle deadline', async () => {
    const { session, children, frames, stops } = scriptedSession();
    const request = session.run('/model', embed('query'), new AbortController().signal, 'query');
    await until(() => frames.length === 1);
    frames[0]?.answer([[1]]);
    await request;
    await new Promise<void>(resolve => setImmediate(resolve));
    children[0]?.end();
    await until(() => stops.mock.calls.length === 1);
    session.stop();
    expect(stops).toHaveBeenCalledTimes(1);
  });

  it('loads the model once and sends only tasks afterwards', async () => {
    const { session, spawn, loads, served } = realChildSession();
    const signal = new AbortController().signal;
    await expect(session.run('/model', embed('first'), signal, 'query')).resolves.toEqual([[1]]);
    await expect(session.run('/model', embed('second'), signal, 'backfill')).resolves.toEqual([[1]]);
    await expect(session.run('/model', embed('third'), signal, 'query')).resolves.toEqual([[1]]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(loads).toEqual(['mm']);
    expect(served).toEqual(['first', 'second', 'third']);
    session.stop();
  });

  it('serves a queued query before queued backfill', async () => {
    const { session, frames } = scriptedSession();
    const signal = new AbortController().signal;
    const order: string[] = [];
    const first = session.run('/model', embed('backfill-1'), signal, 'backfill').then(() => order.push('backfill-1'));
    await until(() => frames.length === 1);
    const second = session.run('/model', embed('backfill-2'), signal, 'backfill').then(() => order.push('backfill-2'));
    const query = session.run('/model', embed('query'), signal, 'query').then(() => order.push('query'));
    frames[0]?.answer([[1]]);
    await until(() => frames.length === 2);
    frames[1]?.answer([[2]]);
    await until(() => frames.length === 3);
    frames[2]?.answer([[3]]);
    await Promise.all([first, second, query]);
    expect(order).toEqual(['backfill-1', 'query', 'backfill-2']);
    session.stop();
  });

  it('ends a caller wait on abort without throwing away the starting child', async () => {
    const { session, spawn, frames } = scriptedSession();
    const deadline = new AbortController();
    const waiting = session.run('/model', embed('cold'), deadline.signal, 'query');
    await until(() => frames.length === 1);
    deadline.abort();
    await expect(waiting).rejects.toThrow('Memory worker cancelled');
    // The child finishes loading and answers; the next request reuses it.
    frames[0]?.answer([[1]]);
    const warm = session.run('/model', embed('warm'), new AbortController().signal, 'query');
    await until(() => frames.length === 2);
    frames[1]?.answer([[2]]);
    await expect(warm).resolves.toEqual([[2]]);
    expect(spawn).toHaveBeenCalledTimes(1);
    session.stop();
  });

  it('restarts a warm child whose request was abandoned, so the next query does not queue behind it', async () => {
    const { session, spawn, frames, stops } = scriptedSession();
    const first = session.run('/model', embed('warm-up'), new AbortController().signal, 'query');
    await until(() => frames.length === 1);
    frames[0]?.answer([[1]]);
    await first;
    const deadline = new AbortController();
    const abandoned = session.run('/model', embed('slow'), deadline.signal, 'query');
    await until(() => frames.length === 2);
    deadline.abort();
    await expect(abandoned).rejects.toThrow('Memory worker cancelled');
    // The busy child is never answered; the next query gets a new child at once.
    const next = session.run('/model', embed('next'), new AbortController().signal, 'query');
    await until(() => frames.length === 3);
    frames[2]?.answer([[3]]);
    await expect(next).resolves.toEqual([[3]]);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(stops).toHaveBeenCalledTimes(1);
    session.stop();
  });

  it('refuses and stops the child when admission fails, and starts again once it holds', async () => {
    let admitted = true;
    const { session, spawn, frames, stops } = scriptedSession({ assertAdmitted: () => { if (!admitted) throw new MemoryMapHostError('local-runtime-unavailable'); } });
    const signal = new AbortController().signal;
    const first = session.run('/model', embed('a'), signal, 'query');
    await until(() => frames.length === 1);
    frames[0]?.answer([[1]]);
    await first;
    admitted = false;
    await expect(session.run('/model', embed('b'), signal, 'query')).rejects.toMatchObject({ code: 'local-runtime-unavailable' });
    expect(stops).toHaveBeenCalledTimes(1);
    admitted = true;
    const again = session.run('/model', embed('c'), signal, 'query');
    await until(() => frames.length === 2);
    frames[1]?.answer([[3]]);
    await expect(again).resolves.toEqual([[3]]);
    expect(spawn).toHaveBeenCalledTimes(2);
    session.stop();
  });

  it('withholds a result when admission is lost while the request runs', async () => {
    let admitted = true;
    const { session, frames } = scriptedSession({ assertAdmitted: () => { if (!admitted) throw new MemoryMapHostError('local-runtime-unavailable'); } });
    const running = session.run('/model', embed('a'), new AbortController().signal, 'query');
    await until(() => frames.length === 1);
    admitted = false;
    frames[0]?.answer([[1]]);
    await expect(running).rejects.toMatchObject({ code: 'local-runtime-unavailable' });
    session.stop();
  });

  it.each(['new', 'warm'])('sends no task to an invalid %s child', async (state) => {
    let valid = true;
    const invalid = new MemoryMapHostError('local-runtime-unavailable');
    const { session, frames, stops, spawn } = scriptedSession({}, {
      assertStillValid() { if (!valid) throw invalid; },
    });
    const signal = new AbortController().signal;
    if (state === 'warm') {
      const first = session.run('/model', embed('first'), signal, 'query');
      await until(() => frames.length === 1);
      frames[0]?.answer([[1]]);
      await expect(first).resolves.toEqual([[1]]);
    }
    valid = false;
    await expect(session.run('/model', embed('blocked'), signal, 'backfill')).rejects.toBe(invalid);
    expect(frames).toHaveLength(state === 'warm' ? 1 : 0);
    expect(spawn).toHaveBeenCalledOnce();
    expect(stops).toHaveBeenCalledOnce();
    session.stop();
  });

  it('withholds a completed frame when the child became invalid and starts fresh on retry', async () => {
    let valid = true;
    const invalid = new MemoryMapHostError('local-runtime-unavailable');
    const { session, frames, stops, spawn } = scriptedSession({}, {
      assertStillValid() { if (!valid) throw invalid; },
    });
    const signal = new AbortController().signal;
    const running = session.run('/model', embed('first'), signal, 'query');
    await until(() => frames.length === 1);
    valid = false;
    frames[0]?.answer([[1]]);
    await expect(running).rejects.toBe(invalid);
    expect(stops).toHaveBeenCalledOnce();
    valid = true;
    const retry = session.run('/model', embed('retry'), signal, 'query');
    await until(() => frames.length === 2);
    frames[1]?.answer([[2]]);
    await expect(retry).resolves.toEqual([[2]]);
    expect(spawn).toHaveBeenCalledTimes(2);
    session.stop();
  });

  it.each(['supervisor', 'session'])('leaves output shutdown to the %s', async (owner) => {
    const { session, frames, stops, outputs } = scriptedSession({}, owner === 'supervisor' ? { drainOutput: true } : {});
    const running = session.run('/model', embed('first'), new AbortController().signal, 'query');
    await until(() => frames.length === 1);
    frames[0]?.answer([[1]]);
    await expect(running).resolves.toEqual([[1]]);
    const output = outputs[0];
    if (!output) throw new Error('missing child output');
    const end = vi.spyOn(output, 'end');
    session.stop();
    await vi.waitFor(() => expect(stops).toHaveBeenCalledOnce());
    expect(end).toHaveBeenCalledTimes(owner === 'session' ? 1 : 0);
    expect(output.writable).toBe(owner === 'supervisor');
    output.destroy();
  });

  it('restarts the child for another model folder', async () => {
    const { session, spawn, frames, stops } = scriptedSession();
    const signal = new AbortController().signal;
    const first = session.run('/model-a', embed('a'), signal, 'query');
    await until(() => frames.length === 1);
    frames[0]?.answer([[1]]);
    await first;
    const second = session.run('/model-b', embed('b'), signal, 'query');
    await until(() => frames.length === 2);
    frames[1]?.answer([[2]]);
    await second;
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(stops).toHaveBeenCalledTimes(1);
    session.stop();
  });

  it('stops an idle child, a stuck child, and everything on stop()', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { session, frames, stops } = scriptedSession({ idleMs: 1_000, requestTimeoutMs: 5_000 });
    const signal = new AbortController().signal;
    const first = session.run('/model', embed('a'), signal, 'query');
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    frames[0]?.answer([[1]]);
    await first;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stops).toHaveBeenCalledTimes(1);

    const stuck = session.run('/model', embed('stuck'), signal, 'backfill');
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    const rejected = expect(stuck).rejects.toThrow('Memory worker timed out');
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    expect(stops).toHaveBeenCalledTimes(2);

    const pending = session.run('/model', embed('pending'), signal, 'query');
    await vi.waitFor(() => expect(frames).toHaveLength(3));
    const queued = session.run('/model', embed('queued'), signal, 'backfill');
    session.stop();
    await expect(pending).rejects.toThrow('Memory worker stopped');
    await expect(queued).rejects.toThrow('Memory worker stopped');
    expect(stops).toHaveBeenCalledTimes(3);
  });

  it('stops a child that finishes starting after stop(), without sending it the model', async () => {
    let started: (child: SessionChild) => void = () => {};
    const output = new PassThrough();
    const written = vi.fn();
    output.on('data', written);
    const childStop = vi.fn();
    const session = new InferenceSession({
      spawn: () => new Promise<SessionChild>(resolve => { started = resolve; }),
      writeFirstFrame, assertAdmitted: () => {}, idleMs: 60_000, requestTimeoutMs: 60_000,
    });
    const waiting = session.run('/model', embed('a'), new AbortController().signal, 'backfill');
    session.stop();
    await expect(waiting).rejects.toThrow('Memory worker stopped');
    started({ input: new PassThrough(), output, stop: childStop });
    await vi.waitFor(() => expect(childStop).toHaveBeenCalledOnce());
    expect(written).not.toHaveBeenCalled();
  });

  it('fails the request when the child pipe errors', async () => {
    const { session, frames, children } = scriptedSession();
    const running = session.run('/model', embed('a'), new AbortController().signal, 'query');
    await until(() => frames.length === 1);
    children[0]?.destroy(new Error('pipe broke'));
    await expect(running).rejects.toThrow(/Memory worker (failed|exited before completion)/);
    session.stop();
  });

  it('fails the request and drops the child when it exits', async () => {
    const { session, spawn, frames } = scriptedSession();
    const signal = new AbortController().signal;
    const first = session.run('/model', embed('a'), signal, 'query');
    await until(() => frames.length === 1);
    frames[0]?.fail();
    await expect(first).rejects.toThrow('Memory worker exited before completion');
    const next = session.run('/model', embed('b'), signal, 'query');
    await until(() => frames.length === 2);
    frames[1]?.answer([[2]]);
    await expect(next).resolves.toEqual([[2]]);
    expect(spawn).toHaveBeenCalledTimes(2);
    session.stop();
  });
});

describe('inference child session server', () => {
  it('refuses a later frame that carries model files again', async () => {
    const [host, child] = duplexPair();
    const replies: unknown[] = [];
    host.on('data', (chunk: Buffer) => { for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) replies.push(JSON.parse(line)); });
    const served = serveInferenceSession({ open: async () => ({}), run: async () => 'ok', close: async () => {} }, child, child);
    const task = JSON.stringify(embed('x'));
    await writeFirstFrame(host, '', task, [Buffer.byteLength(task), 2, 3, 4]);
    await vi.waitFor(() => expect(replies).toEqual([{ kind: 'result', value: 'ok' }]));
    await writeFirstFrame(host, '', task, [Buffer.byteLength(task), 2, 3, 4]);
    await served;
    expect(replies).toEqual([{ kind: 'result', value: 'ok' }, { kind: 'error', error: 'invalid-input' }]);
  });

  it('ends cleanly when the host closes the pipe between frames, closing the model', async () => {
    const [host, child] = duplexPair();
    const close = vi.fn(async () => {});
    const served = serveInferenceSession({ open: async () => ({}), run: async () => 'ok', close }, child, child);
    const task = JSON.stringify(embed('x'));
    host.on('data', () => { host.end(); });
    await writeFirstFrame(host, '', task, [Buffer.byteLength(task), 2, 3, 4]);
    await served;
    expect(close).toHaveBeenCalledOnce();
  });
});
