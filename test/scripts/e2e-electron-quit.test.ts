import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { EventEmitter, once } from "node:events";
import type { ElectronApplication } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_EXITING } from "../e2e/ui/live-locator.js";
import { electronCloseReceipt, launchElectron, launchSeededElectron, quitElectron, type SeededLaunchOwner, teardownSeededElectron } from "../e2e/ui/seeded-electron.js";
const launcher = vi.hoisted(() => vi.fn());
const terminateTree = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: terminateTree }));
vi.mock("playwright", () => ({ _electron: { launch: launcher } }));
vi.mock("../e2e/ui/background-electron.js", () => ({ resolveE2eExecutable: () => undefined }));
// execFile here is the tree-kill double; the seeded home owner hand-off has its own suite.
vi.mock("../e2e/ui/seeded-home-owner.js", () => ({ ownSeededWindowsHome: async () => {} }));

/**
 * A stand-in for a Playwright page: its frame, locator and frame-locator kinds are classes of their own, so a test can see
 * whether the launcher's locator hygiene patched them (`excludeExitingTestIds` patches the classes, not the instances).
 */
function fakeWindow() {
  class Kind {
    getByTestId(testId: string | RegExp): string { return `playwright:${String(testId)}`; }
    locator(selector: string): string { return selector; }
  }
  class Frame extends Kind {}
  class Locator extends Kind {}
  class FrameLocator extends Kind {}
  const page = { mainFrame: () => new Frame(), locator: () => new Locator(), frameLocator: () => new FrameLocator() };
  return { page: page as unknown as Page, kinds: [Frame, Locator, FrameLocator] };
}

async function application(exitCode: number | null = null, closed = exitCode !== null, windows: Page[] = []) {
  const child = Object.assign(new EventEmitter(), { exitCode, signalCode: null as string | null, kill: vi.fn() });
  const nativeApp = Object.assign(new EventEmitter(), { quit: vi.fn() });
  const quit = nativeApp.quit;
  const evaluate = vi.fn(async (operation: (module: { app: typeof nativeApp }) => void) => operation({ app: nativeApp }));
  const close = vi.fn(async () => { nativeApp.quit(); });
  const process = vi.fn(() => child);
  // The launcher's contract: the application lists its windows and reports each new one with the `window` event.
  const app = Object.assign(new EventEmitter(), { process, evaluate, close, windows: vi.fn(() => windows) }) as unknown as ElectronApplication;
  launcher.mockResolvedValueOnce(app);
  await launchElectron({ env: { HOME: tmpdir(), AVE_HOME_ISOLATION_GUARD_ACTIVE: "0" } });
  if (closed) child.emit("close", exitCode, null);
  return { app, child, nativeApp, quit, evaluate, close, process };
}

describe("native test application launch", () => {
  it("installs locator hygiene on the windows it starts with and on every window opened later", async () => {
    const existing = fakeWindow();
    const later = fakeWindow();
    const { app } = await application(null, false, [existing.page]);
    const live = (testId: string) => `[data-testid=${JSON.stringify(testId)}]${NOT_EXITING}`;
    for (const Kind of existing.kinds) expect(new Kind().getByTestId("row")).toBe(live("row"));
    for (const Kind of later.kinds) expect(new Kind().getByTestId("row")).toBe("playwright:row");
    (app as unknown as EventEmitter).emit("window", later.page);
    for (const Kind of later.kinds) expect(new Kind().getByTestId("row")).toBe(live("row"));
    // A RegExp id keeps Playwright's own matcher.
    const [ExistingFrame] = existing.kinds;
    expect(new ExistingFrame().getByTestId(/row/)).toBe("playwright:/row/");
  });

  it("stamps the explicit isolation marker over the supplied environment", async () => {
    await application(0);
    expect(launcher).toHaveBeenLastCalledWith(expect.objectContaining({
      env: expect.objectContaining({ HOME: tmpdir(), AVE_HOME_ISOLATION_GUARD_ACTIVE: "1" }),
    }));
  });

  it.runIf(process.platform === "darwin")("refuses a HOME whose cache resolves into the account cache", async () => {
    const home = mkdtempSync(join(tmpdir(), "linked-test-home-"));
    try {
      mkdirSync(join(home, "Library"));
      symlinkSync(join(userInfo().homedir, "Library", "Caches"), join(home, "Library", "Caches"));
      await expect(launchElectron({ env: { HOME: home } })).rejects.toThrow(/real account home or cache/u);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("native test application quit", () => {
  afterEach(() => vi.restoreAllMocks());
  it("requests graceful close once and waits for native cleanup and process closure", async () => {
    const runtime = await application();
    let settled = false;
    const quitting = quitElectron(runtime.app).then(() => { settled = true; });
    await Promise.resolve();
    expect(runtime.quit).toHaveBeenCalledOnce();
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(runtime.evaluate).not.toHaveBeenCalled();
    expect(runtime.child.kill).not.toHaveBeenCalled();
    runtime.nativeApp.emit("will-quit");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    runtime.child.exitCode = 0;
    runtime.child.emit("exit", 0, null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    runtime.child.emit("close", 0, null);
    await quitting;
    expect(runtime.close).toHaveBeenCalledOnce();
  });

  it("starts close before will-quit so its quit request can still receive a response", async () => {
    const runtime = await application();
    let quittingStarted = false;
    let closeAfterWillQuit: boolean | undefined;
    runtime.nativeApp.once("will-quit", () => { quittingStarted = true; });
    runtime.quit.mockImplementation(() => runtime.nativeApp.emit("will-quit"));
    runtime.close.mockImplementation(async () => {
      closeAfterWillQuit = quittingStarted;
      runtime.quit();
      runtime.child.exitCode = 0;
      runtime.child.emit("exit", 0, null);
      runtime.child.emit("close", 0, null);
    });
    await quitElectron(runtime.app);
    expect(closeAfterWillQuit).toBe(false);
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(runtime.quit).toHaveBeenCalledOnce();
    expect(runtime.evaluate).not.toHaveBeenCalled();
    expect(runtime.child.kill).not.toHaveBeenCalled();
  });

  it("does not miss an exit emitted during the quit request", async () => {
    const runtime = await application();
    runtime.quit.mockImplementation(() => {
      runtime.child.exitCode = 0;
      runtime.child.emit("exit", 0, null);
      runtime.child.emit("close", 0, null);
    });
    await quitElectron(runtime.app);
    expect(runtime.close).toHaveBeenCalledOnce();
  });

  it("still requires native exit when the quit response transport closes", async () => {
    const runtime = await application();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    runtime.close.mockRejectedValueOnce(new Error("Connection closed"));
    const quitting = quitElectron(runtime.app);
    await Promise.resolve();
    expect(runtime.close).toHaveBeenCalledOnce();
    runtime.child.exitCode = 0;
    runtime.child.emit("exit", 0, null);
    runtime.child.emit("close", 0, null);
    await quitting;
    expect(runtime.close).toHaveBeenCalledOnce();
  });

  it("does not hold native exit behind a pending quit response", async () => {
    const runtime = await application();
    runtime.close.mockImplementationOnce(() => new Promise<void>(() => {}));
    const quitting = quitElectron(runtime.app);
    runtime.child.exitCode = 0;
    runtime.child.emit("exit", 0, null);
    runtime.child.emit("close", 0, null);
    await quitting;
    expect(runtime.close).toHaveBeenCalledOnce();
  });

  it("reports a child-process error without waiting for the quit response", async () => {
    const runtime = await application();
    runtime.close.mockImplementationOnce(() => new Promise<void>(() => {}));
    const quitting = quitElectron(runtime.app);
    const failure = new Error("Process wait failed");
    const rejected = expect(quitting).rejects.toThrow(failure.message);
    runtime.child.emit("error", failure);
    await rejected;
    expect(runtime.close).toHaveBeenCalledOnce();
  });

  it("does not reopen automation teardown after the native process has exited", async () => {
    const runtime = await application(0);
    await quitElectron(runtime.app);
    expect(runtime.evaluate).not.toHaveBeenCalled();
    expect(runtime.close).not.toHaveBeenCalled();
  });
  it("does not close automation for a process terminated by signal", async () => {
    const runtime = await application();
    runtime.child.signalCode = "SIGKILL";
    runtime.child.emit("exit", null, "SIGKILL");
    runtime.child.emit("close", null, "SIGKILL");
    await quitElectron(runtime.app);
    expect(runtime.evaluate).not.toHaveBeenCalled();
    expect(runtime.close).not.toHaveBeenCalled();
    expect(runtime.child.kill).not.toHaveBeenCalled();
  });

  it("accepts a process already closed by a spec after its automation implementation is disposed", async () => {
    const runtime = await application(0);
    runtime.process.mockImplementation(() => { throw new TypeError("Native implementation was disposed"); });
    await expect(quitElectron(runtime.app)).resolves.toBeUndefined();
    expect(runtime.process).toHaveBeenCalledOnce();
    expect(runtime.evaluate).not.toHaveBeenCalled();
    expect(runtime.close).not.toHaveBeenCalled();
    expect(runtime.child.kill).not.toHaveBeenCalled();
  });

  it("completes from native closure when an in-flight context request cannot answer", async () => {
    const runtime = await application();
    runtime.close.mockImplementation(() => {
      runtime.quit();
      return new Promise<void>(() => {});
    });
    let settled = false;
    const quitting = quitElectron(runtime.app).then(() => { settled = true; });
    runtime.nativeApp.emit("will-quit");
    await new Promise<void>((resolve) => setImmediate(resolve));
    runtime.child.exitCode = 0;
    runtime.child.emit("exit", 0, null);
    runtime.child.emit("close", 0, null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(true);
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(runtime.quit).toHaveBeenCalledOnce();
    await quitting;
  });

  it("still waits for inherited pipes when the root has already exited", async () => {
    const runtime = await application(0, false);
    let settled = false;
    const quitting = quitElectron(runtime.app).then(() => { settled = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(runtime.evaluate).not.toHaveBeenCalled();
    expect(runtime.close).not.toHaveBeenCalled();
    runtime.child.emit("close", 0, null);
    await quitting;
  });

  it("does not acknowledge a prevented quit or add another quit request", async () => {
    const runtime = await application();
    let settled = false;
    const quitting = quitElectron(runtime.app);
    void quitting.then(() => { settled = true; }, () => { settled = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(runtime.quit).toHaveBeenCalledOnce();
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(runtime.child.kill).not.toHaveBeenCalled();
    const failure = new Error("Native quit remains blocked");
    const rejected = expect(quitting).rejects.toThrow(failure.message);
    runtime.child.emit("error", failure);
    await rejected;
  });

  it("reports an abnormal native exit instead of acknowledging clean shutdown", async () => {
    const runtime = await application();
    runtime.quit.mockImplementation(() => {
      runtime.nativeApp.emit("will-quit");
      runtime.child.exitCode = 2;
      runtime.child.emit("exit", 2, null);
      runtime.child.emit("close", 2, null);
    });
    await expect(quitElectron(runtime.app)).rejects.toThrow("Native application quit failed: exit=2, signal=null");
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(runtime.child.kill).not.toHaveBeenCalled();
  });
});

describe("native fixture startup ownership", () => {
  afterEach(() => vi.restoreAllMocks());
  it("exposes a child-close receipt before startup readiness can fail", async () => {
    const runtime = await application();
    Object.assign(runtime.app, { firstWindow: vi.fn().mockRejectedValue(new Error("Window startup failed")) });
    launcher.mockResolvedValueOnce(runtime.app);
    let closed = false;
    let receipt: Promise<void> | undefined;
    const onLaunched = vi.fn((app: ElectronApplication) => {
      receipt = once(app.process(), "close").then(() => { closed = true; });
    });
    const starting = launchSeededElectron({ historyRows: [], onLaunched });
    let startupSettled = false;
    void starting.then(() => { startupSettled = true; }, () => { startupSettled = true; });
    const rejected = expect(starting).rejects.toThrow("Window startup failed");
    await vi.waitFor(() => expect(runtime.quit).toHaveBeenCalledOnce());
    expect(onLaunched).toHaveBeenCalledWith(runtime.app);
    runtime.nativeApp.emit("will-quit");
    runtime.child.exitCode = 0;
    runtime.child.emit("exit", 0, null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(startupSettled).toBe(false);
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(closed).toBe(false);
    runtime.child.emit("close", 0, null);
    await rejected;
    await receipt;
    expect(closed).toBe(true);
  });
});

describe("forced native fixture teardown", () => {
  afterEach(() => vi.restoreAllMocks());
  it("ends the owned tree rather than leaving pipe-holding descendants alive", async () => {
    const runtime = await application();
    const pid = 424242;
    Object.assign(runtime.child, { pid });
    const exited = (): true => {
      runtime.child.signalCode = "SIGKILL";
      runtime.child.emit("exit", null, "SIGKILL");
      runtime.child.emit("close", null, "SIGKILL");
      return true;
    };
    const kill = vi.spyOn(process, "kill").mockImplementation(exited);
    terminateTree.mockImplementationOnce((_command, _args, _options, callback) => { exited(); callback(null); });
    const userDataDir = mkdtempSync(join(tmpdir(), "owned-runtime-profile-"));
    const tempHome = mkdtempSync(join(tmpdir(), "owned-runtime-home-"));
    await teardownSeededElectron({ app: runtime.app, page: {} as Page, userDataDir, tempHome, aveHome: join(tempHome, ".ave") }, { terminate: true });
    if (process.platform === "win32") {
      expect(terminateTree).toHaveBeenCalledWith("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, expect.any(Function));
      expect(kill).not.toHaveBeenCalled();
    } else {
      expect(kill).toHaveBeenCalledWith(-pid, "SIGKILL");
    }
    expect(runtime.child.kill).not.toHaveBeenCalled();
    expect(runtime.close).not.toHaveBeenCalled();
  });
  it("cleans a POSIX group whose root exited before its inherited pipes closed", async () => {
    const runtime = await application(0, false);
    const pid = 424243;
    Object.assign(runtime.child, { pid });
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      runtime.child.emit("close", 0, null);
      return true;
    });
    if (process.platform === "win32") runtime.child.emit("close", 0, null);
    const userDataDir = mkdtempSync(join(tmpdir(), "exited-runtime-profile-"));
    const tempHome = mkdtempSync(join(tmpdir(), "exited-runtime-home-"));
    await teardownSeededElectron({ app: runtime.app, page: {} as Page, userDataDir, tempHome, aveHome: join(tempHome, ".ave") }, { terminate: true });
    if (process.platform !== "win32") expect(kill).toHaveBeenCalledWith(-pid, "SIGKILL");
    expect(runtime.close).not.toHaveBeenCalled();
  });

});

describe("seeded launch with a cleanup owner", () => {
  beforeEach(() => { terminateTree.mockReset(); });
  function recordingOwner() {
    const steps: string[] = [];
    const paths: string[] = [];
    const removers: Array<() => Promise<void>> = [];
    const owned: Array<{ app: ElectronApplication; receipt: { closed: Promise<void>; isClosed(): boolean } }> = [];
    const owner: SeededLaunchOwner = {
      seeded: (path, remove) => { steps.push("seeded"); paths.push(path); removers.push(remove); },
      starting: () => { steps.push("starting"); },
      own: (app, receipt) => { steps.push("own"); owned.push({ app, receipt }); },
    };
    const removeAll = async () => { for (const remove of removers) await remove(); };
    return { owner, steps, paths, owned, removeAll };
  }

  it("leaves the profile and home to the owner when the handshake rejects without a close receipt", async () => {
    const { owner, steps, paths, owned, removeAll } = recordingOwner();
    launcher.mockRejectedValueOnce(new Error("handshake failed"));
    await expect(launchSeededElectron({ historyRows: [], owner })).rejects.toThrow("handshake failed");
    expect(steps).toEqual(["seeded", "seeded", "starting"]);
    expect(owned).toEqual([]);
    expect(terminateTree).not.toHaveBeenCalled();
    for (const path of paths) expect(existsSync(path)).toBe(true);
    await removeAll();
    for (const path of paths) expect(existsSync(path)).toBe(false);
  });

  it("hands a registered app and its receipt to the owner and neither quits nor removes after a first-window failure", async () => {
    const runtime = await application();
    Object.assign(runtime.app, { firstWindow: vi.fn().mockRejectedValue(new Error("Window startup failed")) });
    launcher.mockResolvedValueOnce(runtime.app);
    const { owner, steps, paths, owned, removeAll } = recordingOwner();
    await expect(launchSeededElectron({ historyRows: [], owner })).rejects.toThrow("Window startup failed");
    expect(steps).toEqual(["seeded", "seeded", "starting", "own"]);
    expect(owned[0]?.app).toBe(runtime.app);
    expect(runtime.close).not.toHaveBeenCalled();
    expect(runtime.quit).not.toHaveBeenCalled();
    expect(terminateTree).not.toHaveBeenCalled();
    for (const path of paths) expect(existsSync(path)).toBe(true);
    expect(owned[0]?.receipt.isClosed()).toBe(false);
    runtime.child.emit("close", 0, null);
    await owned[0]?.receipt.closed;
    expect(owned[0]?.receipt.isClosed()).toBe(true);
    await removeAll();
  });

  it("registers the profile before the home exists, and rolls it back without an owner", async () => {
    const parent = mkdtempSync(join(tmpdir(), "seed-parent-"));
    const missing = join(parent, "missing", "home-");
    const profiles = mkdtempSync(join(parent, "profiles-"));
    const { owner, steps, paths, removeAll } = recordingOwner();
    try {
      await expect(launchSeededElectron({ historyRows: [], owner, homePrefix: missing })).rejects.toThrow();
      expect(steps).toEqual(["seeded"]);
      expect(existsSync(paths[0] as string)).toBe(true);
      await expect(launchSeededElectron({ historyRows: [], homePrefix: missing, userDataPrefix: join(profiles, "profile-") })).rejects.toThrow();
      expect(readdirSync(profiles)).toEqual([]);
    } finally {
      await removeAll();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("arms the close receipt when the launcher first holds the process", async () => {
    const runtime = await application(0, true);
    expect(electronCloseReceipt(runtime.app).isClosed()).toBe(true);
    await electronCloseReceipt(runtime.app).closed;
  });
});
