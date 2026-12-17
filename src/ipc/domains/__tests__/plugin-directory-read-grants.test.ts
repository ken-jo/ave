import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import { CHANNELS } from "../../../contract/app-contract.js";
import { registerPluginDirectoryReadGrants } from "../plugin-directory-read-grants.js";

const fixture = vi.hoisted(() => ({
  register: vi.fn(),
  dialog: vi.fn(),
  verify: vi.fn(),
  persist: vi.fn(),
  grants: vi.fn(() => []),
  nativeSession: {},
}));
vi.mock("electron", () => ({
  ipcMain: { handle: fixture.register },
  BrowserWindow: { fromWebContents: (contents: { window: unknown }) => contents.window },
  session: { defaultSession: fixture.nativeSession },
}));
vi.mock("../../../main/host-api/plugin-directory-read-approval.js", () => ({ confirmPluginDirectoryRead: fixture.dialog }));
vi.mock("../../../permissions/plugin-directory-read-grants.js", async original => ({
  ...await original<typeof import("../../../permissions/plugin-directory-read-grants.js")>(),
  holdVerifiedPluginDirectoryReadRoot: fixture.verify,
}));
vi.mock("../../../permissions/permission-settings-store.js", () => ({
  approvePluginDirectoryReadGrant: fixture.persist,
  readPluginDirectoryReadGrants: fixture.grants,
}));
vi.mock("../../../lib/permission-log.js", () => ({ logPermissionEvent: vi.fn() }));

function setup() {
  const frame = { url: "file:///app/index.html", detached: false, isDestroyed: () => false };
  const sender = { mainFrame: frame, session: fixture.nativeSession, isDestroyed: () => false, getType: () => "window" };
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
  };
  registerPluginDirectoryReadGrants({ pluginRuntime: runtime as never, getMainWindow: () => window as never });
  const [channel, handle] = fixture.register.mock.calls[0];
  expect(channel).toBe(CHANNELS.plugins.directoryReadGrants);
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  return { handle, event, runtime };
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.dialog.mockReset();
});

describe("folder read approval IPC", () => {
  it("rejects a child frame and rejects a caller-supplied selection", async () => {
    const { handle, event, runtime } = setup();
    expect(await handle({ ...event, senderFrame: { ...event.senderFrame } }, { action: "approve", pluginId: "indexer" }))
      .toEqual({ ok: false, error: "unauthorized-frame" });
    expect(await handle(event, { action: "approve", pluginId: "indexer", path: "D:\\chosen" }))
      .toEqual({ ok: false, error: "plugin-read-root-unverified" });
    expect(runtime.directoryReadApprovalSubject).not.toHaveBeenCalled();
    expect(fixture.dialog).not.toHaveBeenCalled();
  });

  it("writes nothing when the user dismisses the host confirmation", async () => {
    const { handle, event, runtime } = setup();
    fixture.dialog.mockResolvedValueOnce(undefined);
    expect(await handle(event, { action: "approve", pluginId: "indexer" })).toMatchObject({ ok: true, rows: [] });
    expect(fixture.dialog).toHaveBeenCalledWith(expect.anything(), "indexer", "python-worker", expect.any(Function));
    expect(fixture.persist).not.toHaveBeenCalled();
    expect(runtime.restartPlugin).not.toHaveBeenCalled();
  });

  it("refuses a new installation between confirmation and commit", async () => {
    const { handle, event, runtime } = setup();
    fixture.dialog.mockResolvedValueOnce({ canonicalPath: "D:\\chosen" });
    fixture.verify.mockReturnValueOnce({ release: vi.fn() });
    runtime.directoryReadApprovalSubject.mockResolvedValueOnce({
      principal: { pluginId: "indexer", installSourceIdentity: "old", approvedScopeHash: "scope", workerId: "python-worker" },
      assertCurrent: vi.fn(),
    });
    expect(await handle(event, { action: "approve", pluginId: "indexer" }))
      .toEqual({ ok: false, error: "plugin-read-root-changed" });
    expect(fixture.persist).not.toHaveBeenCalled();
  });
});
