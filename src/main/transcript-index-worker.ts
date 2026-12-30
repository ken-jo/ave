import "./bare-program-lookup.js";
import { parentPort, workerData } from "node:worker_threads";
import { buildIndex, type BuildJob } from "../memory/transcript-index-builder.js";
import { TranscriptIndexError } from "../memory/transcript-index-format.js";
import { SegmentHandoff } from "../memory/transcript-index-handoff.js";

const port = parentPort;
if (!port) throw new Error("Transcript worker requires a parent port");
const { job, state } = workerData as { job: BuildJob; state: Int32Array };

const handoff = new SegmentHandoff(state);
// A pending waitAsync alone does not keep a Node worker alive.
port.ref();
try {
  const result = await buildIndex(job, {
    async save(name, blocks, length, scratch) {
      await handoff.claim();
      const data = new Uint8Array(length);
      let start = 0;
      for (const block of blocks) {
        data.set(block, start);
        start += block.length;
      }
      port.postMessage({ kind: "segment", name, data, scratch }, [data.buffer]);
    },
    drain: () => handoff.drain(),
  }, bytes => {
    handoff.checkActive();
    port.postMessage({ kind: "progress", bytes });
  });
  // The parent joins the last write before publication. No worker wait is needed.
  port.postMessage({ kind: "result", ...result });
} catch (error) {
  port.postMessage({ kind: "error", code: error instanceof TranscriptIndexError ? error.code
    : error instanceof RangeError ? "resource" : error instanceof Error && error.message === "Session source changed during scan"
      ? "stale" : "unavailable" });
} finally { port.close(); }
