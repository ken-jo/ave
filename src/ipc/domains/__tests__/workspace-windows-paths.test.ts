import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => {
  const root = String.raw`D:\Projects\MiXeD`;
  const cwd = String.raw`C:\Workspace`;
  const nativePath = (path: string): string => {
    const key = path.replace(/\\/gu, "/").toLowerCase();
    for (const native of [root, cwd]) {
      const base = native.replace(/\\/gu, "/").toLowerCase();
      if (key === base) return native;
      if (key.startsWith(`${base}/`)) {
        const suffix = path.slice(base.length).replace(/\//gu, "\\");
        return native + suffix;
      }
    }
    return path.replace(/\//gu, "\\").replace(/^[a-z]:/u, drive => drive.toUpperCase());
  };
  return {
    root,
    cwd,
    nativePath,
    additionalDirectories: [] as string[],
    pendingRemovals: [] as Array<{ operationId: string; storedPath: string; runtimePath: string; requestedAt: string; source: string }>,
    beginRemoval: vi.fn(),
    completeRemoval: vi.fn(),
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    listFileNames: vi.fn(async (path: string) => ({
      files: path.toLowerCase().startsWith("d:") ? [{ path: `${nativePath(path)}\\notes.md`, relativePath: "notes.md" }] : [],
      truncated: false,
    })),
    assertReadableFilePath: vi.fn((path: string): { ok: true; resolved: string } | { ok: false; error: "sensitive-path" } => ({ ok: true, resolved: nativePath(path) })),
  };
});

vi.mock("node:path", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedDrivePath(await original()));
vi.mock("node:fs", async original => {
  const actual = await original<typeof import("node:fs")>();
  const native = (path: string, ...args: unknown[]) => /^[a-z]:[\\/]/iu.test(path)
    ? fixture.nativePath(path)
    : Reflect.apply(actual.realpathSync.native, undefined, [path, ...args]);
  const realpathSync = (...args: Parameters<typeof actual.realpathSync>) => Reflect.apply(actual.realpathSync, undefined, args);
  return { ...actual, realpathSync: Object.assign(realpathSync, { native }) };
});
vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, stat: async (path: string, ...args: unknown[]) => /^[a-z]:[\\/]/iu.test(path) ? { size: 1 } : Reflect.apply(actual.stat, undefined, [path, ...args]) };
});
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => fixture.handlers.set(channel, handler) },
  dialog: {},
  shell: {},
}));
vi.mock("../../gated.js", () => ({ validateHostRendererSender: () => true, admitHostRendererSender: () => true, auditUnauthorized: vi.fn() }));
vi.mock("../../../main/default-workspace-root.js", () => ({ getDefaultWorkspaceRoot: () => fixture.cwd }));
vi.mock("../../../permissions/permission-settings-store.js", () => ({
  readPermissionSettings: () => ({ permissions: { additionalDirectories: fixture.additionalDirectories, pendingWorkspaceRootRemovals: fixture.pendingRemovals } }),
  addAllowedDirectoryPersist: vi.fn(),
  beginWorkspaceRootRemovalPersist: fixture.beginRemoval,
  completeWorkspaceRootRemovalPersist: fixture.completeRemoval,
  PermissionSettingsUnreadableError: class PermissionSettingsUnreadableError extends Error {},
}));
vi.mock("../../../permissions/allowed-directories.js", async original => ({
  ...await original<typeof import("../../../permissions/allowed-directories.js")>(),
  buildRuntimeAllowedDirectories: (paths: string[]) => paths,
  sanitizeRuntimeAllowedDirectories: (paths: string[]) => paths.map(path => path.replace(/\\/gu, "/").replace(/^[A-Z]:/u, drive => drive.toLowerCase())),
}));
vi.mock("../../../permissions/workspace-root-reconciler.js", async original => ({
  ...await original<typeof import("../../../permissions/workspace-root-reconciler.js")>(),
  reconcileWorkspaceRoots: vi.fn(async () => ({ pending: [] })),
}));
vi.mock("../../../tools/file-tools.js", () => ({ listFileNames: fixture.listFileNames, createWalkJudge: () => () => false }));
vi.mock("../../../tools/file-read-core.js", async original => ({
  ...await original<typeof import("../../../tools/file-read-core.js")>(),
  assertReadableFilePath: fixture.assertReadableFilePath,
  assertReadableFilePaths: (paths: string[]) => paths.map(path => fixture.assertReadableFilePath(path)),
}));

import { CHANNELS } from "../../../contract/app-contract.js";
import { registerWorkspaceHandlers } from "../workspace.js";
import { clearWorkspaceFileSearchCache, searchWorkspaceFiles } from "../workspace-file-search.js";
import { canonicalizePathForMatch, caseFoldForMatch, resolvePathForPolicy } from "../../../permissions/sensitive-paths.js";
import { createWorkspaceRootRevocationFilter } from "../../../permissions/workspace-root-lifecycle.js";

const ORIGINAL_PLATFORM = Object.getOwnPropertyDescriptor(process, "platform");
if (ORIGINAL_PLATFORM === undefined) throw new Error("Process platform descriptor is missing");
const FOLDED_ROOT = "d:/Projects/MiXeD";
const SIBLING_ROOTS = [
  ["normalization", String.raw`D:\Projects\Café`, String.raw`D:\Projects\Café`],
  ["case", String.raw`D:\Projects\Case`, String.raw`D:\Projects\case`],
] as const;

beforeEach(() => {
  Object.defineProperty(process, "platform", { ...ORIGINAL_PLATFORM, value: "win32" });
  fixture.additionalDirectories = [fixture.root];
  fixture.pendingRemovals = [];
  fixture.beginRemoval.mockReset();
  fixture.completeRemoval.mockReset();
  const key = (path: string) => caseFoldForMatch(canonicalizePathForMatch(path));
  fixture.beginRemoval.mockImplementation(async (target: string, source: string) => {
    const storedPath = fixture.additionalDirectories.find(path => key(path) === key(target));
    if (!storedPath) return null;
    const intent = { operationId: "root-removal", storedPath, runtimePath: canonicalizePathForMatch(storedPath), requestedAt: new Date(0).toISOString(), source };
    fixture.additionalDirectories = fixture.additionalDirectories.filter(path => key(path) !== key(target));
    fixture.pendingRemovals.push(intent);
    return { intent, activeDirectories: fixture.additionalDirectories, created: true };
  });
  fixture.completeRemoval.mockImplementation(async (operationId: string) => {
    fixture.pendingRemovals = fixture.pendingRemovals.filter(intent => intent.operationId !== operationId);
    return true;
  });
  fixture.listFileNames.mockClear();
  fixture.assertReadableFilePath.mockReset().mockImplementation(path => ({ ok: true, resolved: fixture.nativePath(path) }));
  clearWorkspaceFileSearchCache();
  registerWorkspaceHandlers({  } as never);
});

afterEach(() => {
  Object.defineProperty(process, "platform", ORIGINAL_PLATFORM);
});

async function invoke(channel: string, ...args: unknown[]) {
  const handler = fixture.handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for: ${channel}`);
  return handler({ sender: { id: 1 } }, ...args);
}

describe("workspace roots with native drive spelling", () => {
  it("returns native registered roots and deduplicates the default root by its matching identity", async () => {
    fixture.additionalDirectories = [fixture.root, "c:/WORKSPACE"];
    expect(await invoke(CHANNELS.workspace.listRoots)).toEqual({
      ok: true,
      defaultRoot: fixture.cwd,
      roots: [{ path: fixture.cwd, isDefault: true }, { path: fixture.root, isDefault: false }],
    });
  });

  it("matches a differently spelled folder while returning its native registered root", async () => {
    const result = await invoke(CHANNELS.workspace.searchFiles, "notes", { folder: "d:/projects/mixed/src" });
    expect(result).toEqual({ ok: true, truncated: false, listingCut: false, matches: [{
      path: `${fixture.root}\\src\\notes.md`, relativePath: "notes.md", root: fixture.root, bytes: 1,
    }] });
    expect(fixture.listFileNames).toHaveBeenCalledWith(`${fixture.root}\\src`, 20_000, expect.objectContaining({ withDrive: expect.any(Function) }));
  });

  it("walks native roots and returns them from an unscoped search", async () => {
    expect(await invoke(CHANNELS.workspace.searchFiles, "notes")).toEqual({ ok: true, truncated: false, listingCut: false, matches: [{
      path: `${fixture.root}\\notes.md`, relativePath: "notes.md", root: fixture.root, bytes: 1,
    }] });
    expect(fixture.listFileNames.mock.calls.map(([path]) => path)).toEqual([fixture.cwd, fixture.root]);
  });

  it("removes a parent using a match spelling while preserving the native child and its scopes", async () => {
    const parent = fixture.root;
    const child = `${parent}\\Child`;
    const canonicalParent = canonicalizePathForMatch(parent);
    const canonicalChild = canonicalizePathForMatch(child);
    fixture.additionalDirectories = [parent, child, "d:/projects/MIXED/CHILD"];
    const grants = [String.raw`D:\Projects\MiXeD\parent.txt`, `${child}\\notes.md`, String.raw`D:\Projects\MiXeD\Childish\notes.md`, String.raw`D:\Elsewhere\notes.md`];
    const routines = [...grants];
    const prune = (paths: string[], root: string, options?: { preserveRoots?: readonly string[] }) => {
      const shouldRemove = createWorkspaceRootRevocationFilter(root, options?.preserveRoots);
      const removed = paths.filter(shouldRemove);
      paths.splice(0, paths.length, ...paths.filter(path => !shouldRemove(path)));
      return removed;
    };
    const pruneGrants = vi.fn(async (root: string, options?: { preserveRoots?: readonly string[] }) => prune(grants, root, options).map(path => ({ path, toolName: "write_file", tier: "write" })));
    const pruneRoutines = vi.fn(async (root: string, options?: { preserveRoots?: readonly string[] }) => ({ routinesUpdated: prune(routines, root, options).length, directoriesRemoved: 0 }));
    const revoke = vi.fn(() => ({ sessionDirectoriesRemoved: 0, turnDirectoriesRemoved: 0 }));
    const detach = vi.fn(async () => 1);
    registerWorkspaceHandlers({
      pluginRuntime: { retireSandboxGrantsOutsideCeiling: vi.fn(async () => []) },
      memoryManager: { sessions: { detachSessionsFromProject: detach } },
      conversationLoop: { permissionManager: { prunePathGrantsUnderRoot: pruneGrants }, revokeWorkspaceRoot: revoke },
      routinesStore: { revokeWorkspaceRoot: pruneRoutines },
    } as never);

    const result = await invoke(CHANNELS.workspace.removeRoot, "d:/PROJECTS/mixed") as { ok: boolean; roots?: Array<{ path: string; isDefault: boolean }> };
    expect(result.ok).toBe(true);
    expect(result.roots).toEqual([{ path: fixture.cwd, isDefault: true }, { path: child, isDefault: false }]);
    expect(fixture.additionalDirectories).toEqual([child, "d:/projects/MIXED/CHILD"]);
    expect(fixture.pendingRemovals).toEqual([]);
    const preserveOptions = { preserveRoots: [canonicalChild] };
    expect(pruneGrants).toHaveBeenCalledWith(canonicalParent, preserveOptions);
    expect(pruneRoutines).toHaveBeenCalledWith(canonicalParent, preserveOptions);
    expect(revoke).toHaveBeenCalledWith(canonicalParent, { ...preserveOptions, globalScopeWasAuthorized: true });
    expect(detach).toHaveBeenCalledWith(canonicalParent);
    expect(detach).not.toHaveBeenCalledWith(canonicalChild);
    expect(grants).toEqual([`${child}\\notes.md`, String.raw`D:\Elsewhere\notes.md`]);
    expect(routines).toEqual(grants);
  });
});

describe("workspace search path identities", () => {
  it("resolves a matching-form root before the native walk and response", async () => {
    const result = await searchWorkspaceFiles({ query: "notes", roots: [FOLDED_ROOT], cwd: fixture.cwd, extraAllowed: [fixture.root] });
    expect(fixture.listFileNames).toHaveBeenCalledWith(fixture.root, 20_000, expect.objectContaining({ withDrive: expect.any(Function) }));
    expect(result.matches).toEqual([{ path: `${fixture.root}\\notes.md`, relativePath: "notes.md", root: fixture.root, bytes: 1 }]);
  });

  it("keeps the folder search response root native", async () => {
    const result = await searchWorkspaceFiles({
      query: "notes", roots: [FOLDED_ROOT], cwd: fixture.cwd, extraAllowed: [fixture.root],
      folder: { path: `${fixture.root}\\src`, root: resolvePathForPolicy(FOLDED_ROOT) },
    });
    expect(result.matches[0]?.root).toBe(fixture.root);
  });

  it("shares a listing between equivalent root spellings", async () => {
    const args = { query: "notes", cwd: fixture.cwd, extraAllowed: [fixture.root] };
    const alias = "D:\\PROJECTS\\MIXED";
    expect(resolvePathForPolicy(FOLDED_ROOT)).toBe(fixture.root);
    expect(resolvePathForPolicy(alias)).toBe(fixture.root);
    await searchWorkspaceFiles({ ...args, roots: [FOLDED_ROOT, alias] });
    expect(fixture.listFileNames).toHaveBeenCalledTimes(1);
    expect(fixture.listFileNames).toHaveBeenCalledWith(fixture.root, 20_000, expect.objectContaining({ withDrive: expect.any(Function) }));
  });

  it("walks equivalent Windows roots independently across searches", async () => {
    const args = { query: "notes", cwd: fixture.cwd, extraAllowed: [fixture.root] };
    const alias = "D:\\PROJECTS\\MIXED";
    const [left, right] = await Promise.all([
      searchWorkspaceFiles({ ...args, roots: [FOLDED_ROOT] }),
      searchWorkspaceFiles({ ...args, roots: [alias] }),
    ]);
    expect(fixture.listFileNames).toHaveBeenCalledTimes(2);
    expect(left?.matches[0]?.root).toBe(fixture.root);
    expect(right).toEqual(left);
  });

  it("deduplicates returned file identities across different native spellings", async () => {
    fixture.listFileNames
      .mockResolvedValueOnce({ files: [{ path: `${fixture.root}\\notes.md`, relativePath: "notes.md" }], truncated: false })
      .mockResolvedValueOnce({ files: [{ path: "d:/projects/mixed/notes.md", relativePath: "notes.md" }], truncated: false });
    const result = await searchWorkspaceFiles({ query: "notes", roots: [fixture.root, fixture.cwd], cwd: fixture.cwd, extraAllowed: [fixture.root] });
    expect(result.matches).toEqual([{ path: `${fixture.root}\\notes.md`, relativePath: "notes.md", root: fixture.root, bytes: 1 }]);
    // Both spellings are checked, before the stat and after it, so the final guard supplies the native identity of each candidate.
    expect(fixture.assertReadableFilePath).toHaveBeenCalledTimes(4);
  });

  it("still checks a candidate when an equivalent spelling was refused", async () => {
    fixture.listFileNames
      .mockResolvedValueOnce({ files: [{ path: "d:/projects/mixed/notes.md", relativePath: "notes.md" }], truncated: false })
      .mockResolvedValueOnce({ files: [{ path: `${fixture.root}\\notes.md`, relativePath: "MiXeD/notes.md" }], truncated: false });
    const refused = { ok: false, error: "sensitive-path" } as const;
    fixture.assertReadableFilePath.mockImplementation(path => path.startsWith("d:") ? refused : { ok: true, resolved: fixture.nativePath(path) });
    const result = await searchWorkspaceFiles({ query: "notes", roots: [fixture.root, "D:\\Projects"], cwd: fixture.cwd, extraAllowed: [fixture.root] });
    expect(result.matches).toEqual([{ path: `${fixture.root}\\notes.md`, relativePath: "MiXeD/notes.md", root: "D:\\Projects", bytes: 1 }]);
    expect(fixture.assertReadableFilePath).toHaveBeenCalledTimes(4);
  });
});

describe("workspace search physical identities", () => {
  it.each(SIBLING_ROOTS)("keeps cached listings separate for %s siblings", async (_kind, left, right) => {
    expect(resolvePathForPolicy(left)).toBe(left);
    expect(resolvePathForPolicy(right)).toBe(right);
    expect(left).not.toBe(right);
    expect(caseFoldForMatch(canonicalizePathForMatch(left))).toBe(caseFoldForMatch(canonicalizePathForMatch(right)));
    const args = { query: "notes", cwd: fixture.cwd, extraAllowed: [left, right] };
    const first = await searchWorkspaceFiles({ ...args, roots: [left] });
    const second = await searchWorkspaceFiles({ ...args, roots: [right] });
    expect(first.matches).toEqual([{ path: `${left}\\notes.md`, relativePath: "notes.md", root: left, bytes: 1 }]);
    expect(second.matches).toEqual([{ path: `${right}\\notes.md`, relativePath: "notes.md", root: right, bytes: 1 }]);
    expect(fixture.listFileNames.mock.calls.map(([path]) => path)).toEqual([left, right]);
  });

  it.each(SIBLING_ROOTS)("keeps in-flight listings separate for %s siblings", async (_kind, left, right) => {
    const args = { query: "notes", cwd: fixture.cwd, extraAllowed: [left, right] };
    const [first, second] = await Promise.all([
      searchWorkspaceFiles({ ...args, roots: [left] }),
      searchWorkspaceFiles({ ...args, roots: [right] }),
    ]);
    expect(first.matches).toEqual([{ path: `${left}\\notes.md`, relativePath: "notes.md", root: left, bytes: 1 }]);
    expect(second.matches).toEqual([{ path: `${right}\\notes.md`, relativePath: "notes.md", root: right, bytes: 1 }]);
    expect(fixture.listFileNames.mock.calls.map(([path]) => path)).toEqual([left, right]);
  });

  it.each(SIBLING_ROOTS)("keeps results from distinct %s siblings", async (_kind, left, right) => {
    const parent = String.raw`D:\Projects`;
    const file = (root: string) => ({ path: `${root}\\notes.md`, relativePath: `${root.slice(parent.length + 1)}/notes.md` });
    fixture.listFileNames.mockResolvedValueOnce({ files: [file(left), file(right)], truncated: false });
    const result = await searchWorkspaceFiles({ query: "notes", roots: [parent], cwd: fixture.cwd, extraAllowed: [parent] });
    expect(result.matches.map(({ path }) => path).sort()).toEqual([`${left}\\notes.md`, `${right}\\notes.md`].sort());
    expect(result.matches.map(({ root }) => root)).toEqual([parent, parent]);
    expect(fixture.assertReadableFilePath).toHaveBeenCalledTimes(4);
  });
});
