import "./bare-program-lookup.js";
import { parentPort, workerData } from "node:worker_threads";
import { buildIndex, type BuildJob } from "../memory/transcript-index-builder.js";
import { TranscriptIndexError } from "../memory/transcript-index-format.js";

const port = parentPort;
if (!port) throw new Error("Transcript worker requires a parent port");
const { job, state } = workerData as { job: BuildJob; state: Int32Array };

// The scanner is synchronous. Bound outstanding storage to one segment while the parent
// creates, syncs and closes it through the private namespace.
try {
  const result = buildIndex(job, (name, bytes, scratch) => {
    const data = Uint8Array.from(bytes);
    Atomics.store(state, 1, 0);
    if (Atomics.load(state, 0)) throw new TranscriptIndexError("stale");
    port.postMessage({ kind: "segment", name, data, scratch }, [data.buffer]);
    Atomics.wait(state, 1, 0);
    if (Atomics.load(state, 1) !== 1) throw new TranscriptIndexError("resource");
  }, bytes => {
    if (Atomics.load(state, 0)) throw new TranscriptIndexError("stale");
    port.postMessage({ kind: "progress", bytes });
  });
  port.postMessage({ kind: "result", ...result });
} catch (error) {
  port.postMessage({ kind: "error", code: error instanceof TranscriptIndexError ? error.code
    : error instanceof RangeError ? "resource" : error instanceof Error && error.message === "Session source changed during scan"
      ? "stale" : "unavailable" });
} finally { port.close(); }
