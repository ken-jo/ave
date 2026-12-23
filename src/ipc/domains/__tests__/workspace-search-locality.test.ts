import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  cwd: "",
  defaultRoot: "",
  additionalDirectories: [] as string[],
  reResolvedRoot: undefined as undefined | string,
  collectRealFiles: false,
  redirectedFile: undefined as undefined | string,
  query: undefined as undefined | { mock: { calls: unknown[][] } },
  offWorkspaceWriteDenyPaths: [] as string[],
  atWalk: [] as string[],
  atCollect: [] as string[],
  activeDriveOperation: undefined as object | undefined,
}));

vi.unmock("../../../shared/windows-drive-locality.js");
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => fixture.handlers.set(channel, handler) },
  dialog: {},
  shell: {},
}));
vi.mock("../../gated.js", () => ({ validateHostRendererSender: () => true, admitHostRendererSender: () => true, auditUnauthorized: vi.fn() }));
vi.mock("../../../main/default-workspace-root.js", async (original) => {
  const actual = await original<typeof import("../../../main/default-workspace-root.js")>();
  return {
    ...actual,
    getDefaultWorkspaceRoot: () => {
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.defaultRoot);
      try { return actual.getDefaultWorkspaceRoot(); }
      finally { cwd.mockRestore(); }
    },
  };
});
vi.mock("../../../main/host-script-runtime.js", async (original) => {
  const actual = await original<typeof import("../../../main/host-script-runtime.js")>();
  return {
    ...actual,
    hostScriptWriteDenyPaths: () => [...fixture.offWorkspaceWriteDenyPaths, ...actual.hostScriptWriteDenyPaths()],
  };
});
vi.mock("../../../permissions/permission-settings-store.js", async (original) => ({
  ...await original<typeof import("../../../permissions/permission-settings-store.js")>(),
  readPermissionSettings: () => ({ permissions: { additionalDirectories: fixture.additionalDirectories, pendingWorkspaceRootRemovals: [] } }),
}));
vi.mock("../../../permissions/sensitive-paths.js", async (original) => {
  const actual = await original<typeof import("../../../permissions/sensitive-paths.js")>();
  return {
    ...actual,
    resolvePathForPolicy: (...args: Parameters<typeof actual.resolvePathForPolicy>) =>
      resolve(args[0]).toLowerCase() === fixture.reResolvedRoot?.toLowerCase()
        ? join(fixture.cwd, "replacement") : actual.resolvePathForPolicy(...args),
  };
});
vi.mock("../workspace-file-search.js", async (original) => {
  const actual = await original<typeof import("../workspace-file-search.js")>();
  return {
    ...actual,
    searchWorkspaceFiles: vi.fn((...args: Parameters<typeof actual.searchWorkspaceFiles>) => {
      fixture.atWalk = (fixture.query?.mock.calls ?? []).map(([drive]) => String(drive).toUpperCase());
      return actual.searchWorkspaceFiles(...args);
    }),
  };
});
vi.mock("../../../shared/windows-boot-path-facts.js", async (original) => {
  const actual = await original<typeof import("../../../shared/windows-boot-path-facts.js")>();
  return {
    ...actual,
    createWindowsDriveOperation: () => {
      const scope = actual.createWindowsDriveOperation();
      return <T>(check: () => T): T => {
        const previous = fixture.activeDriveOperation;
        fixture.activeDriveOperation = scope;
        try { return scope(check); }
        finally { fixture.activeDriveOperation = previous; }
      };
    },
  };
});
vi.mock("../../../tools/file-tools.js", async (original) => {
  const actual = await original<typeof import("../../../tools/file-tools.js")>();
  return {
    ...actual,
    listFileNames: vi.fn(async (...args: Parameters<typeof actual.listFileNames>) => {
      fixture.atCollect = (fixture.query?.mock.calls ?? []).map(([drive]) => String(drive).toUpperCase());
      if (fixture.redirectedFile !== undefined) {
        return { files: [{ path: fixture.redirectedFile, relativePath: "Redirected.txt" }], truncated: false };
      }
      if (fixture.collectRealFiles) return actual.listFileNames(...args);
      return { files: [], truncated: false };
    }),
  };
});

import { CHANNELS } from "../../../contract/app-contract.js";
import { configureHostResources } from "../../../main/host-resources.js";
import { setWindowsDriveQueryForTest } from "../../../shared/windows-drive-locality.js";
import { searchWorkspaceFiles } from "../workspace-file-search.js";
import { registerWorkspaceHandlers } from "../workspace.js";

describe.runIf(process.platform === "win32")("workspace folder search judged once before the walk", () => {
  const query = vi.fn((_drive: string): string | null => String.raw`\Device\HarddiskVolume1`);

  beforeAll(() => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    fixture.cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-search-locality-")));
    fixture.defaultRoot = fixture.cwd;
    mkdirSync(join(fixture.cwd, "src"));
    fixture.query = query;
    setWindowsDriveQueryForTest(query);
    registerWorkspaceHandlers({  } as never);
  });

  afterAll(async () => {
    setWindowsDriveQueryForTest();
    await cleanupTmpDir(fixture.cwd);
  });

  it("observes each drive once for the scope, the folder and its root", async () => {
    query.mockClear();
    const handler = fixture.handlers.get(CHANNELS.workspace.searchFiles);
    expect(await handler?.({ sender: { id: 1 } }, "notes", { folder: join(fixture.cwd, "src") })).toEqual({ ok: true, truncated: false, listingCut: false, matches: [] });
    expect(fixture.atWalk.length).toBeGreaterThan(0);
    expect(fixture.atWalk).toEqual([...new Set(fixture.atWalk)]);
  });

  it("carries the checked native folder and root to collection without another drive query", async () => {
    query.mockClear();
    const handler = fixture.handlers.get(CHANNELS.workspace.searchFiles);
    expect(await handler?.({ sender: { id: 1 } }, "notes", { folder: join(fixture.cwd, "src") })).toEqual({ ok: true, truncated: false, listingCut: false, matches: [] });
    expect(fixture.atCollect.length).toBeGreaterThan(0);
    expect(fixture.atCollect).toEqual([...new Set(fixture.atCollect)]);
  });

  it("carries every admitted native root to collection without another drive query", async () => {
    query.mockClear();
    const handler = fixture.handlers.get(CHANNELS.workspace.searchFiles);
    expect(await handler?.({ sender: { id: 1 } }, "notes")).toEqual({ ok: true, truncated: false, listingCut: false, matches: [] });
    expect(fixture.atCollect.length).toBeGreaterThan(0);
    expect(fixture.atCollect).toEqual(fixture.atWalk);
    expect(fixture.atCollect).toEqual([...new Set(fixture.atCollect)]);
  });

  it("does not re-resolve a sanitized additional root for the walk", async () => {
    const admitted = join(fixture.cwd, "AdmittedRoot");
    mkdirSync(admitted);
    fixture.additionalDirectories = [admitted];
    fixture.reResolvedRoot = admitted;
    try {
      const handler = fixture.handlers.get(CHANNELS.workspace.searchFiles);
      await handler?.({ sender: { id: 1 } }, "notes");
      expect(vi.mocked(searchWorkspaceFiles).mock.lastCall?.[0].nativeRoots).toContain(admitted);
    } finally {
      fixture.reResolvedRoot = undefined;
      fixture.additionalDirectories = [];
    }
  });

  it("omits a listing whose path now resolves to another file", async () => {
    const other = join(fixture.cwd, "other");
    mkdirSync(other);
    writeFileSync(join(other, "Redirected.txt"), "abc");
    const link = join(fixture.cwd, "redirected");
    symlinkSync(other, link, "junction");
    fixture.redirectedFile = join(link, "Redirected.txt");
    try {
      const handler = fixture.handlers.get(CHANNELS.workspace.searchFiles);
      expect(await handler?.({ sender: { id: 1 } }, "redirected")).toEqual({ ok: true, truncated: false, listingCut: false, matches: [] });
    } finally {
      fixture.redirectedFile = undefined;
    }
  });

  it("shares one drive operation from IPC root resolution through the final read guard", async () => {
    const root = join(fixture.cwd, "ScopedRoot");
    mkdirSync(root);
    writeFileSync(join(root, "Scoped.txt"), "abc");
    fixture.defaultRoot = root;
    const operations: Array<object | undefined> = [];
    query.mockImplementation(() => {
      operations.push(fixture.activeDriveOperation);
      return String.raw`\Device\HarddiskVolume1`;
    });
    fixture.collectRealFiles = true;
    try {
      const handler = fixture.handlers.get(CHANNELS.workspace.searchFiles);
      expect(await handler?.({ sender: { id: 1 } }, "scoped")).toMatchObject({
        ok: true, matches: [{ relativePath: "Scoped.txt" }],
      });
      expect(operations.length).toBeGreaterThan(2);
      expect(operations[0]).toBeDefined();
      expect(new Set(operations).size).toBe(1);
    } finally {
      query.mockImplementation(() => String.raw`\Device\HarddiskVolume1`);
      fixture.collectRealFiles = false;
      fixture.defaultRoot = fixture.cwd;
    }
  });

  it("returns the stored spelling of the default workspace and its files", async () => {
    const storedRoot = join(fixture.cwd, "StoredRoot");
    mkdirSync(storedRoot);
    const path = join(storedRoot, "Notes.txt");
    writeFileSync(path, "abc");
    fixture.defaultRoot = join(fixture.cwd, "storedroot");
    fixture.collectRealFiles = true;
    const workspaceDrive = parse(storedRoot).root.slice(0, 2).toUpperCase();
    const otherDriveRoot = workspaceDrive === "C:" ? "D:\\" : "C:\\";
    fixture.offWorkspaceWriteDenyPaths = [join(otherDriveRoot, "example", "dist", "skill-scripts")];
    query.mockClear();
    try {
      const handler = fixture.handlers.get(CHANNELS.workspace.searchFiles);
      expect(await handler?.({ sender: { id: 1 } }, "notes")).toEqual({
        ok: true, truncated: false, listingCut: false, matches: [{ path, root: storedRoot, relativePath: "Notes.txt", bytes: 3 }],
      });
      expect(fixture.atCollect).toEqual([workspaceDrive]);
      expect(fixture.atCollect).toEqual(fixture.atWalk);
    } finally {
      fixture.defaultRoot = fixture.cwd;
      fixture.collectRealFiles = false;
      fixture.offWorkspaceWriteDenyPaths = [];
    }
  });
});
