import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import { EventEmitter } from "node:events";
import { CHANNELS } from "../../../contract/app-contract.js";
import { ApprovalPersistenceError, refreshApprovalPersistence, type ApprovalPersistenceGuard } from "../../../permissions/approval-persistence-guard.js";
import { PluginDirectoryReadGrantError } from "../../../permissions/plugin-directory-read-grant-types.js";
import { planWindowsExtensionHolder } from "../../../permissions/mxc-extension-readiness.js";
import { __resetWindowsSandboxSubstrateForTest, setWindowsSandboxSubstrate } from "../../../permissions/sandbox-capability.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { registerPluginDirectoryReadGrants } from "../plugin-directory-read-grants-handler.js";

const fixture = vi.hoisted(() => ({
  register: vi.fn(),
  pick: vi.fn(),
  confirm: vi.fn(),
  verify: vi.fn(),
  holdEligibleChild: vi.fn(),
  persist: vi.fn(),
  grants: vi.fn(() => []),
  nativeSession: {},
}));
vi.mock("electron", () => ({
  ipcMain: { handle: fixture.register },
  BrowserWindow: { fromWebContents: (contents: { window: unknown }) => contents.window },
  session: { defaultSession: fixture.nativeSession },
}));
vi.mock("../../../main/desktop-approval-presentation.js", () => ({
  pickNativeFiles: fixture.pick,
  showNativeMessage: fixture.confirm,
}));
vi.mock("../../../permissions/windows-plugin-directory-read-hold.js", () => ({ holdPluginDirectoryReadRoot: fixture.verify }));
vi.mock("../../../permissions/os-sandbox.js", () => ({ assertPluginDirectoryReadBoundary: vi.fn() }));
vi.mock("../../../permissions/plugin-directory-read-grant-store.js", () => ({
  approvePluginDirectoryReadGrant: fixture.persist,
  readPluginDirectoryReadGrants: fixture.grants,
}));
vi.mock("../../../lib/permission-log.js", () => ({ logPermissionEvent: vi.fn() }));

function setup() {
  const frame = { url: "file:///app/index.html", detached: false, isDestroyed: () => false };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame, session: fixture.nativeSession, isDestroyed: () => false, getType: () => "window",
  });
  const window = { isDestroyed: () => false, webContents: sender };
  Object.assign(sender, { window });
  const subject = {
    principal: { pluginId: "indexer", installSourceIdentity: "install", approvedScopeHash: "scope", workerId: "python-worker" },
    assertCurrent: vi.fn(),
  };
  const runtime = {
    directoryReadApprovalSubject: vi.fn(async () => subject),
    restartPlugin: vi.fn(async () => "started"),
    getPluginManifest: vi.fn(),
    activeDirectoryReadGrantIds: vi.fn(() => []),
  };
  registerPluginDirectoryReadGrants({ pluginRuntime: runtime as never, getMainWindow: () => window as never });
  const [channel, handle] = fixture.register.mock.calls[0];
  expect(channel).toBe(CHANNELS.plugins.directoryReadGrants);
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  return { handle, event, runtime, frame, sender };
}

const directory = {
  canonicalPath: String.raw`D:\chosen`, volumeIdentity: "volume", directoryIdentity: "original", ancestorIdentities: ["parent"],
};

beforeEach(() => {
  vi.clearAllMocks();
  fixture.pick.mockReset().mockResolvedValue({ canceled: false, filePaths: [directory.canonicalPath] });
  fixture.confirm.mockReset().mockResolvedValue({ response: 1 });
  fixture.holdEligibleChild.mockReset();
  fixture.verify.mockReset().mockImplementation(() => ({
    directory, assertCurrent: vi.fn(), holdEligibleChild: fixture.holdEligibleChild, release: vi.fn(),
  }));
  fixture.persist.mockReset();
});

describe("folder read approval IPC", () => {
  it("rejects a child frame and rejects a caller-supplied selection", async () => {
    const { handle, event, runtime } = setup();
    expect(await handle({ ...event, senderFrame: { ...event.senderFrame } }, { action: "approve", pluginId: "indexer" }))
      .toEqual({ ok: false, error: "unauthorized-frame" });
    expect(await handle(event, { action: "approve", pluginId: "indexer", path: "D:\\chosen" }))
      .toEqual({ ok: false, error: "plugin-read-root-unverified" });
    expect(runtime.directoryReadApprovalSubject).not.toHaveBeenCalled();
    expect(fixture.pick).not.toHaveBeenCalled();
  });

  it("writes nothing when the user dismisses the host confirmation", async () => {
    const { handle, event, runtime } = setup();
    fixture.confirm.mockResolvedValueOnce({ response: 0 });
    expect(await handle(event, { action: "approve", pluginId: "indexer" })).toMatchObject({ ok: true, rows: [] });
    expect(fixture.confirm).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ detail: directory.canonicalPath }));
    expect(fixture.persist).not.toHaveBeenCalled();
    expect(runtime.restartPlugin).not.toHaveBeenCalled();
  });

  it("refuses a new installation between confirmation and commit", async () => {
    const { handle, event, runtime } = setup();
    runtime.directoryReadApprovalSubject.mockResolvedValueOnce({
      principal: { pluginId: "indexer", installSourceIdentity: "old", approvedScopeHash: "scope", workerId: "python-worker" },
      assertCurrent: vi.fn(),
    });
    expect(await handle(event, { action: "approve", pluginId: "indexer" }))
      .toEqual({ ok: false, error: "plugin-read-root-changed" });
    expect(fixture.persist).not.toHaveBeenCalled();
  });

  it.each(["sender", "frame", "reload"] as const)("refuses commit after %s invalidates the caller during persistence", async invalidated => {
    const { handle, event, runtime, frame, sender } = setup();
    const write = vi.fn();
    fixture.persist.mockImplementationOnce(async (_principal, _directory, guard: ApprovalPersistenceGuard) => {
      await refreshApprovalPersistence(guard);
      if (invalidated === "sender") Object.assign(sender, { isDestroyed: () => true });
      else if (invalidated === "frame") frame.detached = true;
      else sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      if (!guard.isCurrent()) throw new ApprovalPersistenceError();
      write();
    });
    expect(await handle(event, { action: "approve", pluginId: "indexer" }))
      .toEqual({ ok: false, error: "plugin-read-root-unverified" });
    expect(fixture.persist).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(runtime.restartPlugin).not.toHaveBeenCalled();
    expect(sender.listenerCount("did-start-navigation")).toBe(0);
  });

  it("refuses commit when the native confirmation's directory is replaced", async () => {
    const { handle, event, runtime } = setup();
    const release = vi.fn();
    fixture.confirm.mockImplementationOnce(async () => {
      fixture.verify.mockReturnValueOnce({ directory: { ...directory, directoryIdentity: "replacement" }, release });
      return { response: 1 };
    });
    expect(await handle(event, { action: "approve", pluginId: "indexer" }))
      .toEqual({ ok: false, error: "plugin-read-root-changed" });
    expect(release).toHaveBeenCalledOnce();
    expect(fixture.persist).not.toHaveBeenCalled();
    expect(runtime.restartPlugin).not.toHaveBeenCalled();
  });

  it("rechecks the live directory hold at the final persistence guard", async () => {
    const { handle, event, runtime } = setup();
    const release = vi.fn();
    let changed = false;
    fixture.confirm.mockImplementationOnce(async () => {
      fixture.verify.mockReturnValueOnce({
        directory,
        release,
        holdEligibleChild: fixture.holdEligibleChild,
        assertCurrent: () => {
          if (changed) throw new PluginDirectoryReadGrantError("plugin-read-root-changed");
        },
      });
      return { response: 1 };
    });
    const write = vi.fn();
    fixture.persist.mockImplementationOnce(async (_principal, _directory, guard: ApprovalPersistenceGuard) => {
      await refreshApprovalPersistence(guard);
      changed = true;
      if (guard.isCurrent()) write();
    });
    expect(await handle(event, { action: "approve", pluginId: "indexer" }))
      .toEqual({ ok: false, error: "plugin-read-root-changed" });
    expect(write).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(runtime.restartPlugin).not.toHaveBeenCalled();
  });

  it("refuses an ineligible worker before opening either native dialog", async () => {
    const { handle, event, runtime } = setup();
    runtime.directoryReadApprovalSubject.mockRejectedValueOnce(new PluginDirectoryReadGrantError("plugin-read-root-worker-ineligible"));
    expect(await handle(event, { action: "approve", pluginId: "indexer" }))
      .toEqual({ ok: false, error: "plugin-read-root-worker-ineligible" });
    expect(fixture.pick).not.toHaveBeenCalled();
    expect(fixture.confirm).not.toHaveBeenCalled();
  });

  it.each([
    { requested: false, expected: {} },
    { requested: true, expected: { approvalUnavailable: "plugin-read-root-holder-unavailable" } },
  ])("explains a missing holder only while confinement is requested ($requested)", async ({ requested, expected }) => {
    const { handle, event, runtime } = setup();
    runtime.getPluginManifest.mockReturnValue({ capabilities: ["host:approved-directory-read:python-worker"] });
    runtime.directoryReadApprovalSubject.mockRejectedValue(new PluginDirectoryReadGrantError("plugin-read-root-holder-unavailable"));
    const mxc = { state: "unavailable", reason: "binary-missing" } as const;
    const platform = process.platform;
    setProcessPlatform("win32");
    setWindowsSandboxSubstrate({
      mxc, windowsBuild: "10.0.26300", shells: "none", extensions: "none", shellEgressIdentity: "shared", extensionEgressIdentity: "shared",
      extensionPlan: planWindowsExtensionHolder({ requested, mxc }),
    });
    try {
      expect(await handle(event, { action: "list", pluginId: "indexer" })).toEqual({ ok: true, workerId: null, rows: [], ...expected });
    } finally {
      __resetWindowsSandboxSubstrateForTest();
      setProcessPlatform(platform);
    }
  });

  it.each(["deferred", "failed"] as const)("reports a saved approval when restart is %s", async restart => {
    const { handle, event, runtime } = setup();
    if (restart === "failed") runtime.restartPlugin.mockRejectedValueOnce(new Error("Restart failed"));
    else runtime.restartPlugin.mockResolvedValueOnce(restart);
    expect(await handle(event, { action: "approve", pluginId: "indexer" })).toMatchObject({ ok: true, restart });
    expect(fixture.persist).toHaveBeenCalledOnce();
  });
});
