/**
 * Memory retrieval query-vector latency with the real local model (multilingual-e5-small), through the shipped host code.
 *
 *   bun scripts/perf/bench-memory-query-vector.ts [--model=<folder>] [--download] [--mode=per-request|session|both] [--runs=7] [--json]
 *
 * Modes:
 *   - `per-request` (the Windows path): each query runs `LocalModelManager.validatedPath` (the platform's manager, with its
 *     identity cache), then streams and hashes the verified model files into a new single-request inference child, which
 *     loads the model and embeds the query. The first run is reported apart from the rest.
 *   - `session` (the macOS and Linux path): a fresh `InferenceSession` per cold run, then warm queries on one session.
 *
 * The child is `src/main/memory-map/inference-child-main.ts` run by this runtime over stdio, without the OS holder, the MXC
 * container or the managed-process launch the app adds, and not as Electron-as-node. The numbers are the model delivery,
 * load and embed cost the app pays on top of that launch.
 *
 * `--model` defaults to `.tmp-lane/bench-model`; `--download` fills a missing folder from the pinned revision. A folder the
 * app downloaded works as is (the files sit in its `onnx/` subfolder or directly in it).
 */
import { spawn } from 'node:child_process';
import { mkdir, open, stat, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { writeRequest } from '../../src/main/memory-map/inference-child.js';
import { INFERENCE_FILES, INFERENCE_SESSION_ARG } from '../../src/main/memory-map/inference-request.js';
import { InferenceSession } from '../../src/main/memory-map/inference-session.js';
import { LocalModelManager as PosixModelManager } from '../../src/main/memory-map/model-manager.js';
import { LocalModelManager as WindowsModelManager } from '../../src/main/memory-map/model-manager-win32.js';
import { MODEL_FILES, modelFileUrl } from '../../src/main/memory-map/model-manifest.js';
import type { MemoryInferenceTask } from '../../src/main/memory-map/worker-client.js';

const repo = resolve(import.meta.dirname, '..', '..');
const args = new Map(process.argv.slice(2).map((arg) => {
  const [key = '', value = 'true'] = arg.replace(/^--/, '').split('=');
  return [key, value] as const;
}));
const modelDir = resolve(args.get('model') ?? join(repo, '.tmp-lane', 'bench-model'));
const mode = args.get('mode') ?? 'both';
const runs = Number(args.get('runs') ?? 7);
if (!['per-request', 'session', 'both'].includes(mode) || !Number.isInteger(runs) || runs < 2) {
  throw new Error('usage: --mode=per-request|session|both --runs=<2 or more>');
}
const childEntry = join(repo, 'src', 'main', 'memory-map', 'inference-child-main.ts');
const query = (i: number) => `query: which editor do I use for quick file jumps ${i}`;
const task = (text: string): MemoryInferenceTask => ({ kind: 'embed-batch', texts: [text], jobId: 'bench' });
const since = (start: number) => Math.round(performance.now() - start);

function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, median: sorted[Math.floor(sorted.length / 2)], p90: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)], max: sorted.at(-1) };
}

async function ensureModel(): Promise<void> {
  const missing: string[] = [];
  for (const file of MODEL_FILES) {
    const present = await stat(join(modelDir, file.name)).then(() => true, () => stat(join(modelDir, 'onnx', file.name)).then(() => true, () => false));
    if (!present) missing.push(file.name);
  }
  if (missing.length === 0) return;
  if (args.get('download') !== 'true') throw new Error(`model files missing in ${modelDir}: ${missing.join(', ')} (pass --download)`);
  await mkdir(modelDir, { recursive: true });
  for (const name of missing) {
    const response = await fetch(modelFileUrl(name));
    if (!response.ok) throw new Error(`download ${name}: HTTP ${response.status}`);
    await writeFile(join(modelDir, name), new Uint8Array(await response.arrayBuffer()));
  }
}

function modelManager() {
  // The model folder's parent stands in for the app's model namespace, so the managed-path check holds.
  const root = dirname(modelDir);
  const namespace = {
    dir: root,
    readJson: async (_name: string, fallback: unknown) => fallback,
    writeJson: async () => {},
    childDir: async (name: string) => join(root, name),
    createFile: (name: string) => open(join(root, name), 'wx'),
  };
  const options = { namespace, readPath: () => modelDir, savePath: () => {} } as never;
  return process.platform === 'win32' ? new WindowsModelManager(options) : new PosixModelManager(options);
}

async function perRequest(manager: ReturnType<typeof modelManager>, text: string): Promise<number> {
  const start = performance.now();
  const folder = await manager.validatedPath();
  const child = spawn(process.execPath, [childEntry], { stdio: ['pipe', 'pipe', 'inherit'] });
  const json = JSON.stringify(task(text));
  const done = new Promise<void>((resolveDone, reject) => {
    createInterface({ input: child.stdout }).on('line', (line) => {
      const message = JSON.parse(line) as { kind?: string };
      if (message.kind === 'result') resolveDone();
      else if (message.kind === 'error') reject(new Error(line));
    });
    child.once('exit', (code) => reject(new Error(`child exited ${code}`)));
  });
  await writeRequest(child.stdin, folder, json, [Buffer.byteLength(json), ...INFERENCE_FILES.map((file) => file.bytes)]);
  await done;
  child.kill();
  return since(start);
}

function session(): InferenceSession {
  return new InferenceSession({
    spawn: async () => {
      const child = spawn(process.execPath, [childEntry, INFERENCE_SESSION_ARG], { stdio: ['pipe', 'pipe', 'inherit'] });
      return { input: child.stdout, output: child.stdin, stop: () => { child.kill(); } };
    },
    writeFirstFrame: writeRequest,
    assertAdmitted: () => {},
    idleMs: 600_000,
    requestTimeoutMs: 120_000,
  });
}

await ensureModel();
const signal = new AbortController().signal;
const result: Record<string, unknown> = { platform: `${process.platform}-${process.arch}`, load1Start: loadavg()[0]?.toFixed(1) };
if (mode !== 'session') {
  const manager = modelManager();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) times.push(await perRequest(manager, query(i)));
  result.perRequestMs = { first: times[0], rest: summary(times.slice(1)) };
}
if (mode !== 'per-request') {
  const cold: number[] = [];
  for (let i = 0; i < Math.min(runs, 5); i++) {
    const manager = modelManager();
    const cell = session();
    const start = performance.now();
    await cell.run(await manager.validatedPath(signal), task(query(i)), signal, 'query');
    cold.push(since(start));
    cell.stop();
  }
  result.sessionColdMs = { first: cold[0], rest: summary(cold.slice(1)) };
  const manager = modelManager();
  const cell = session();
  await cell.run(await manager.validatedPath(signal), task(query(0)), signal, 'query');
  const warm: number[] = [];
  for (let i = 1; i <= runs * 4; i++) {
    const start = performance.now();
    await cell.run(await manager.validatedPath(signal), task(query(i)), signal, 'query');
    warm.push(since(start));
  }
  cell.stop();
  result.sessionWarmMs = summary(warm);
}
result.load1End = loadavg()[0]?.toFixed(1);
console.log(args.get('json') === 'true' ? JSON.stringify(result) : JSON.stringify(result, null, 2));
process.exit(0);
