import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import type * as Ffi from "koffi";
import { type DaemonSigningPolicy, verifyDaemonHost, verifyDaemonSignature } from "../../scripts/lib/daemon-signature.mjs";
import { machoImageDigest } from "../../scripts/lib/macho-image-digest.mjs";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";

const DEADLINE_MS = TOOL_TIMEOUT_POLICY.helperDaemonHandshakeMs;

function checkRunningSignature(pid: number, expected: string) {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const csops = ffi.load("/usr/lib/libSystem.B.dylib").func("int csops(int, unsigned int, void *, size_t)");
  const hash = Buffer.alloc(20);
  const CS_OPS_CDHASH = 5;
  if (csops(pid, CS_OPS_CDHASH, hash, hash.length) !== 0 || hash.toString("hex") !== expected) {
    throw new Error("Running helper signature mismatch");
  }
}

declare const __AVE_MAC_DAEMON_POLICY__: string;

function macDaemonHash(image: string, packaged: boolean) {
  const policy: DaemonSigningPolicy = packaged
    ? JSON.parse(Buffer.from(__AVE_MAC_DAEMON_POLICY__, "base64").toString()) : { profile: "development" };
  if (packaged) checkRunningSignature(process.pid, verifyDaemonHost(process.execPath, policy, DEADLINE_MS));
  return verifyDaemonSignature(image, policy, DEADLINE_MS);
}

export function holdPosixHelper(image: string, digest: string, packaged: boolean) {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "linux") throw new Error("Unsupported helper platform");
  const path = realpathSync.native(image);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const close = () => closeSync(fd);
  try {
    const original = fstatSync(fd, { bigint: true });
    if (fd <= 3 || !original.isFile() || original.size > 32 * 1024 * 1024) throw new Error("Invalid helper daemon image");
    const bytes = readFileSync(fd);
    const actual = mac ? machoImageDigest(bytes) : createHash("sha256").update(bytes).digest("hex");
    if (actual !== digest) throw new Error("Helper daemon digest mismatch");
    const hash = mac ? macDaemonHash(path, packaged) : undefined;
    const check = (pid?: number) => {
      const current = lstatSync(path, { bigint: true });
      if (current.dev !== original.dev || current.ino !== original.ino || current.ctimeNs !== original.ctimeNs ||
          current.mtimeNs !== original.mtimeNs || current.size !== original.size) throw new Error("Helper daemon image changed");
      if (hash && pid !== undefined) checkRunningSignature(pid, hash);
    };
    check();
    // On Linux exec resolves the held descriptor before close-on-exec. On macOS
    // the kernel's live code directory must match before we release the key.
    return { close, start: () => startPosixHelper(mac ? path : `/proc/self/fd/${fd}`, check) };
  } catch (error) {
    close();
    throw error;
  }
}

function startPosixHelper(path: string, check: (pid: number) => void) {
  const child = spawn(path, [String(process.pid)], {
    detached: true, env: {}, cwd: "/", stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  const closed = new Promise<number>(resolve => {
    child.once("error", () => resolve(1));
    child.once("close", code => resolve(code ?? 1));
  });
  const abort = () => { child.kill("SIGKILL"); };
  const owner = child.stdio[3];
  if (!child.pid || !owner || !("write" in owner)) {
    abort();
    throw new Error("Helper daemon launch failed");
  }
  const pid = child.pid;
  for (const stream of child.stdio) stream?.on("error", abort);
  child.stderr.resume();
  const output = child.stdout;
  return {
    pid, closed, abort,
    writeKey(key: Buffer) {
      check(pid);
      owner.write(key);
    },
    send(frame: Buffer) { child.stdin.write(frame); },
    closeOwner() { owner.end(); },
    async reply() {
      const bytes = await new Promise<Buffer>((resolve, reject) => {
        let buffer = Buffer.alloc(0);
        const finish = (error?: Error) => {
          clearTimeout(timer);
          output.off("data", read);
          output.off("close", failed);
          if (error) reject(error);
          else resolve(buffer);
        };
        const failed = () => finish(new Error("Helper daemon reply unavailable"));
        const read = (chunk: Buffer) => {
          if (buffer.length + chunk.length > 1024) return failed();
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.includes(10)) finish();
        };
        const timer = setTimeout(failed, DEADLINE_MS);
        output.once("close", failed);
        output.on("data", read);
        if (output.destroyed) failed();
      });
      check(pid);
      return bytes;
    },
  };
}
