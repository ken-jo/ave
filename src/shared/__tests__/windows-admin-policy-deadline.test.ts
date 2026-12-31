import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";
import { configureHostResources } from "../../main/host-resources.js";
import { windowsPathKindHelperIn } from "../../main/windows-paths/path-kind-launcher.js";
import { TOOL_TIMEOUT_POLICY } from "../tool-timeout-policy.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();

// A helper call that never returns, as on the #1075 host: the synchronous spawn blocks the thread far past its own bound.
const SYNC_HANG_MS = 60_000;
type FakeChild = EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> };
type HeldLock = { path: string; bytes: Buffer; close: () => void; identity: () => string };
const native = vi.hoisted(() => ({
  children: [] as FakeChild[],
  spawned: [] as string[],
  syncCalls: 0,
  lock: undefined as undefined | ((executable: string) => Promise<HeldLock>),
}));

vi.mock("../sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: () => {
    native.syncCalls++;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SYNC_HANG_MS);
    throw Object.assign(new Error("simulated helper never returned"), { code: "ETIMEDOUT" });
  },
  spawn: (executable: string) => {
    native.spawned.push(executable);
    const child = Object.assign(new EventEmitter(), { pid: MADE_UP_PID, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) });
    native.children.push(child);
    return child;
  },
}));
vi.mock("../../../scripts/lib/windows-locked-executable.mjs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../scripts/lib/windows-locked-executable.mjs")>();
  return { ...actual, lockWindowsExecutableAsync: (executable: string, checkDeadline: () => void) =>
    native.lock ? native.lock(executable) : actual.lockWindowsExecutableAsync(executable, checkDeadline) };
});
vi.mock("../../lib/permission-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/permission-log.js")>()),
  logPermissionEvent: vi.fn(),
}));

const { readAdminPolicyFile } = await import("../../lib/admin-policy-file.js");
const { logPermissionEvent } = await import("../../lib/permission-log.js");

const RESOURCES = resolve("resources");
let directory: string;
const policyRead = () => readAdminPolicyFile(join(directory, "Ave", "policy.json")).then(() => "read", (error: unknown) => error);
const refused = { name: "WindowsPolicyReadError", code: "untrusted-policy" };

beforeAll(() => configureHostResources({ resourcePath: RESOURCES, isPackaged: false }));
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "admin-policy-deadline-"));
  native.children.length = 0;
  native.spawned.length = 0;
  native.syncCalls = 0;
  native.lock = undefined;
  vi.mocked(logPermissionEvent).mockClear();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "win32")("Windows admin policy snapshot deadline", () => {
  it("fails closed with an audit when the helper never answers, without blocking the thread", async () => {
    const read = policyRead();
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    const outcome = await Promise.race([read, Promise.resolve("pending")]);
    expect(outcome).toMatchObject({ ...refused, cause: { code: "ETIMEDOUT" } });
    expect(native.syncCalls).toBe(0);
    expect(native.children).toHaveLength(1);
    expect(native.children[0]?.kill).toHaveBeenCalledOnce();
    expect(logPermissionEvent).toHaveBeenCalledWith("admin_policy_refused", expect.anything(), "warn");
  });

  it("reads the snapshot from the resolved helper itself, with no unverified launcher in between", async () => {
    const read = policyRead();
    expect(native.spawned).toEqual([windowsPathKindHelperIn(RESOURCES)]);
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    await read;
  });

  it("ignores a reply that arrives after the deadline", async () => {
    const read = policyRead();
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    const [child] = native.children;
    child?.stdout.emit("data", Buffer.from("[]\n"));
    child?.emit("close", 0);
    expect(child).toBeDefined();
    expect(await read).toMatchObject({ ...refused, cause: { code: "ETIMEDOUT" } });
  });

  it("fails closed, never as not found, when the pinned helper image does not match", async () => {
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", "0".repeat(64));
    vi.useRealTimers();
    expect(await policyRead()).toMatchObject(refused);
    expect(native.children).toHaveLength(0);
    expect(logPermissionEvent).toHaveBeenCalledWith("admin_policy_refused", expect.anything(), "warn");
  });

  it("abandons a pinned helper lock that never returns and closes it when it lands", async () => {
    const helper = windowsPathKindHelperIn(RESOURCES);
    const bytes = readFileSync(helper);
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(bytes));
    let land: (lock: HeldLock) => void = () => {};
    native.lock = () => new Promise(resolve => { land = resolve; });
    const read = policyRead();
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    expect(await Promise.race([read, Promise.resolve("pending")])).toMatchObject({ ...refused, cause: { code: "ETIMEDOUT" } });
    const close = vi.fn();
    land({ path: helper, bytes, close, identity: () => "late" });
    await vi.advanceTimersByTimeAsync(0);
    expect(close).toHaveBeenCalledOnce();
    expect(native.children).toHaveLength(0);
  });
});
