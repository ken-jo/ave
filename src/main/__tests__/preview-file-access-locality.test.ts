import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { session, type IpcMainInvokeEvent } from "electron";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import type { IpcDeps } from "../../ipc/types.js";
import { setWindowsDriveQueryForTest } from "../../shared/windows-drive-locality.js";
import { configureHostResources } from "../host-resources.js";
import { previewFileReadAuthorizes, recordPreviewFileAccess } from "../preview-file-access.js";

vi.unmock("../../shared/windows-drive-locality.js");
vi.mock("electron", () => ({ session: { defaultSession: {} } }));
vi.mock("../app-state.js", () => ({ findSessionMainWindowContents: () => null }));

const readPermissionSettings = vi.hoisted(() => vi.fn<() => { permissions: { additionalDirectories: string[] } }>());
vi.mock("../../permissions/permission-settings-store.js", () => ({ readPermissionSettings }));

describe("preview file access", () => {
  const query = vi.fn<(drive: string) => string | null>();
  let root: string;
  let sender: EventEmitter;
  let event: IpcMainInvokeEvent;
  let deps: Pick<IpcDeps, "getMainWindow" | "getAppWindows">;

  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "preview-locality-")));
    const frame = { url: "file:///app/index.html", processId: 1, routingId: 0, detached: false, isDestroyed: () => false };
    sender = Object.assign(new EventEmitter(), {
      id: 1, mainFrame: frame, isDestroyed: () => false, getType: () => "window", session: session.defaultSession,
    });
    event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    deps = {
      getMainWindow: () => null,
      getAppWindows: () => [{ isDestroyed: () => false, webContents: sender }] as unknown as ReturnType<NonNullable<IpcDeps["getAppWindows"]>>,
    };
    readPermissionSettings.mockReset().mockReturnValue({ permissions: { additionalDirectories: [root] } });
    query.mockReset().mockReturnValue(String.raw`\Device\HarddiskVolume1`);
    setWindowsDriveQueryForTest(query);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });

  afterEach(async () => {
    sender.emit("destroyed");
    vi.useRealTimers();
    setWindowsDriveQueryForTest();
    await cleanupTmpDir(root);
  });

  function receiptPath(name: string): string {
    const path = join(root, name);
    writeFileSync(path, "text");
    return realpathSync.native(path);
  }

  function expectOneQueryPerDrive(): void {
    const drives = query.mock.calls.map(([drive]) => drive);
    expect(drives).toContain(root.slice(0, 2).toUpperCase());
    expect(drives).toEqual([...new Set(drives)]);
  }

  it.runIf(process.platform === "win32")("queries each drive once for one judgment", () => {
    const path = receiptPath("notes.txt");
    recordPreviewFileAccess(event, deps, path);
    expect(readPermissionSettings).toHaveBeenCalledTimes(1);
    expectOneQueryPerDrive();

    query.mockClear();
    readPermissionSettings.mockClear();
    expect(previewFileReadAuthorizes(event, deps, path)).toBe(true);
    expect(readPermissionSettings).toHaveBeenCalledTimes(1);
    expectOneQueryPerDrive();
  });

  it("leaves no timer behind and judges a previewed path only when it is used", () => {
    const paths = [receiptPath("first.txt"), receiptPath("second.txt")];
    for (const path of paths) recordPreviewFileAccess(event, deps, path);
    expect(vi.getTimerCount()).toBe(0);

    readPermissionSettings.mockClear();
    for (const path of paths) expect(previewFileReadAuthorizes(event, deps, path)).toBe(true);
    expect(readPermissionSettings).toHaveBeenCalledTimes(paths.length);
  });

  it("refuses a path that lost its permission and ends the right of that path alone", () => {
    const lost = receiptPath("lost.txt"), other = receiptPath("other.txt");
    for (const path of [lost, other]) recordPreviewFileAccess(event, deps, path);

    readPermissionSettings.mockReturnValueOnce({ permissions: { additionalDirectories: [] } });
    expect(previewFileReadAuthorizes(event, deps, lost)).toBe(false);
    expect(previewFileReadAuthorizes(event, deps, lost)).toBe(false);
    expect(previewFileReadAuthorizes(event, deps, other)).toBe(true);
  });

  it("admits a path whose permission came back before it is used", () => {
    const path = receiptPath("notes.txt");
    recordPreviewFileAccess(event, deps, path);
    readPermissionSettings.mockReturnValue({ permissions: { additionalDirectories: [] } });
    const other = receiptPath("other.txt");
    recordPreviewFileAccess(event, deps, other);
    expect(previewFileReadAuthorizes(event, deps, other)).toBe(false);

    readPermissionSettings.mockReturnValue({ permissions: { additionalDirectories: [root] } });
    expect(previewFileReadAuthorizes(event, deps, path)).toBe(true);
  });

  it.each([
    ["closed", "destroyed", []],
    ["crashed", "render-process-gone", []],
    ["navigated", "did-frame-navigate", [{}, "file:///app/index.html", 200, "", true]],
    ["navigating", "did-start-navigation", [{}, "file:///app/index.html", false, true]],
  ])("ends every right of a %s window", (_state, name, args) => {
    const paths = [receiptPath("first.txt"), receiptPath("second.txt")];
    for (const path of paths) recordPreviewFileAccess(event, deps, path);
    sender.emit(name, ...args);
    for (const path of paths) expect(previewFileReadAuthorizes(event, deps, path)).toBe(false);
    expect(sender.listenerCount("destroyed")).toBe(0);
  });
});
