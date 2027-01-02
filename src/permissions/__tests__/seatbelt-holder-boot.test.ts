// The holder boot sequence through the real chain and the real helper: the three controls, the boot sweep, the
// watcher, and the gate holder starts wait on.
import { foldersAbove } from "../closed-file-folders.js";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const lock = vi.hoisted(() => ({ held: true }));
// One case stretches the output drain, so a canary that held the holder's pipes would wait it out visibly.
const drain = vi.hoisted(() => ({ ms: undefined as number | undefined }));
vi.mock("../../shared/tool-timeout-policy.js", async (actual) => {
  const real = await actual<typeof import("../../shared/tool-timeout-policy.js")>();
  return { ...real, TOOL_TIMEOUT_POLICY: new Proxy(real.TOOL_TIMEOUT_POLICY, {
    get: (target, key, receiver) => key === "mxcMacHolderOutputDrainMs" && drain.ms !== undefined ? drain.ms : Reflect.get(target, key, receiver),
  }) };
});
vi.mock("../../shared/ave-home-configuration-access.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/ave-home-configuration-access.js")>(),
  isAveHomeConfigurationOwner: () => lock.held,
}));
// A program named here cannot be started: no pid, then "error" alone, as Node reports EMFILE, EAGAIN or ENOENT.
const unstartable = vi.hoisted(() => ({ program: undefined as string | undefined, tries: 0 }));
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, spawn: (...args: Parameters<typeof real.spawn>) => {
    if (args[0] !== unstartable.program) return real.spawn(...args);
    unstartable.tries += 1;
    const child = Object.assign(new EventEmitter(), {
      pid: undefined, exitCode: null as number | null, signalCode: null, kill: () => { throw new Error("signalled a child without a pid"); },
    });
    process.nextTick(() => { child.exitCode = -24; child.emit("error", new Error("spawn EMFILE")); child.emit("close", -24, null); });
    return child;
  } };
});
vi.mock("../os-sandbox.js", () => ({
  seatbeltHolderFloorRows: () => [],
  getDefaultSensitiveWriteDenyEntries: () => [],
  runWithSandboxWritePreflight: (_signal: unknown, run: () => unknown) => run(),
}));

import { strictHolderSweepVerified } from "../../__tests__/support/strict-holder-sweep.js";
import { __resetManagedChildProcessesForTest } from "../../main/managed-child-processes.js";
import { holderInstancePart, newHolderLabels, runHolderSweep, verifyHolderSweepHelper } from "../holder-label-sweep.js";
import {
  __resetHolderBootSweepForTest, proveSeatbeltHolderRoute, runHolderBootSweep, runSeatbeltHolderBootSequence, startHolderWatcher,
} from "../seatbelt-holder-boot.js";
import {
  __resetSeatbeltHolderBootGateForTest, composeSeatbeltHolderLaunch, measureSeatbeltHolderLaunchers, startSeatbeltHolder,
} from "../seatbelt-holder-launch.js";
import { posixPolicyLookups } from "../mxc-posix.js";

const NATIVE = process.platform === "darwin" && process.arch === "arm64";
const RESOURCES = resolve("resources");
const REAL = join(RESOURCES, "macos-holder-sweep", "arm64", "ave-holder-sweep");
let root: string;
let home: string;

function resourcesWith(body: string | { copy: string }): string {
  const dir = mkdtempSync(join(root, "res-"));
  const target = join(dir, "macos-holder-sweep", "arm64", "ave-holder-sweep");
  mkdirSync(join(dir, "macos-holder-sweep", "arm64"), { recursive: true });
  if (typeof body === "string") {
    writeFileSync(target, `#!/bin/sh\n${body}\n`);
    chmodSync(target, 0o755);
  } else {
    copyFileSync(body.copy, target);
  }
  return dir;
}


describe.runIf(NATIVE)("macOS holder boot sequence", () => {
  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "sbb-")));
    home = join(root, "home");
    mkdirSync(home);
  });
  afterEach(() => {
    __resetHolderBootSweepForTest();
    __resetSeatbeltHolderBootGateForTest();
    lock.held = true;
  });
  afterAll(() => {
    __resetManagedChildProcessesForTest();
    rmSync(root, { recursive: true, force: true });
  });

  it("passes all three controls on this machine, without waiting out the output drain", async () => {
    // Boot waits on this proof. A canary job that held the holder's pipes made each canary exit wait out the drain (4.2 s
    // in all). Stretched to 30 s here, that cause cannot hide under a loaded host's slack: the proof must not come near it.
    drain.ms = 30_000;
    try {
      const started = Date.now();
      const proof = await proveSeatbeltHolderRoute({ resourcePath: RESOURCES, home });
      expect(proof.state === "unproven" ? proof.detail : "proven").toBe("proven");
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally { drain.ms = undefined; }
  }, 45_000);

  it("is unproven when the helper never signals (C1), when it ends a non-member (C2), or when the stale identity is not refused (C3)", async () => {
    const never = resourcesWith({ copy: join(RESOURCES, "macos-holder-sweep", "arm64", "ave-holder-sweep-never-signals") });
    await expect(proveSeatbeltHolderRoute({ resourcePath: never, home })).resolves.toMatchObject({ state: "unproven", reason: "sweep-unproven", detail: expect.stringContaining("C1") });
    // Sweeps the whole instance, so the second canary goes with the first.
    const greedy = resourcesWith(`
      [ "$1" = sweep ] || exec "${REAL}" "$@"
      "${REAL}" "$@" || exit $?
      "${REAL}" sweep "$(echo "$2" | /usr/bin/sed 's/\\.b[0-9a-f]*\\.h[0-9a-f]*$/.any/')" "$3" >/dev/null
      exit 0`);
    await expect(proveSeatbeltHolderRoute({ resourcePath: greedy, home })).resolves.toMatchObject({ state: "unproven", detail: expect.stringContaining("C2") });
    const unproving = resourcesWith(`[ "$1" = prove ] && { echo "result unproven check=false signal=false member=true"; exit 5; }; exec "${REAL}" "$@"`);
    await expect(proveSeatbeltHolderRoute({ resourcePath: unproving, home })).resolves.toMatchObject({ state: "unproven", detail: expect.stringContaining("C3") });
    // No canary survives a failed check.
    expect(spawnSync("/usr/bin/pgrep", ["-f", "^/bin/sleep 59$"]).stdout.toString().trim()).toBe("");
  }, 30_000);

  it("is binary-missing without the helper and integrity with a writable one", async () => {
    await expect(proveSeatbeltHolderRoute({ resourcePath: mkdtempSync(join(root, "none-")), home })).resolves.toMatchObject({ state: "unproven", reason: "binary-missing" });
    const writable = resourcesWith("exit 0");
    chmodSync(join(writable, "macos-holder-sweep", "arm64", "ave-holder-sweep"), 0o777);
    await expect(proveSeatbeltHolderRoute({ resourcePath: writable, home })).resolves.toMatchObject({ state: "unproven", reason: "integrity" });
  });

  it("preserves a mismatched receipt as a distinct boot sweep failure", async () => {
    const helper = verifyHolderSweepHelper(resourcesWith('echo "result clean signalled=1"; exit 3'));
    await expect(runHolderBootSweep(helper, home)).resolves.toEqual({
      verified: false, reason: expect.stringContaining("last line and exit code disagree"),
    });
  });

  it("starts no watcher once the boot it belongs to has ended", async () => {
    const ended = new AbortController();
    const publish = vi.fn();
    // The boot ends while the sweep, the last step before the watcher, asks for the instance lock.
    Object.defineProperty(lock, "held", { configurable: true, get: () => { ended.abort(new Error("boot ended")); return true; } });
    try {
      await expect(runSeatbeltHolderBootSequence({ resourcePath: RESOURCES, home, publish, signal: ended.signal })).rejects.toThrow("boot ended");
    } finally {
      Object.defineProperty(lock, "held", { configurable: true, writable: true, value: true });
      __resetHolderBootSweepForTest();
      __resetSeatbeltHolderBootGateForTest();
    }
    expect(publish).not.toHaveBeenCalled();
  });

  it("runs the boot sweep once, only with the instance lock, and holds every holder start until the sequence ends", async () => {
    const helper = verifyHolderSweepHelper(RESOURCES);
    lock.held = false;
    await expect(runHolderBootSweep(helper, home)).rejects.toThrow("instance lock");
    lock.held = true;
    const order: string[] = [];
    const publish = vi.fn((readiness: { ready: boolean }) => { order.push(`published ${readiness.ready}`); });
    const sequence = runSeatbeltHolderBootSequence({ resourcePath: RESOURCES, home, publish });
    const lookups = { ...posixPolicyLookups(root, true), foldsCase: true };
    const launch = composeSeatbeltHolderLaunch({
      command: "/bin/sh", args: ["-c", "exec /bin/sleep 30"], cwd: root, env: { PATH: "/bin" }, readRoots: [], writeRoots: [root],
      network: "offline", labels: newHolderLabels(home),
    }, { fileDenies: { rules: [], own: [], locked: foldersAbove([], []) }, floors: [], allowWrite: [root], lookups });
    const started = startSeatbeltHolder(launch, {
      label: "test:gated", helper, launchers: measureSeatbeltHolderLaunchers(), admittedDigest: launch.digest, assertStillValid: () => {},
    }).then((holder) => { order.push("holder started"); return holder; });
    const result = await sequence;
    const holder = await started;
    expect(order).toEqual(["published true", "holder started"]);
    expect(result.watcher?.available()).toBe(true);
    await expect(runHolderBootSweep(helper, home)).rejects.toThrow("already ran");
    // The watcher's quit sweep ends this run's holders.
    expect(await result.watcher?.stop()).toBe(await strictHolderSweepVerified(RESOURCES, home));
    await expect(holder.process.completion).resolves.toMatchObject({ signal: "SIGKILL" });
    await expect(holder.dispose()).resolves.toBeDefined();
  }, 30_000);

  it("respawns a watcher that was killed with the same label, and gives up after three failed respawns", async () => {
    const helper = verifyHolderSweepHelper(RESOURCES);
    const watcher = startHolderWatcher(helper, { home, respawnMinMs: 200 });
    const first = watcher.pid() as number;
    process.kill(first, "SIGKILL");
    await vi.waitFor(() => {
      expect(watcher.pid()).toBeDefined();
      expect(watcher.pid()).not.toBe(first);
    }, { timeout: 2_000, interval: 25 });
    expect(() => process.kill(watcher.pid() as number, 0)).not.toThrow();
    expect(await watcher.stop()).toBe(await strictHolderSweepVerified(RESOURCES, home));
    const failing = verifyHolderSweepHelper(resourcesWith("exit 0"));
    const onUnavailable = vi.fn();
    const broken = startHolderWatcher(failing, { home, respawnMinMs: 50, onUnavailable });
    await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledOnce(), { timeout: 2_000, interval: 25 });
    expect(broken.available()).toBe(false);
    await broken.stop();
  }, 15_000);

  it("retries a watcher the system cannot start, and gives up after three tries", async () => {
    const helper = verifyHolderSweepHelper(RESOURCES);
    Object.assign(unstartable, { program: helper.path, tries: 0 });
    try {
      const onUnavailable = vi.fn();
      const watcher = startHolderWatcher(helper, { home, respawnMinMs: 20, onUnavailable });
      await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledOnce(), { timeout: 2_000, interval: 5 });
      expect(unstartable.tries).toBe(3);
      expect(watcher.available()).toBe(false);
      expect(watcher.pid()).toBeUndefined();
      // Stopped before the failure is reported, it neither waits for an exit nor tries again.
      const stopped = startHolderWatcher(helper, { home, respawnMinMs: 20, onUnavailable });
      await expect(stopped.stop()).resolves.toBe(false);
      await new Promise((done) => setTimeout(done, 60));
      expect(unstartable.tries).toBe(4);
      expect(onUnavailable).toHaveBeenCalledOnce();
    } finally { unstartable.program = undefined; }
  });

  it("gives up on a watcher whose helper changed", async () => {
    const resources = resourcesWith("exit 0");
    const helper = verifyHolderSweepHelper(resources);
    writeFileSync(helper.path, "#!/bin/sh\nexit 1\n");
    const onUnavailable = vi.fn();
    const watcher = startHolderWatcher(helper, { home, respawnMinMs: 20, onUnavailable });
    await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledOnce(), { timeout: 2_000, interval: 5 });
    expect(watcher.available()).toBe(false);
  });

  it("is unproven when the unrelated process of C2 cannot be started", async () => {
    unstartable.program = "/bin/sleep";
    try {
      await expect(proveSeatbeltHolderRoute({ resourcePath: RESOURCES, home })).resolves.toMatchObject({ state: "unproven", detail: expect.stringContaining("C2") });
    } finally { unstartable.program = undefined; }
  }, 30_000);

  it("derives the instance from the canonical Ave home", () => {
    const other = join(root, "other-home");
    const link = join(root, "link-home");
    mkdirSync(other);
    symlinkSync(home, link);
    expect(holderInstancePart(link)).toBe(holderInstancePart(home));
    expect(holderInstancePart(other)).not.toBe(holderInstancePart(home));
    expect(newHolderLabels(home).instance).toMatch(/^dev\.ave\.holder\.i[0-9a-f]{16}\.any$/u);
    void runHolderSweep;
  });
});
