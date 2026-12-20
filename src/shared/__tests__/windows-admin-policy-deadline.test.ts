import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { TOOL_TIMEOUT_POLICY } from "../tool-timeout-policy.js";

// A helper call that never returns, as on the #1075 host: the synchronous spawn blocks the thread far past its own bound.
const SYNC_HANG_MS = 60_000;
const native = vi.hoisted(() => ({ children: [] as FakeJobChild[], syncCalls: 0 }));
type FakeJobChild = EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> };

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: () => {
    native.syncCalls++;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SYNC_HANG_MS);
    throw Object.assign(new Error("simulated helper never returned"), { code: "ETIMEDOUT" });
  },
}));
vi.mock("../../main/windows-job-launcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../main/windows-job-launcher.js")>()),
  spawnWindowsJobProcess: () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true),
    });
    native.children.push(child);
    return child;
  },
}));
vi.mock("../../lib/permission-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/permission-log.js")>()),
  logPermissionEvent: vi.fn(),
}));

const { readAdminPolicyFile } = await import("../../lib/admin-policy-file.js");
const { logPermissionEvent } = await import("../../lib/permission-log.js");

let directory: string;
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "admin-policy-deadline-"));
  native.children.length = 0;
  native.syncCalls = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "win32")("Windows admin policy snapshot deadline", () => {
  it("fails closed with an audit when the helper never answers, without blocking the thread", async () => {
    const read = readAdminPolicyFile(join(directory, "Ave", "policy.json")).then(() => "read", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    const outcome = await Promise.race([read, Promise.resolve("pending")]);
    expect(outcome).toMatchObject({ name: "WindowsPolicyReadError", code: "untrusted-policy", cause: { code: "ETIMEDOUT" } });
    expect(native.syncCalls).toBe(0);
    expect(native.children).toHaveLength(1);
    expect(native.children[0]?.kill).toHaveBeenCalledOnce();
    expect(logPermissionEvent).toHaveBeenCalledWith("admin_policy_refused", expect.anything(), "warn");
  });

  it("ignores a reply that arrives after the deadline", async () => {
    const read = readAdminPolicyFile(join(directory, "Ave", "policy.json")).then(() => "read", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    const [child] = native.children;
    child?.stdout.emit("data", Buffer.from("[]\n"));
    child?.emit("close", 0);
    expect(child).toBeDefined();
    expect(await read).toMatchObject({ code: "untrusted-policy", cause: { code: "ETIMEDOUT" } });
  });
});
