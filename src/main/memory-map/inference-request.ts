import type { MemoryMapRecord } from '../../shared/memory-map.js';
import { MemoryMapHostError } from './errors.js';
import { MODEL_FILES } from './model-manifest.js';

// The prefix carries four big-endian uint32 lengths: task JSON and the three inference files.
export const INFERENCE_PREFIX_BYTES = 16;
export const INFERENCE_ACCOUNT_RELAY_ARG = '--ave-inference-account-relay';
export const INFERENCE_ACCOUNT_EXIT_RECEIPT = 'AVE_INFERENCE_TARGET_TREE_EMPTY';
export function writeInferenceAccountExitReceipt(): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stderr.write(`${INFERENCE_ACCOUNT_EXIT_RECEIPT}\n`, error => error ? reject(error) : resolve());
  });
}
export const INFERENCE_FILES = MODEL_FILES.slice(0, 3);
/**
 * Starts the inference child as a session for memory retrieval: its first frame carries the task and the verified model
 * files as for a single request, and each later frame carries only a task (file lengths 0) for the model it already loaded.
 */
export const INFERENCE_SESSION_ARG = '--ave-inference-session';
// JSON uses up to six bytes per UTF-16 unit, plus the escaped newline, quotes and comma.
// The budget covers 4,000 managed notes at the 120-unit title and 8,000-unit body limits.
export const MAX_INFERENCE_TASK_BYTES = 80 + 4_000 * (6 * (120 + 8_000) + 5);
const MAX_FRAME_BYTES = INFERENCE_PREFIX_BYTES + MAX_INFERENCE_TASK_BYTES + INFERENCE_FILES.reduce((sum, file) => sum + file.bytes, 0);

export function checkedInferenceFrameBytes(lengths: readonly number[]): number {
  const [taskBytes, ...fileBytes] = lengths;
  const total = lengths.reduce((sum, bytes) => sum + bytes, INFERENCE_PREFIX_BYTES);
  if (fileBytes.length !== INFERENCE_FILES.length || INFERENCE_FILES.some((file, index) => file.bytes !== fileBytes[index])) {
    throw new MemoryMapHostError('model-integrity-failed');
  }
  if (!Number.isInteger(taskBytes) || taskBytes <= 0) {
    throw new MemoryMapHostError('invalid-input');
  }
  if (taskBytes > MAX_INFERENCE_TASK_BYTES || total > MAX_FRAME_BYTES) throw new MemoryMapHostError('catalog-too-large');
  return total;
}

/** A session frame after the first: a task and no files. */
export function checkedSessionTaskFrameBytes(lengths: readonly number[]): number {
  const [taskBytes, ...fileBytes] = lengths;
  if (fileBytes.length !== INFERENCE_FILES.length || fileBytes.some(bytes => bytes !== 0)) throw new MemoryMapHostError('invalid-input');
  if (!Number.isInteger(taskBytes) || taskBytes <= 0) throw new MemoryMapHostError('invalid-input');
  if (taskBytes > MAX_INFERENCE_TASK_BYTES) throw new MemoryMapHostError('catalog-too-large');
  return INFERENCE_PREFIX_BYTES + taskBytes;
}

export function planLocalEmbeddingBatch(missing: readonly { record: MemoryMapRecord }[], start: number, jobId: string, maxTaskBytes: number) {
  const texts: string[] = [];
  const task = { kind: 'embed-batch' as const, texts, jobId };
  let taskBytes = Buffer.byteLength(JSON.stringify(task));
  for (let index = start; index < missing.length; index++) {
    const { record } = missing[index];
    const text = `${record.title}\n${record.text}`;
    const bytes = Buffer.byteLength(JSON.stringify(text)) + (texts.length ? 1 : 0);
    if (taskBytes + bytes > maxTaskBytes) break;
    taskBytes += bytes;
    texts.push(text);
  }
  if (!texts.length) throw new MemoryMapHostError('catalog-too-large');
  return task;
}
