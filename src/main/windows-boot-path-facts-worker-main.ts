import "./bare-program-lookup.js";
import { spawn } from "node:child_process";
import { workerData } from "node:worker_threads";
import type {
  WindowsBootPathFactsReply, WindowsBootPathFactsRequest, WindowsBootPathFactsWorkerData,
} from "../shared/windows-boot-path-facts.js";
import { withWindowsPathKindHelper } from "./windows-path-kind-launcher.js";

const { port, resourcePath } = workerData as WindowsBootPathFactsWorkerData;
let child: ReturnType<typeof start> | undefined;
let pending: WindowsBootPathFactsRequest | undefined;
let chunks: Buffer[] = [];
let size = 0;

function finish(reply: WindowsBootPathFactsReply): void {
  const request = pending;
  pending = undefined;
  chunks = [];
  size = 0;
  if (!request) return;
  port.postMessage(reply);
  Atomics.store(request.ready, 0, 1);
  Atomics.notify(request.ready, 0);
}

function stop(code: "EPIPE" | "ENOBUFS"): void {
  const running = child;
  child = undefined;
  running?.stdin?.destroy();
  running?.kill();
  finish({ code });
  port.close();
}

function start() {
  // Verify again here so a delayed start still happens under the executable lock.
  const running = withWindowsPathKindHelper(helper => spawn(helper, ["--boot-path-facts"], {
    windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  }), resourcePath);
  running.on("error", () => stop("EPIPE"));
  running.on("exit", () => stop("EPIPE"));
  running.stdin.on("error", () => stop("EPIPE"));
  running.stdout.on("error", () => stop("EPIPE"));
  running.stdout.on("data", (chunk: Buffer) => {
    if (!pending) return stop("EPIPE");
    size += chunk.length;
    if (size > pending.maxBytes + 1) return stop("ENOBUFS");
    chunks.push(chunk);
    const newline = chunk.indexOf(0x0a);
    if (newline < 0) return;
    if (newline !== chunk.length - 1) return stop("EPIPE");
    const bytes = Buffer.concat(chunks, size);
    const status = bytes.at(0) ?? 0;
    if (status < 0x30 || status > 0x35 || (status !== 0x30 && size !== 3) || bytes[size - 2] !== 0x0d) return stop("EPIPE");
    finish({ bytes });
  });
  return running;
}

port.on("close", () => stop("EPIPE"));
port.on("message", (request: WindowsBootPathFactsRequest) => {
  if (pending) return stop("EPIPE");
  pending = request;
  try {
    child ??= start();
    child.stdin.write(request.frame);
  } catch {
    stop("EPIPE");
  }
});
