import { StringDecoder } from "node:string_decoder";
import { setTimeout as pause } from "node:timers/promises";
import { pendingFrame } from "./packaged-protocol.mjs";

const STDOUT_BYTES = 1024 * 1024;
const STDERR_BYTES = 32_768;
const DIAGNOSTIC_COUNT = 8;
const FRAME_BYTES = 8192;
const MESSAGE_LENGTH = 1024;

function boundedFailureFrame(frame) {
  if (Buffer.byteLength(JSON.stringify(frame)) <= FRAME_BYTES) return frame;
  const { event, name, message } = frame;
  return { event, name: typeof name === "string" ? name.slice(0, 128) : undefined,
    message: typeof message === "string" ? message.slice(0, MESSAGE_LENGTH) : undefined, truncated: true };
}

function retainLatest(entries, entry) {
  if (entries.length === DIAGNOSTIC_COUNT) entries.shift();
  entries.push(entry);
}

export function observePackagedChild(child, budgets) {
  const frames = [], transportErrors = [];
  const decoder = new StringDecoder("utf8");
  let pending = "", stderr = Buffer.alloc(0), bytes = 0, ended = false, failure, childError;
  let stdoutRejected = false;
  const recordError = (source, error) => {
    failure ??= error;
    const code = typeof error.code === "string" ? error.code.slice(0, 64) : undefined;
    retainLatest(transportErrors, { source, ...(code && { code }), message: error.message.slice(0, MESSAGE_LENGTH) });
  };
  child.on("error", (error) => { childError ??= error; ended = true; recordError("child", error); });
  const closed = new Promise((resolve) => {
    // The exit event can precede trailing pipe data, including cleanup failures.
    child.once("close", (code, signal) => {
      ended = true;
      if (!stdoutRejected && (pending || decoder.end())) recordError("stdout", new Error("Incomplete packaged probe frame"));
      resolve({ code, signal, transportClean: failure === undefined, ...(childError && { error: childError.message }) });
    });
  });
  for (const source of ["stdin", "stdout", "stderr"]) child[source].on("error", (error) => recordError(source, error));
  const rejectStdout = (error) => {
    stdoutRejected = true;
    failure = error;
    recordError("stdout", error);
    child.kill();
  };
  child.stdout.on("data", (chunk) => {
    if (stdoutRejected) return;
    bytes += chunk.length;
    if (bytes > STDOUT_BYTES) { rejectStdout(new Error("Packaged probe output exceeds bound")); return; }
    pending += decoder.write(chunk);
    let at;
    while ((at = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, at);
      pending = pending.slice(at + 1);
      try {
        const frame = JSON.parse(line);
        if (!frame || typeof frame !== "object") throw new Error("Invalid observation");
        frames.push(frame);
      } catch (error) { rejectStdout(error); return; }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr = Buffer.concat([stderr, chunk]).subarray(-STDERR_BYTES);
  });
  return {
    child, frames,
    send(frame) { child.stdin.write(JSON.stringify(frame) + "\n"); },
    async waitFor(predicate, allowFailure = false) {
      const until = Date.now() + budgets.windowsAclHostStartupMs;
      while (Date.now() < until) {
        const found = pendingFrame(frames, predicate, { allowFailure, failure, ended, diagnostic: stderr.toString("utf8") });
        if (found) return found;
        await pause(Math.min(budgets.processGroupPollMs, 50));
      }
      throw new Error("Packaged observation deadline exceeded");
    },
    async finish() {
      let timer;
      try {
        return await Promise.race([closed, new Promise((_, reject) => {
          timer = setTimeout(() => { child.kill(); reject(new Error("Packaged main close deadline")); }, budgets.windowsAclHostStartupMs);
        })]);
      } finally { clearTimeout(timer); }
    },
    completionDiagnostics(exit) {
      if (exit.transportClean && exit.code === 0 && exit.signal === null) return {};
      const finalFailureFrames = frames.filter(({ event }) => event === "failure" || event === "cleanup-failure")
        .slice(-DIAGNOSTIC_COUNT).map(boundedFailureFrame);
      return { childDiagnostics: { stderr: stderr.toString("utf8"), transportErrors: [...transportErrors], finalFailureFrames } };
    },
  };
}
