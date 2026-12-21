import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildBrowserCodeSandboxChild } from "../../../__tests__/support/browser-code-sandbox-bundle.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";

const { runtime } = vi.hoisted(() => ({
  runtime: {
    mainDir: "",
    projectRoot: "",
    offlineConfinement: false,
    spawns: [] as Array<{ pid: number | undefined; child: import("node:child_process").ChildProcess }>,
  },
}));

vi.mock("../../main-paths.js", async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  get mainDir() { return runtime.mainDir; },
  get projectRoot() { return runtime.projectRoot; },
}));

vi.mock("../../../permissions/os-sandbox.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../permissions/os-sandbox.js")>(),
  isOfflineHolderConfinementActive: () => runtime.offlineConfinement,
}));

vi.mock("../../managed-child-processes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../managed-child-processes.js")>();
  return {
    ...actual,
    spawnManaged: (...args: Parameters<typeof actual.spawnManaged>) => {
      const child = actual.spawnManaged(...args);
      runtime.spawns.push({ pid: child.pid, child });
      return child;
    },
  };
});

import { armsBrowserCodeStandby, BrowserCodeHostRefusalError } from "../browser-code-sandbox-process.js";
import { runBrowserCodeInChild } from "../../../__tests__/support/browser-code-runner.js";
import { __resetBrowserCodeStandbysForTest, endBrowserCodeStandbySessions, releaseBrowserCodeStandbys } from "../browser-code-standby.js";
import { getManagedChildProcessCount } from "../../managed-child-processes.js";
import { __resetMacExtensionPlanForTest, setMacHolderCapability } from "../../../permissions/sandbox-capability.js";
import { TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";

const okResult = { ok: true as const, result: { ok: true, isError: false, header: { tabId: "tab-1" }, body: "page", raw: "", hasImage: false } };

/** One run on the plain child route, with how many processes had started before it began. */
async function run(key: string | undefined, code = "const page = await browser.readText({}); return page.body;") {
  const spawnsBefore = runtime.spawns.length;
  const outcome = await runBrowserCodeInChild({
    code,
    ...(key === undefined ? {} : { standbyKey: key }),
    dispatch: async () => okResult,
  });
  return { outcome, spawnsBefore };
}

/** Waits for the session's standby (the newest spawn) to have a process. */
async function standbyStarted(count: number) {
  await until(() => runtime.spawns.length === count && runtime.spawns[count - 1]?.pid !== undefined);
  const standby = runtime.spawns[count - 1];
  if (!standby) throw new Error("no standby");
  return standby.child;
}

async function until(condition: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((done) => setTimeout(done, 20));
  }
}

const alive = (child: import("node:child_process").ChildProcess) => child.exitCode === null && child.signalCode === null;

describe.skipIf(process.platform === "win32")("browser code standby child", () => {
  let cacheDir: string;

  beforeAll(async () => {
    cacheDir = mkdtempSync(join(tmpdir(), "ave-code-standby-"));
    runtime.mainDir = join(cacheDir, "bundle");
    runtime.projectRoot = cacheDir;
    await buildBrowserCodeSandboxChild(runtime.mainDir);
  }, 60_000);

  afterEach(async () => {
    __resetBrowserCodeStandbysForTest();
    __resetMacExtensionPlanForTest();
    await until(() => getManagedChildProcessCount() === 0);
    runtime.offlineConfinement = false;
    runtime.spawns = [];
  });

  afterAll(async () => {
    await cleanupTmpDir(cacheDir);
  });

  it("starts the next run of a conversation in a child started ahead of it, and each child runs one script", async () => {
    const first = await run("session-a");
    expect(first.outcome).toMatchObject({ value: "page", confinement: "none" });
    // The first run's own child, plus the one standby it started for the conversation once its child was ready.
    const standby = await standbyStarted(2);
    const own = runtime.spawns[0];
    expect(own && alive(own.child)).toBe(false);

    const second = await run("session-a");
    expect(second.outcome).toMatchObject({ value: "page", confinement: "none" });
    // The second run launched nothing for itself: it ran in the standby, which exited after its one script like any
    // run's child, and the only new process is the next standby.
    await until(() => !alive(standby));
    await standbyStarted(3);
    await new Promise((done) => setTimeout(done, 200));
    expect(runtime.spawns).toHaveLength(3);
  });

  it("keeps a run without a conversation key on its own fresh child, with no standby", async () => {
    await run(undefined);
    await new Promise((done) => setTimeout(done, 300));
    expect(runtime.spawns).toHaveLength(1);
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("never hands one conversation's standby to another conversation", async () => {
    await run("session-a");
    const standbyA = await standbyStarted(2);
    await run("session-b");
    // session-b launched its own child (3) and its own standby (4); session-a's standby is untouched.
    await standbyStarted(4);
    expect(alive(standbyA)).toBe(true);
  });

  it("ends a conversation's standby with its session", async () => {
    await run("session-a");
    const standby = await standbyStarted(2);
    releaseBrowserCodeStandbys((key) => key === "session-b");
    await new Promise((done) => setTimeout(done, 200));
    expect(alive(standby)).toBe(true);
    releaseBrowserCodeStandbys((key) => key === "session-a");
    await until(() => !alive(standby));
    await run("session-a");
    // A fresh child for the run (3) and a new standby (4).
    await standbyStarted(4);
  });

  it("ends an idle standby after the idle bound", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    await run("session-a");
    const standby = await standbyStarted(2);
    const idle = timers.mock.calls.find(([, delay]) => delay === TOOL_TIMEOUT_POLICY.browserCodeStandbyIdleMs);
    timers.mockRestore();
    if (!idle) throw new Error("no idle timer was set for the standby");
    expect(alive(standby)).toBe(true);
    (idle[0] as () => void)();
    await until(() => !alive(standby));
    await run("session-a");
    await standbyStarted(4);
  });

  it("drops a standby that exited while idle and starts the next run on a fresh child", async () => {
    await run("session-a");
    const standby = await standbyStarted(2);
    standby.kill("SIGKILL");
    await until(() => !alive(standby));
    const next = await run("session-a");
    expect(next.outcome).toMatchObject({ value: "page" });
    await standbyStarted(4);
  });

  it("starts no standby for a session that ended while its run was starting", async () => {
    const pending = run("session-a");
    // The session ends before the run's child is ready; the run itself still finishes.
    endBrowserCodeStandbySessions((key) => key === "session-a");
    await expect(pending).resolves.toMatchObject({ outcome: { value: "page" } });
    await new Promise((done) => setTimeout(done, 300));
    expect(runtime.spawns).toHaveLength(1);
    // A later conversation with another key still gets its standby.
    await run("session-b");
    await standbyStarted(3);
  });

  it("starts no standby for a run whose caller aborted before its child was ready", async () => {
    const abort = new AbortController();
    const pending = runBrowserCodeInChild({
      code: "return 1;",
      standbyKey: "session-a",
      signal: abort.signal,
      dispatch: async () => okResult,
    });
    await until(() => runtime.spawns.length === 1);
    abort.abort();
    await expect(pending).rejects.toThrow();
    await new Promise((done) => setTimeout(done, 300));
    expect(runtime.spawns).toHaveLength(1);
  });

  it("ends a waiting standby on any sandbox status change, even when the confinement decision stays the same", async () => {
    await run("session-a");
    const standby = await standbyStarted(2);
    // Still no offline holder: the decision is unchanged, but the status event alone releases the standby.
    setMacHolderCapability({ state: "checking" });
    await until(() => !alive(standby));
    const next = await run("session-a");
    expect(next.outcome).toMatchObject({ value: "page", confinement: "none" });
    expect(next.spawnsBefore).toBe(2);
    await standbyStarted(4);
  });

  it("never runs a script in a standby started under another confinement decision", async () => {
    await run("session-a");
    const standby = await standbyStarted(2);
    // An unconfined standby must not outlive the offline holder becoming available.
    runtime.offlineConfinement = true;
    setMacHolderCapability({ state: "checking" });
    await until(() => !alive(standby));
  });

  it("re-checks the confinement decision when it hands a standby to a run", async () => {
    await run("session-a");
    const standby = await standbyStarted(2);
    // The decision changed with no status event: the standby is refused and the run decides afresh, here taking the
    // holder route, which has no proven holder in this suite and so fails clearly instead of running unconfined.
    runtime.offlineConfinement = true;
    await expect(run("session-a")).rejects.toThrow(/code sandbox unavailable/u);
    await until(() => !alive(standby));
  });

  it("keeps a host refusal fatal to its own run; the standby is a different, unused process", async () => {
    await run("session-a");
    const standby = await standbyStarted(2);
    await expect(runBrowserCodeInChild({
      code: "try { await browser.readText({}); } catch (e) { return 'caught'; } return 'continued';",
      standbyKey: "session-a",
      dispatch: async () => ({ ok: false as const, error: "denied by the user", hostRefused: true as const }),
    })).rejects.toBeInstanceOf(BrowserCodeHostRefusalError);
    // The refused run ran in the standby and was stopped there without reaching its catch block.
    await until(() => !alive(standby));
    // Its ready child armed a new standby, which never ran anything and serves the next run without a launch.
    const next = await standbyStarted(3);
    await run("session-a");
    await until(() => !alive(next));
    await standbyStarted(4);
    await new Promise((done) => setTimeout(done, 200));
    expect(runtime.spawns).toHaveLength(4);
  });

  it("starts no standby on Windows, where one held browser code holder blocks every other run", () => {
    expect(armsBrowserCodeStandby("win32")).toBe(false);
    expect(armsBrowserCodeStandby("darwin")).toBe(true);
    expect(armsBrowserCodeStandby("linux")).toBe(true);
  });
});
