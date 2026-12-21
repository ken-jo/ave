import { holdPosixHelper } from "./posix-helper-process.js";
import { helperRequests } from "./helper-requests.js";
import { startHelperProcess } from "./helper-process.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { encodeFrame } from "../core-protocol/framing.js";
import { lockWindowsExecutable } from "../../scripts/lib/windows-locked-executable.mjs";
import { windowsPeImageDigest } from "../../scripts/lib/windows-path-kind-image-digest.mjs";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { attachWindowsHelper } from "../shared/windows-native-host.js";

interface HelperSession {
  requests?: ReturnType<typeof helperRequests>;
  closed: Promise<number>;
  shutdown(): Promise<void>;
}

// Lifecycle receipts have fixed payloads and are compared in their entirety.
function frame(key: Buffer, id: number, payload: object, method?: string): Buffer {
  const encode = (data: object) => method === undefined
    ? encodeFrame({ jsonrpc: "2.0", id, result: data }, "core")
    : encodeFrame({ jsonrpc: "2.0", id, method, params: data }, "main");
  const auth = createHmac("sha256", key).update(encode(payload)).digest("hex");
  return Buffer.from(`${encode({ ...payload, auth })}\n`);
}

function holdWindowsHelper(image: string, digest: string, verifyLocation?: () => void) {
  let held: ReturnType<typeof lockWindowsExecutable> & { bytes: Buffer };
  try {
    held = lockWindowsExecutable(image);
  } catch (cause) {
    throw new Error("Helper daemon unavailable", { cause });
  }
  try {
    if (windowsPeImageDigest(held.bytes) !== digest) throw new Error("Helper daemon digest mismatch");
    verifyLocation?.();
    // Compare the full file ID and every component below the volume root.
    const binding = { image: held.identity(), depth: held.path.split("\\").length - 6 };
    return { close: held.close, start: () => ({ child: startHelperProcess(held.path), binding }) };
  } catch (error) {
    held.close();
    throw error;
  }
}

export async function launchHelperDaemon(
  image: string, digest: string, { verifyLocation, packaged = false }: { verifyLocation?: () => void; packaged?: boolean } = {},
): Promise<HelperSession & { pid: number }> {
  const held = process.platform === "win32" ? holdWindowsHelper(image, digest, verifyLocation) : holdPosixHelper(image, digest, packaged);
  try {
    const key = randomBytes(32);
    const transport = held.start();
    const child = "binding" in transport ? transport.child : transport;
    const { closed, abort } = child;
    const exchange = async (id: number, method: string, params: object, result: object) => {
      try {
        if (id === 1) child.writeKey(key);
        child.send(frame(key, id, params, method));
        const expected = frame(key, id, result);
        const reply = await child.reply();
        if (reply.length !== expected.length || !timingSafeEqual(expected, reply)) {
          throw new Error("Helper daemon unavailable or unauthenticated");
        }
      } catch (error) {
        abort();
        await closed;
        throw error;
      }
    };
    const protocol = { protocolVersion: 1, capabilities: {} };
    await exchange(1, "initialize", protocol, "binding" in transport ? { ...protocol, ...transport.binding } : protocol);
    const requests = "binding" in transport ? helperRequests(transport.child, key) : undefined;
    return {
      closed, pid: child.pid, requests,
      async shutdown() {
        const id = requests ? requests.seal() : 2;
        if (id === undefined) {
          await closed;
          return;
        }
        await exchange(id, "core/shutdown", {}, { receipt: { drained: true } });
        child.closeOwner();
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
      if (current.requests) attachWindowsHelper({ requests: current.requests, closed: current.closed });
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
