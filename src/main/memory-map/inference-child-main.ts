import '../bare-program-lookup.js';
import type { MemoryMapProgress } from '../../shared/memory-map.js';
import { errorMessage } from '../../shared/error-message.js';
import { createLocalEmbedder, type Embedder } from './embedding.js';
import { serveInferenceChild, serveInferenceSession } from './inference-child-serve.js';
import { INFERENCE_SESSION_ARG } from './inference-request.js';
import type { MemoryInferenceTask } from './worker-client.js';

async function runTask(embedder: Embedder, task: MemoryInferenceTask, onProgress: (progress: MemoryMapProgress) => void): Promise<unknown> {
  if (task.kind === 'embed') return embedder.embed(task.text);
  const vectors: number[][] = [];
  for (const text of task.texts) {
    vectors.push(await embedder.embed(text));
    onProgress({ jobId: task.jobId, phase: 'embedding', completed: vectors.length, total: task.texts.length });
  }
  return vectors;
}

// The confined inference child: the only process that loads the local model. A session keeps it loaded across requests.
const served = process.argv.slice(2).includes(INFERENCE_SESSION_ARG)
  ? serveInferenceSession({ open: createLocalEmbedder, run: runTask, close: embedder => embedder.dispose() })
  : serveInferenceChild(async (task, files, onProgress) => {
    const embedder = await createLocalEmbedder(files);
    try { return await runTask(embedder, task, onProgress); } finally { await embedder.dispose(); }
  });
served.then(() => process.exit(0), (error: unknown) => {
  process.stderr.write(`[memory-map-child] ${errorMessage(error)}\n`);
  process.exit(1);
});
