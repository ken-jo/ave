import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { lockWindowsExecutable } from "../../../scripts/lib/windows-locked-executable.mjs";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";
import { launchHelperDaemon, superviseHelperDaemon } from "../helper-daemon.js";

const image = resolve("resources/ave-core", process.arch, "ave-core.exe");
const initialize = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"capabilities":{}}}';
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
});

function connect() {
  const locked = lockWindowsExecutable(image);
  cleanup.push(locked.close);
  const child = spawn(locked.path, [], { windowsHide: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
  cleanup.push(() => child.kill());
  const owner = child.stdio[3] as Writable;
  if (!child.stdout || !child.stdin) throw new Error("Missing helper stdio");
  const lines = createInterface({ input: child.stdout });
  const input = child.stdin;
  const send = (key: Buffer) => {
    const auth = createHmac("sha256", key).update(initialize).digest("hex");
    input.write(`${initialize.slice(0, -2)},"auth":"${auth}"}}\n`);
  };
  return { send, owner, lines, closed: once(child, "close") };
}

describe.runIf(process.platform === "win32")("private helper transport", () => {
  beforeAll(() => {
    execFileSync(process.execPath, ["scripts/build-helper-daemon.mjs"], { windowsHide: true });
  }, 60_000);

  it("refuses a different launch key", async () => {
    const { send, owner, closed } = connect();
    owner.write(randomBytes(32));
    send(randomBytes(32));
    expect((await closed)[0]).toBe(1);
  });

  it("refuses a missing launch key", async () => {
    const { owner, closed } = connect();
    owner.end();
    expect((await closed)[0]).toBe(1);
  });

  it("exits on owner EOF even while the request pipe remains open", async () => {
    const { send, owner, lines, closed } = connect();
    const key = randomBytes(32);
    owner.write(key);
    send(key);
    expect(JSON.parse((await once(lines, "line"))[0]).result).toMatchObject({ protocolVersion: 1, capabilities: {} });
    owner.end();
    expect((await closed)[0]).toBe(0);
  });

  it("authenticates both receipts and waits for exit on shutdown", async () => {
    const session = await launchHelperDaemon(image, windowsPeImageDigest(readFileSync(image)));
    await session.shutdown();
    expect(await session.closed).toBe(0);
  });

  it("retains the image directory after main releases its startup lock", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "daemon-image-"));
    const directory = resolve(root, "runtime");
    const moved = resolve(root, "moved");
    const staged = resolve(directory, "ave-core.exe");
    try {
      mkdirSync(directory);
      copyFileSync(image, staged);
      const session = await launchHelperDaemon(staged, windowsPeImageDigest(readFileSync(image)));
      try {
        expect(() => renameSync(directory, moved)).toThrow();
      } finally {
        await session.shutdown();
      }
      renameSync(directory, moved);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an unavailable or mismatched image", async () => {
    await expect(launchHelperDaemon(`${image}.missing`, "0".repeat(64))).rejects.toThrow("unavailable");
    await expect(launchHelperDaemon(image, "0".repeat(64))).rejects.toThrow("digest");
  });
});

it("waits for a pending replacement to close during shutdown", async () => {
  const restarting = deferred<void>();
  const ready = deferred<void>();
  let launches = 0;
  let stopped = 0;
  const stop = await superviseHelperDaemon(async () => {
    if (++launches === 1) return { closed: Promise.resolve(1), shutdown: async () => {} };
    restarting.resolve();
    await ready.promise;
    return { closed: Promise.resolve(0), shutdown: async () => { stopped++; } };
  }, error => { throw error; });
  await restarting.promise;
  const stopping = stop();
  ready.resolve();
  await stopping;
  await stop();
  expect(stopped).toBe(1);
  expect(launches).toBe(2);
});

it("limits crash restarts and reports exhaustion", async () => {
  let starts = 0;
  const failure = deferred<Error>();
  const stop = await superviseHelperDaemon(async () => {
    starts++;
    return { closed: Promise.resolve(1), shutdown: async () => {} };
  }, failure.resolve);
  expect((await failure.promise).message).toContain("restart");
  await stop();
  expect(starts).toBe(4);
});
