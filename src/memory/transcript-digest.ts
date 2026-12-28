import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { getRuntimePaths } from "../main/runtime-paths.js";

// One ordered hash, with at most one outstanding view. The caller can parse
// that view immediately but must await the acknowledgement before refilling it.
export function transcriptDigest(size: number, signal?: AbortSignal) {
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const worker = new Worker(join(getRuntimePaths().mainDir, `transcript-digest-worker${ext}`), {
    workerData: size,
    ...(ext === ".ts" ? { execArgv: ["--import", "tsx"] } : {}),
  });
  let failure: Error | undefined;
  let pending: ((result: number | string | Error) => void) | undefined;
  function fail(error: Error) {
    failure = error;
    pending?.(error);
  }
  const abort = () => fail(new Error("Transcript digest cancelled"));
  signal?.addEventListener("abort", abort, { once: true });
  worker.on("error", fail);
  worker.on("messageerror", fail);
  worker.on("exit", () => fail(new Error("Transcript digest worker exited")));
  worker.on("message", (result: number | string) => {
    pending?.(result);
    pending = undefined;
  });
  return {
    update(offset: number, bytes: Buffer) {
      if (failure) throw failure;
      if (pending || !(bytes.buffer instanceof SharedArrayBuffer)) throw new Error("Invalid digest buffer");
      const ack = new Promise<number | string | Error>(resolve => { pending = resolve; });
      worker.postMessage({ offset, bytes });
      return ack;
    },
    close() {
      signal?.removeEventListener("abort", abort);
      return worker.terminate();
    },
  };
}
