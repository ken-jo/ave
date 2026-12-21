import { spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { encodeFrame } from "../core-protocol/framing.js";
import { lockWindowsExecutable } from "../../scripts/lib/windows-locked-executable.mjs";
import { windowsPeImageDigest } from "../../scripts/lib/windows-path-kind-image-digest.mjs";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";

interface HelperSession {
  closed: Promise<number>;
  shutdown(): Promise<void>;
}

// This private sidecar speaks only the two lifecycle methods. The tag belongs inside the payload.
function frame(key: Buffer, id: number, payload: object, method?: string): Buffer {
  const encode = (data: object) => method === undefined
    ? encodeFrame({ jsonrpc: "2.0", id, result: data }, "core")
    : encodeFrame({ jsonrpc: "2.0", id, method, params: data }, "main");
  const auth = createHmac("sha256", key).update(encode(payload)).digest("hex");
  return Buffer.from(`${encode({ ...payload, auth })}\n`);
}

async function* replies(stream: Readable) {
  let pending = Buffer.alloc(0);
  for await (const bytes of stream) {
    pending = Buffer.concat([pending, bytes]);
    if (pending.length > 1024) throw new Error("Oversized helper daemon reply");
    if (pending.includes(10)) {
      yield pending;
      pending = Buffer.alloc(0);
    }
  }
}

export async function launchHelperDaemon(image: string, digest: string, verifyLocation?: () => void): Promise<HelperSession> {
  let held: ReturnType<typeof lockWindowsExecutable>;
  try {
    held = lockWindowsExecutable(image);
  } catch (cause) {
    throw new Error("Helper daemon unavailable", { cause });
  }
  try {
    if (windowsPeImageDigest(held.bytes) !== digest) throw new Error("Helper daemon digest mismatch");
    verifyLocation?.();
    const key = randomBytes(32);
    const child = spawn(held.path, [], {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe", "pipe"], env: { SystemRoot: process.env.SystemRoot },
    });
    const owner = child.stdio[3] as Writable;
    const closed = new Promise<number>(resolve => {
      child.once("close", code => resolve(code ?? 1));
    });
    const abort = () => {
      owner.destroy();
      child.kill();
    };
    child.on("error", abort);
    for (const pipe of [child.stdin, child.stdout, child.stderr, owner]) pipe.on("error", abort);
    child.stderr.resume();
    const responses = replies(child.stdout);
    const exchange = async (id: number, method: string, params: object, result: object) => {
      const timer = setTimeout(abort, TOOL_TIMEOUT_POLICY.helperDaemonHandshakeMs);
      try {
        child.stdin.write(frame(key, id, params, method));
        const expected = frame(key, id, result);
        const reply = await responses.next();
        if (reply.done || reply.value.length !== expected.length || !timingSafeEqual(expected, reply.value)) {
          throw new Error("Helper daemon unavailable or unauthenticated");
        }
      } catch (error) {
        abort();
        await closed;
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    const protocol = { protocolVersion: 1, capabilities: {} };
    owner.write(key);
    await exchange(1, "initialize", protocol, protocol);
    return {
      closed,
      async shutdown() {
        await exchange(2, "core/shutdown", {}, { receipt: { drained: true } });
        owner.end();
        const timer = setTimeout(abort, TOOL_TIMEOUT_POLICY.helperDaemonHandshakeMs);
        try {
          if (await closed !== 0) throw new Error("Helper daemon shutdown failed");
        } finally {
          clearTimeout(timer);
        }
      },
    };
  } finally {
    held.close();
  }
}

export async function superviseHelperDaemon(launch: () => Promise<HelperSession>, onFailure: (error: Error) => void) {
  let stopping = false;
  let current: HelperSession | undefined = await launch();
  let restarts: number[] = [];
  const monitor = async () => {
    while (current && !stopping) {
      await current.closed;
      current = undefined;
      if (stopping) return;
      const now = performance.now();
      restarts = restarts.filter(time => now - time < 5 * 60_000);
      if (restarts.length >= 3) throw new Error("Helper daemon restart limit reached");
      restarts.push(now);
      current = await launch();
      if (stopping) await current.shutdown();
    }
  };
  const done = monitor().catch(onFailure);
  let shutdown: Promise<void> | undefined;
  const stop = async () => {
    stopping = true;
    await current?.shutdown();
    await done;
  };
  return () => shutdown ??= stop();
}
