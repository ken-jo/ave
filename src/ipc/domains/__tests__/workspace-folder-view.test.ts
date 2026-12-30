import { trackPermissionEvents } from "../../../__tests__/support/permission-events.js";
// Folder view main-side contract: widened listDir entries and the user-gesture open-in-default-app channel.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import fsModule, { type Dirent } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";

const { handlers, openPathMock, additionalDirectories, defaultSession } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  openPathMock: vi.fn(async (_target: string) => ""),
  additionalDirectories: { value: [] as string[] },
  defaultSession: {},
}));

vi.mock("electron", () => ({
  session: { defaultSession },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
  },
  dialog: { showOpenDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openPath: openPathMock },
}));

vi.mock("../../../permissions/permission-settings-store.js", () => ({
  readPermissionSettings: () => ({
    permissions: { additionalDirectories: additionalDirectories.value, pendingWorkspaceRootRemovals: [] },
  }),
  addAllowedDirectoryPersist: vi.fn(async () => []),
  removeAllowedDirectoryPersist: vi.fn(async () => []),
  beginWorkspaceRootRemovalPersist: vi.fn(),
  completeWorkspaceRootRemovalPersist: vi.fn(),
}));

// Fixture host resources stand in for the script folders; the path-facts helper still runs from the source tree.
vi.mock("../../../main/windows-paths/path-kind-launcher.js", async (original) => {
  const actual = await original<typeof import("../../../main/windows-paths/path-kind-launcher.js")>();
  const path = await vi.importActual<typeof import("node:path")>("node:path");
  const helper = actual.windowsPathKindHelperIn(path.resolve("resources"));
  return { ...actual, withWindowsPathKindHelper: <T>(launch: (path: string) => T) => launch(helper) };
});

import { registerWorkspaceHandlers } from "../workspace.js";
import * as readableFilePath from "../../../tools/file-read-core.js";
import * as permissionLog from "../../../lib/permission-log.js";
import * as fileAccessPolicy from "../../../tools/file-access-policy.js";
import { localFs } from "../../../shared/local-path-io.js";
import { linkChainVerdict } from "../../../main/external-open-target.js";
import { configureHostResources } from "../../../main/host-resources.js";
import {
  allowKeyMaterialInspectionUnder,
  createPermissionPathEvidence,
  isSensitivePath,
  KEY_MATERIAL_SCAN_BYTES,
  protectRuntimeSettingsPath,
} from "../../../permissions/sensitive-paths.js";
import { CHANNELS } from "../../../contract/app-contract.js";

const appWindows: Array<{ isDestroyed: () => boolean; webContents: unknown }> = [];
const permissionEvents = trackPermissionEvents();
const editorCommand = { value: "" };
const deps = {
  settingsService: { get: (section: string) => (section === "documents" ? { openMode: "direct", editorCommand: editorCommand.value } : undefined) },
  pluginRuntime: { retireSandboxGrantsOutsideCeiling: vi.fn(async () => []) },
  getMainWindow: () => appWindows[0] ?? null,
  getAppWindows: () => appWindows,
} as never;

const OK_FRAME = "file:///app/index.html";
const GESTURE = Object.freeze({ inputOrigin: "user-keyboard", userActivation: true });

function frameEvent(options: { url?: string; mainFrame?: boolean } = {}) {
  const frame = { url: options.url ?? OK_FRAME, processId: 1, routingId: 0, detached: false, isDestroyed: () => false };
  const otherFrame = { ...frame, routingId: 9 };
  const sender = Object.assign(new EventEmitter(), {
    id: 1,
    mainFrame: options.mainFrame === false ? otherFrame : frame,
    session: defaultSession,
    getType: () => "window",
    isDestroyed: () => false,
  });
  appWindows.push({ isDestroyed: () => false, webContents: sender });
  return { sender, senderFrame: frame };
}

function invoke(channel: string, event: unknown, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for: ${channel}`);
  return Promise.resolve(handler(event, ...args));
}

type ListResult = {
  ok: boolean;
  error?: string;
  truncated?: boolean;
  hidden?: number;
  entries?: Array<{ name: string; path: string; type: string; outside?: boolean; size: number; mtimeMs: number; birthtimeMs: number }>;
};

const openPath = (payload: unknown, event: unknown = frameEvent()) =>
  invoke(CHANNELS.workspace.openPath, event, payload) as Promise<{ ok: boolean; error?: string }>;

let root: string;
let outside: string;
// File symlinks need a privilege Windows grants only in developer mode; tests that rely on them skip without it.
let fileLinks = true;
function linkFile(target: string, path: string): void {
  if (!fileLinks) return;
  try {
    symlinkSync(target, path, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    fileLinks = false;
  }
}
const needsFileLinks = (skip: (note?: string) => void): void => { if (!fileLinks) skip("file symlinks need a privilege this host lacks"); };

const listDir = (dir: string) => invoke(CHANNELS.workspace.listDir, frameEvent(), dir) as Promise<ListResult>;
const listedNames = (res: ListResult) => (res.entries ?? []).map((entry) => entry.name).sort();
const directoryLink = process.platform === "win32" ? "junction" : "dir";
function retarget(link: string, target: string): void {
  unlinkSync(link);
  symlinkSync(target, link, directoryLink);
}
type TestFinished = (fn: () => void) => void;
// Host resources are process-wide and cannot be unset; later tests see a location that holds nothing.
function useHostResources(resourcePath: string, onTestFinished: TestFinished): void {
  configureHostResources({ resourcePath, isPackaged: true });
  onTestFinished(() => configureHostResources({ resourcePath: join(root, "no-host-resources"), isPackaged: true }));
}
// Runs `change` once the listing of `dir` has classified its first `rows` entries in name order. The returned check rethrows
// a failed `change`, which the listing would otherwise absorb.
function changeDuringListing(dir: string, rows: number, change: () => void, onTestFinished: TestFinished): () => boolean {
  const readdir = fsModule.promises.readdir.bind(fsModule.promises) as (path: string, options: { withFileTypes: true }) => Promise<Dirent[]>;
  let changed = false;
  let failure: { error: unknown } | undefined;
  const spy = vi.spyOn(fsModule.promises, "readdir").mockImplementation((async (path: string, options: { withFileTypes: true }) => {
    const entries = await readdir(path, options);
    if (path !== dir || changed) return entries;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const entry = entries[rows - 1];
    if (entry === undefined) return entries;
    const isFile = entry.isFile.bind(entry);
    entry.isFile = () => {
      if (!changed) {
        changed = true;
        try {
          change();
        } catch (error) {
          failure = { error };
        }
      }
      return isFile();
    };
    return entries;
  }) as never);
  onTestFinished(() => spy.mockRestore());
  return () => {
    if (failure !== undefined) throw failure.error;
    return changed;
  };
}
// After the first `rows` entries, models sibling writes that move `bumped`'s change time, and runs `change` right after the
// row's first read of `watched`, between two policy-root lookups of that row. The modeled change time moves again then.
// The returned check rethrows a failed `change`, which the policy read that ran it would otherwise swallow.
function changeWithinRow(dir: string, rows: number, bumped: string, watched: string, change: () => void, onTestFinished: TestFinished): () => boolean {
  const armed = changeDuringListing(dir, rows, () => {}, onTestFinished);
  const at = (path: unknown, expected: string) => typeof path === "string" && relative(path, expected) === "";
  let changed = false;
  let failure: { error: unknown } | undefined;
  const statPath = fsModule.lstatSync;
  const lstat = vi.spyOn(fsModule, "lstatSync").mockImplementation((...args) => {
    const stat = statPath(...args);
    if (armed() && at(args[0], bumped) && stat && "ctimeNs" in stat) stat.ctimeNs += changed ? 2n : 1n;
    if (armed() && !changed && at(args[0], watched)) {
      changed = true;
      try {
        change();
      } catch (error) {
        failure = { error };
      }
    }
    return stat;
  });
  syncBuiltinESMExports();
  onTestFinished(() => {
    lstat.mockRestore();
    syncBuiltinESMExports();
  });
  return () => {
    if (failure !== undefined) throw failure.error;
    return changed;
  };
}

it.skipIf(process.platform === "win32")("yields between POSIX folder row policy checks", async ({ onTestFinished }) => {
  const dir = join(root, "row-policy-order");
  mkdirSync(dir);
  writeFileSync(join(dir, "first.txt"), "first");
  const second = join(dir, "second.pem");
  writeFileSync(second, "ordinary text");
  const stopInspecting = allowKeyMaterialInspectionUnder(() => [dir]);
  onTestFinished(stopInspecting);
  const changed = changeDuringListing(dir, 1, () => {
    queueMicrotask(() => writeFileSync(second, "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----\n"));
  }, onTestFinished);

  const result = await listDir(dir);
  expect(changed()).toBe(true);
  expect(result).toMatchObject({ ok: true, hidden: 1 });
  expect(listedNames(result)).toEqual(["first.txt"]);
});

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ave-folder-view-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "ave-folder-view-outside-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "index.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "notes.md"), "# Notes\n");
  writeFileSync(join(root, "settlement.sqlite"), Buffer.from([0x53, 0x51, 0x4c, 0x00]));
  writeFileSync(join(root, "deploy.sh"), "#!/bin/sh\necho hi\n");
  writeFileSync(join(outside, "secret.txt"), "outside\n");
  writeFileSync(join(outside, "run.sh"), "#!/bin/sh\n");
  symlinkSync(outside, join(root, "shared-config"), process.platform === "win32" ? "junction" : "dir");
  linkFile(join(outside, "secret.txt"), join(root, "escape.txt"));
  linkFile(join(root, "src", "notes.md"), join(root, "inside-link.md"));
  linkFile(join(root, "src", "index.ts"), join(root, "innocent.sh"));
  linkFile(join(outside, "run.sh"), join(root, "looks-fine.txt"));
  additionalDirectories.value = [root];
  registerWorkspaceHandlers(deps);
});

afterAll(async () => {
  await cleanupTmpDir(root);
  await cleanupTmpDir(outside);
});

beforeEach(() => {
  appWindows.length = 0;
  openPathMock.mockClear();
  openPathMock.mockResolvedValue("");
  editorCommand.value = "";
});

describe("workspace.searchFiles in one folder", () => {
  type SearchResult = { ok: boolean; error?: string; matches?: Array<{ path: string; relativePath: string; root: string }> };
  const search = (query: unknown, options?: unknown) => (options === undefined
    ? invoke(CHANNELS.workspace.searchFiles, frameEvent(), query)
    : invoke(CHANNELS.workspace.searchFiles, frameEvent(), query, options)) as Promise<SearchResult>;

  it("searches the named folder of a registered root by file name", async () => {
    const res = await search("notes", { folder: join(root, "src") });
    expect(res.ok).toBe(true);
    expect(res.matches).toEqual([expect.objectContaining({ path: join(root, "src", "notes.md"), relativePath: "notes.md", root })]);
    // "src" is in every path under the folder but in no file name.
    expect((await search("src", { folder: join(root, "src") })).matches).toEqual([]);
  });

  it("refuses a folder outside every registered root, a relative folder and a malformed option", async () => {
    expect(await search("secret", { folder: outside })).toEqual({ ok: false, error: "folder-not-allowed" });
    expect(await search("notes", { folder: "src" })).toEqual({ ok: false, error: "invalid-query" });
    expect(await search("notes", { folder: 7 })).toEqual({ ok: false, error: "invalid-query" });
    expect(await search("notes", "src")).toEqual({ ok: false, error: "invalid-query" });
    expect(await search("notes", {})).toEqual({ ok: false, error: "invalid-query" });
    expect(await search("notes", { box: 7 })).toEqual({ ok: false, error: "invalid-query" });
    expect(await search("notes", { box: "a" })).toMatchObject({ ok: true });
  });
});

describe("workspace.listDir folder-view entries", () => {
  it("sorts before it caps, so a folder past the first 1,000 names is still listed, and counts what the cap left out", async ({ onTestFinished }) => {
    const many = mkdtempSync(join(root, "sort-cap-"));
    onTestFinished(() => rmSync(many, { recursive: true, force: true }));
    for (let i = 0; i < 1_100; i += 1) writeFileSync(join(many, `f${String(i).padStart(4, "0")}.txt`), "x");
    mkdirSync(join(many, "zz-folder"));
    const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), many)) as ListResult & { omitted?: number };
    expect(res.ok).toBe(true);
    expect(res.entries).toHaveLength(1_000);
    expect(res.entries?.[0]).toMatchObject({ name: "zz-folder", type: "directory" });
    expect(res.entries?.[1]?.name).toBe("f0000.txt");
    expect(res.entries?.[999]?.name).toBe("f0998.txt");
    expect(res.truncated).toBe(true);
    expect(res.omitted).toBe(101);
  });

  it("does not resolve every policy root again for each listed entry", async ({ onTestFinished }) => {
    const scratch = mkdtempSync(join(root, "sibling-cost-"));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const dir = join(scratch, "list");
    const home = join(scratch, "isolated-home");
    mkdirSync(dir);
    mkdirSync(home);
    vi.stubEnv("AVE_HOME", home);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    mkdirSync(join(scratch, "resources", "skill-scripts"), { recursive: true });
    useHostResources(join(scratch, "resources"), onTestFinished);
    writeFileSync(join(dir, "first.txt"), "");
    const realpath = vi.spyOn(fsModule.realpathSync, "native");
    const rows: Array<{ name: string; realpaths: number; lstats: number }> = [];
    // Record where a path's own change time moved during a listing, so a red count names its cause.
    const ctimes = new Map<string, bigint>();
    const moved = new Map<string, string>();
    const statPath = fsModule.lstatSync;
    const runTemp = dirname(root);
    const runTempStat = statPath(runTemp, { bigint: true });
    const lstat = vi.spyOn(fsModule, "lstatSync").mockImplementation((...args) => {
      const stat = statPath(...args);
      if (typeof args[0] !== "string" || !stat || !("ctimeNs" in stat)) return stat;
      // Other workers create temp folders between lookups in one row. Stabilize only the shared
      // directory's timestamp while its identity holds. The project and all its children stay live.
      if (args[0] === runTemp && stat.dev === runTempStat.dev && stat.ino === runTempStat.ino
        && stat.mode === runTempStat.mode && stat.birthtimeNs === runTempStat.birthtimeNs) {
        stat.ctimeNs = runTempStat.ctimeNs;
      }
      const first = ctimes.get(args[0]);
      if (first === undefined) ctimes.set(args[0], stat.ctimeNs);
      else if (first !== stat.ctimeNs && !moved.has(args[0])) moved.set(args[0], rows.at(-1)?.name ?? "the listing setup");
      // Model sibling writes to the common ancestor while the listing yields between rows.
      if (args[0] === scratch) stat.ctimeNs += BigInt(rows.length);
      return stat;
    });
    syncBuiltinESMExports();
    onTestFinished(() => {
      realpath.mockRestore();
      lstat.mockRestore();
      syncBuiltinESMExports();
    });

    const readdir = fsModule.promises.readdir.bind(fsModule.promises) as (path: string, options: { withFileTypes: true }) => Promise<Dirent[]>;
    const readEntries = vi.spyOn(fsModule.promises, "readdir").mockImplementation((async (path: string, options: { withFileTypes: true }) => {
      const entries = await readdir(path, options);
      if (path !== dir) return entries;
      for (const entry of entries) {
        const isSymbolicLink = entry.isSymbolicLink.bind(entry);
        entry.isSymbolicLink = () => {
          // The handler tests the link bit before classifying each row and can test it again for the same row.
          if (rows.at(-1)?.name !== entry.name) {
            rows.push({ name: entry.name, realpaths: realpath.mock.calls.length, lstats: lstat.mock.calls.length });
          }
          return isSymbolicLink();
        };
      }
      return entries;
    }) as never);
    onTestFinished(() => readEntries.mockRestore());

    const policyPrefix = `${home.replaceAll("\\", "/").toLowerCase()}/`;
    const isPolicyRoot = ([path]: [unknown, ...unknown[]]) => String(path).replaceAll("\\", "/").toLowerCase().startsWith(policyPrefix);
    const resolutions = async (entries: number) => {
      realpath.mockClear();
      lstat.mockClear();
      rows.length = 0;
      ctimes.clear();
      moved.clear();
      expect((await listDir(dir)).entries).toHaveLength(entries);
      expect(rows).toHaveLength(entries);
      return realpath.mock.calls.length;
    };
    // Warm process-wide caches before comparing two requests.
    await resolutions(1);
    const one = await resolutions(1);
    for (let i = 1; i < 33; i += 1) writeFileSync(join(dir, `sibling-${i}.txt`), "");
    const many = await resolutions(33);
    const perEntry = (many - one) / 32;
    const perRow = rows.map((row, index) => ({
      name: row.name,
      realpaths: realpath.mock.calls.slice(row.realpaths, rows[index + 1]?.realpaths),
      lstats: lstat.mock.calls.slice(row.lstats, rows[index + 1]?.lstats),
    }));
    const [ancestor] = [...moved].sort(([a], [b]) => a.split(sep).length - b.split(sep).length);
    const cause = ancestor === undefined ? "no unmodeled change" : `${ancestor[0]} changed in ${ancestor[1]}`;
    const costs = perRow.map(({ realpaths, lstats }) => `${realpaths.length}/${lstats.length}`).join(" ");
    const diagnosis = `${cause}; realpaths/lstats per row: ${costs}`;
    // An entry may pay a few checks of its own (about 8 here); resolving the policy roots again costs over a hundred.
    expect(perEntry, diagnosis).toBeLessThanOrEqual(20);
    // Include cold resolutions and witness seeding in the row budgets.
    const later: number[] = [];
    for (const [index, { name, realpaths, lstats }] of perRow.entries()) {
      expect(realpaths.filter(isPolicyRoot).length, `${name} policy-root realpaths`).toBeLessThanOrEqual(64);
      expect(lstats.filter(isPolicyRoot).length, `${name} policy-root lstats`).toBeLessThanOrEqual(192);
      if (index >= 2) later.push(lstats.length);
    }
    // Later rows reread each changed route in full, about 40 lstats per component of the scratch path (477 at ten). The
    // median skips a row that seeds again because a temp ancestor changed while the previous row seeded.
    const depth = scratch.split(sep).length;
    later.sort((a, b) => a - b);
    expect(later[later.length >> 1], `median lstats after seeding, ${depth}-component scratch path; ${diagnosis}`).toBeLessThanOrEqual(50 * depth + 100);
  });

  it("hides a folder that becomes the host's script resources partway through a listing", async ({ onTestFinished }) => {
    const scratch = mkdtempSync(join(root, "script-retarget-"));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const dir = join(scratch, "list");
    const departed = join(scratch, "departed");
    const target = join(dir, "d-next-scripts");
    for (const path of [dir, departed, target, join(scratch, "resources")]) mkdirSync(path);
    for (const name of ["a-1.txt", "a-2.txt", "a-3.txt"]) writeFileSync(join(dir, name), "");
    const scripts = join(scratch, "resources", "skill-scripts");
    symlinkSync(departed, scripts, directoryLink);
    useHostResources(join(scratch, "resources"), onTestFinished);
    // Matchers that outlive one lookup, used before the change.
    const toolPolicy = fileAccessPolicy.createFilePathPolicy("write");
    const evidence = createPermissionPathEvidence(dir);
    const secretFor = (path: string) => evidence({ lexical: path, canonical: path, effect: "write" }).secret;
    expect(toolPolicy.sensitive(departed)).toBe("host-script-resources");
    expect(secretFor(departed)).toBe("host-script-resources");
    expect(isSensitivePath(target, "write", "person")).toBeNull();
    // Later rows reuse what the first rows resolved.
    const changed = changeDuringListing(dir, 3, () => retarget(scripts, target), onTestFinished);
    const res = await listDir(dir);
    expect(changed()).toBe(true);
    expect(isSensitivePath(target, "write", "person")).toBe("host-script-resources");
    expect({ ok: res.ok, listed: listedNames(res), hidden: res.hidden, tool: toolPolicy.sensitive(target), evidence: secretFor(target) })
      .toEqual({ ok: true, listed: ["a-1.txt", "a-2.txt", "a-3.txt"], hidden: 1, tool: "host-script-resources", evidence: "host-script-resources" });
  });

  it("hides a folder that becomes a relocated Ave home location partway through a listing", async ({ onTestFinished }) => {
    const scratch = mkdtempSync(join(root, "home-retarget-"));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const dir = join(scratch, "list");
    const home = join(scratch, "home");
    const departed = join(scratch, "departed");
    const target = join(dir, "d-next-certs");
    for (const path of [dir, home, departed, target]) mkdirSync(path);
    for (const name of ["a-1.txt", "a-2.txt", "a-3.txt"]) writeFileSync(join(dir, name), "");
    const certs = join(home, "certs");
    symlinkSync(departed, certs, directoryLink);
    vi.stubEnv("AVE_HOME", home);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    expect(isSensitivePath(departed, "write", "person")).toBe("ave-home:certs");
    expect(isSensitivePath(target, "write", "person")).toBeNull();
    const changed = changeDuringListing(dir, 3, () => retarget(certs, target), onTestFinished);
    const res = await listDir(dir);
    expect(changed()).toBe(true);
    expect(isSensitivePath(target, "write", "person")).toBe("ave-home:certs");
    expect({ ok: res.ok, listed: listedNames(res), hidden: res.hidden }).toEqual({ ok: true, listed: ["a-1.txt", "a-2.txt", "a-3.txt"], hidden: 1 });
  });

  // Each row looks up `packages/ledger.json` just before `packages/mcp-installs.json`; the third row reuses the second's witnesses.
  async function listWhilePackagesBecomesLink(bumped: "home" | "scratch", name: "ledger.json" | "mcp-installs.json", onTestFinished: TestFinished): Promise<void> {
    const scratch = mkdtempSync(join(root, "row-route-"));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const dir = join(scratch, "list");
    const home = join(scratch, "home");
    for (const path of [dir, home]) mkdirSync(path);
    for (const entry of ["a-1.txt", "a-2.txt", name]) writeFileSync(join(dir, entry), "");
    vi.stubEnv("AVE_HOME", home);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const target = join(dir, name);
    const packages = join(home, "packages");
    expect(isSensitivePath(target, "write", "person")).toBeNull();
    const changed = changeWithinRow(dir, 2, bumped === "home" ? home : scratch, packages, () => symlinkSync(dir, packages, directoryLink), onTestFinished);
    const res = await listDir(dir);
    expect(changed()).toBe(true);
    expect(isSensitivePath(target, "write", "person")).toBe(`ave-home:packages/${name}`);
    expect({ ok: res.ok, listed: listedNames(res), hidden: res.hidden }).toEqual({ ok: true, listed: ["a-1.txt", "a-2.txt"], hidden: 1 });
  }

  it("hides an entry that a missing Ave home component starts routing to within one row", async ({ onTestFinished }) => {
    // The home's own change time moved, so confirming the home's spelling says nothing about its missing child.
    await listWhilePackagesBecomesLink("home", "mcp-installs.json", onTestFinished);
  });

  it("hides that entry within one row when a common ancestor's change time moved", async ({ onTestFinished }) => {
    // The resolution count regression's case: one recheck of the ancestor's child serves the row.
    await listWhilePackagesBecomesLink("scratch", "mcp-installs.json", onTestFinished);
  });

  it("hides the entry that the first lookup through a missing child of a changed Ave home routes to", async ({ onTestFinished }) => {
    // That lookup reads the child itself just before the child starts routing, so only refusing the home's own spelling sees it.
    await listWhilePackagesBecomesLink("home", "ledger.json", onTestFinished);
  });

  // The third row's `packages/ledger.json` lookup reads the home's missing `packages` first; `replace` runs right after.
  async function listWhileHomeIsReplaced(replace: (home: string, next: string) => void, onTestFinished: TestFinished): Promise<void> {
    const scratch = mkdtempSync(join(root, "row-home-"));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const dir = join(scratch, "list");
    const home = join(scratch, "home");
    const next = join(scratch, "next");
    for (const path of [dir, home, next]) mkdirSync(path);
    for (const name of ["a-1.txt", "a-2.txt", "mcp-installs.json"]) writeFileSync(join(dir, name), "");
    symlinkSync(dir, join(next, "packages"), directoryLink);
    vi.stubEnv("AVE_HOME", home);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const target = join(dir, "mcp-installs.json");
    expect(isSensitivePath(target, "write", "person")).toBeNull();
    const changed = changeWithinRow(dir, 2, scratch, join(home, "packages"), () => replace(home, next), onTestFinished);
    const res = await listDir(dir);
    expect(changed()).toBe(true);
    expect(isSensitivePath(target, "write", "person")).toBe("ave-home:packages/mcp-installs.json");
    expect({ ok: res.ok, listed: listedNames(res), hidden: res.hidden }).toEqual({ ok: true, listed: ["a-1.txt", "a-2.txt"], hidden: 1 });
  }

  it("hides an entry that the Ave home routes to once it becomes a link within one row", async ({ onTestFinished }) => {
    await listWhileHomeIsReplaced((home, next) => {
      rmdirSync(home);
      symlinkSync(next, home, directoryLink);
    }, onTestFinished);
  });

  it("hides an entry that the Ave home routes to once another directory is renamed into its place within one row", async ({ onTestFinished }) => {
    await listWhileHomeIsReplaced((home, next) => {
      renameSync(home, `${home}-old`);
      renameSync(next, home);
    }, onTestFinished);
  });

  it("refuses an Ave home that another directory is renamed into before confirming any spelling below it", async ({ onTestFinished }) => {
    // Live resolution gives the same entries, so only the realpath of the home's child shows that its identity was checked.
    // POSIX limit: if a change to the shared /tmp stops the second row from seeding, this passes without reaching that check.
    const scratch = mkdtempSync(join(root, "row-identity-"));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const dir = join(scratch, "list");
    const home = join(scratch, "home");
    const next = join(scratch, "next");
    const packages = join(home, "packages");
    for (const path of [dir, packages, join(next, "packages")]) mkdirSync(path, { recursive: true });
    for (const name of ["a-1.txt", "a-2.txt", "a-3.txt"]) writeFileSync(join(dir, name), "");
    // Both package records exist after the rename, so live resolution of their roots never walks up through `packages`.
    for (const name of ["ledger.json", "mcp-installs.json"]) writeFileSync(join(next, "packages", name), "");
    vi.stubEnv("AVE_HOME", home);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const realpath = vi.spyOn(fsModule.realpathSync, "native");
    onTestFinished(() => realpath.mockRestore());
    let replaced = Number.POSITIVE_INFINITY;
    const changed = changeWithinRow(dir, 2, scratch, join(packages, "ledger.json"), () => {
      replaced = realpath.mock.calls.length;
      renameSync(home, `${home}-old`);
      renameSync(next, home);
    }, onTestFinished);
    const res = await listDir(dir);
    const spellings = realpath.mock.calls.slice(replaced).filter(([path]) => relative(String(path), packages) === "").length;
    expect(changed()).toBe(true);
    expect({ ok: res.ok, listed: listedNames(res), hidden: res.hidden }).toEqual({ ok: true, listed: ["a-1.txt", "a-2.txt", "a-3.txt"], hidden: 0 });
    expect(spellings).toBe(0);
  });

  it("confirms a changed ancestor's child again when the ancestor's change time moves between two lookups of one row", async ({ onTestFinished }) => {
    // No route changes, so only the realpath of the ancestor's child shows that the earlier confirmation was not reused.
    // POSIX limit: if the shared /tmp changes while a row seeds, live walk-ups also realpath the home and can hide a reuse.
    const scratch = mkdtempSync(join(root, "row-spelling-"));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const dir = join(scratch, "list");
    const home = join(scratch, "home");
    for (const path of [dir, home]) mkdirSync(path);
    for (const name of ["a-1.txt", "a-2.txt", "a-3.txt"]) writeFileSync(join(dir, name), "");
    vi.stubEnv("AVE_HOME", home);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const realpath = vi.spyOn(fsModule.realpathSync, "native");
    onTestFinished(() => realpath.mockRestore());
    let moved = Number.POSITIVE_INFINITY;
    const changed = changeWithinRow(dir, 2, scratch, join(home, "packages"), () => { moved = realpath.mock.calls.length; }, onTestFinished);
    const res = await listDir(dir);
    const confirmations = realpath.mock.calls.slice(moved).filter(([path]) => relative(String(path), home) === "").length;
    expect(changed()).toBe(true);
    expect(confirmations).toBeGreaterThan(0);
    expect({ ok: res.ok, listed: listedNames(res), hidden: res.hidden }).toEqual({ ok: true, listed: ["a-1.txt", "a-2.txt", "a-3.txt"], hidden: 0 });
  });

  it("hides exactly the entries a separate sensitivity check of each one hides", async ({ onTestFinished }) => {
    const scratch = mkdtempSync(join(root, "mixed-"));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const dir = join(scratch, "list");
    const home = join(scratch, "home");
    mkdirSync(dir);
    mkdirSync(home);
    const file = (name: string, data: string | Buffer = "") => {
      writeFileSync(join(dir, name), data);
      return join(dir, name);
    };
    for (const name of ["skill-scripts", ".SSH", "relocated-certs", "plain-folder"]) mkdirSync(join(dir, name));
    symlinkSync(join(dir, "relocated-certs"), join(home, "certs"), directoryLink);
    symlinkSync(join(dir, ".SSH"), join(dir, "innocent-link"), directoryLink);
    symlinkSync(join(dir, "plain-folder"), join(dir, ".AWS"), directoryLink);
    file(".env", "SECRET=1\n");
    file(".ENV.Production");
    file(".env.example");
    file("ordinary.txt");
    file("meeting.KEY", "no key");
    // The header is written in two parts so no scanner takes this test file for key material.
    file("private.pem", "-----BEGIN PRIVATE" + " KEY-----\nFIXTURE\n");
    file("long.pem", Buffer.alloc(KEY_MATERIAL_SCAN_BYTES + 1, "x"));
    const settingsOff = protectRuntimeSettingsPath(file("runtime-preferences.conf"));
    onTestFinished(settingsOff);
    const grantOff = allowKeyMaterialInspectionUnder(() => [dir]);
    onTestFinished(grantOff);
    vi.stubEnv("AVE_HOME", home);
    vi.stubEnv("AVE_SECRET_KEY_FILE", file("runtime-data.bin"));
    onTestFinished(() => { vi.unstubAllEnvs(); });
    useHostResources(dir, onTestFinished);
    const res = await listDir(dir);
    const decisions = Object.fromEntries((await fsModule.promises.readdir(dir)).map((name) =>
      [name, isSensitivePath(join(dir, name), "write", "person")]));
    // Names differing only in case match where the platform folds case.
    const folded = process.platform === "win32" || process.platform === "darwin";
    expect(decisions).toEqual({
      ".AWS": folded ? "**/.aws/**" : null, ".env": "**/.env", ".env.example": null,
      ".ENV.Production": folded ? "**/.env.*" : null, ".SSH": folded ? "**/.ssh/**" : null,
      "innocent-link": null, "long.pem": null, "meeting.KEY": null, "ordinary.txt": null, "plain-folder": null,
      "private.pem": "**/*.pem", "relocated-certs": "ave-home:certs", "runtime-data.bin": "runtime-secret-key",
      "runtime-preferences.conf": "runtime-settings-file", "skill-scripts": "host-script-resources",
    });
    expect(res.ok).toBe(true);
    expect(listedNames(res)).toEqual(Object.keys(decisions).filter((name) => decisions[name] === null).sort());
    expect(res.hidden).toBe(Object.values(decisions).filter((reason) => reason !== null).length);
  });

  it("reports nothing omitted for a folder under the cap", async () => {
    const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), join(root, "src"))) as ListResult & { omitted?: number };
    expect(res.truncated).toBe(false);
    expect(res.omitted).toBe(0);
  });

  it("adds size, modified and created times from one lstat per entry", async () => {
    const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), root)) as ListResult;
    expect(res.ok).toBe(true);
    const file = res.entries?.find((entry) => entry.name === "settlement.sqlite");
    expect(file).toMatchObject({ type: "file", size: 4 });
    expect(file!.mtimeMs).toBeGreaterThan(0);
    expect(file!.birthtimeMs).toBeGreaterThanOrEqual(0);
    expect(res.hidden).toBe(0);
  });

  it.runIf(process.platform === "win32")("uses the checked directory and root for link containment", async () => {
    const link = join(root, "inside-directory");
    symlinkSync(join(root, "src"), link, "junction");
    const realpath = vi.spyOn(fsModule.promises, "realpath").mockRejectedValue(new Error("Unexpected second path resolution"));
    try {
      const result = await listDir(root);
      expect(result.entries?.find((entry) => entry.name === "inside-directory")).toMatchObject({ type: "link", outside: false });
      expect(realpath).not.toHaveBeenCalled();
    } finally {
      realpath.mockRestore();
      unlinkSync(link);
    }
  });

  it("reports a link as a link with an outside flag and never follows it", async ({ skip }) => {
    needsFileLinks(skip);
    const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), root)) as ListResult;
    const shared = res.entries?.find((entry) => entry.name === "shared-config");
    const escape = res.entries?.find((entry) => entry.name === "escape.txt");
    const inside = res.entries?.find((entry) => entry.name === "inside-link.md");
    expect(shared).toMatchObject({ type: "link", outside: true, path: join(root, "shared-config") });
    expect(escape).toMatchObject({ type: "link", outside: true, path: join(root, "escape.txt") });
    expect(inside).toMatchObject({ type: "link", outside: false });
    // The link's target never crosses IPC.
    expect(JSON.stringify(res)).not.toContain(outside);
  });

  it("counts hidden sensitive entries so the empty copy can say whether any were hidden", async () => {
    const dir = join(root, "hidden-only");
    mkdirSync(dir);
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
    try {
      const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), dir)) as ListResult;
      expect(res).toMatchObject({ ok: true, entries: [], hidden: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hides a key-extension file only when it holds a private key", async () => {
    const dir = join(root, "key-files");
    mkdirSync(dir);
    // The header is written in two parts so no scanner takes this test file for key material.
    writeFileSync(join(dir, "tls.key"), "-----BEGIN PRIVATE" + " KEY-----\nFIXTURE\n");
    writeFileSync(join(dir, "server.pem"), "-----BEGIN RSA PRIVATE" + " KEY-----\nFIXTURE\n");
    writeFileSync(join(dir, "Quarterly review.key"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]));
    mkdirSync(join(dir, "Roadmap.key"));
    writeFileSync(join(dir, "chain.pem"), "-----BEGIN CERTIFICATE-----\nFIXTURE\n-----END CERTIFICATE-----\n");
    // Longer than what is read: a presentation archive nobody could show harmless, and a key whose header is in the part
    // that was read.
    const window = 1024 * 1024;
    writeFileSync(join(dir, "Big deck.key"), Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(window * 2, "s")]));
    writeFileSync(join(dir, "big.key"), Buffer.concat([Buffer.from("-----BEGIN PRIVATE" + " KEY-----\nFIXTURE\n"), Buffer.alloc(window * 2, "x")]));
    try {
      const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), dir)) as ListResult;
      expect(res.ok).toBe(true);
      // Only a confirmed key is hidden; the large deck stays the person's to see.
      expect(res.entries?.map((entry) => entry.name).sort()).toEqual(["Big deck.key", "Quarterly review.key", "Roadmap.key", "chain.pem"]);
      expect(res.hidden).toBe(3);
      // An agent read of the large deck still asks: what was not read is not taken for harmless.
      expect(fileAccessPolicy.sensitiveFilePattern(join(dir, "Big deck.key"), "read")).toBe("**/*.key");
      expect(fileAccessPolicy.sensitiveFilePattern(join(dir, "Quarterly review.key"), "read")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes each stored entry name unchanged to key inspection", async () => {
    const dir = join(root, "stored-key-names");
    mkdirSync(dir);
    for (const name of ["Cafe\u0301.key", "\u212A.key", "MiXeD.key"]) {
      writeFileSync(join(dir, name), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    }
    const storedNames = await fsModule.promises.readdir(dir);
    // Protected from writes only, so it is hidden only while the listing applies the write policy.
    writeFileSync(join(dir, "runtime-preferences.conf"), "");
    const settingsOff = protectRuntimeSettingsPath(join(dir, "runtime-preferences.conf"));
    const opened = vi.spyOn(fsModule, "openSync");
    syncBuiltinESMExports();
    try {
      const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), dir)) as ListResult;
      expect(res).toMatchObject({ ok: true, hidden: 1 });
      expect(res.entries?.map((entry) => entry.name).sort()).toEqual(storedNames.sort());
      const inspectedPaths = opened.mock.calls
        .map(([path]) => path)
        .filter((path): path is string => typeof path === "string" && dirname(path) === dir);
      expect(inspectedPaths.sort()).toEqual(storedNames.map((name) => join(dir, name)).sort());
    } finally {
      settingsOff();
      opened.mockRestore();
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hides a sensitive name that is a link, and counts it", async ({ skip }) => {
    needsFileLinks(skip);
    const dir = join(root, "linked-secret");
    mkdirSync(dir);
    writeFileSync(join(dir, "plain.txt"), "x");
    linkFile("plain.txt", join(dir, ".env"));
    try {
      const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), dir)) as ListResult;
      expect(res.ok).toBe(true);
      expect(res.entries?.map((entry) => entry.name)).toEqual(["plain.txt"]);
      expect(res.hidden).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["EACCES", "EPERM"])("maps %s to permission-denied", async (code) => {
    const locked = join(root, "keys");
    mkdirSync(locked);
    // Simulated so the case also runs as root and on Windows, where chmod 000 does not lock a folder.
    const spy = vi.spyOn(fsModule.promises, "readdir").mockRejectedValueOnce(Object.assign(new Error(code), { code }));
    try {
      const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), locked)) as ListResult;
      expect(res).toMatchObject({ ok: false, error: "permission-denied" });
    } finally {
      spy.mockRestore();
      rmSync(locked, { recursive: true, force: true });
    }
  });

  it("maps a folder that vanished to not-found", async () => {
    const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), join(root, "gone"))) as ListResult;
    expect(res).toMatchObject({ ok: false, error: "not-found" });
  });

  it("sets truncated at the 1,001st entry", async ({ onTestFinished }) => {
    const many = mkdtempSync(join(root, "truncation-"));
    onTestFinished(() => rmSync(many, { recursive: true, force: true }));
    for (let i = 0; i < 1_001; i += 1) writeFileSync(join(many, `f${i}.txt`), "");
    const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), many)) as ListResult;
    expect(res.ok).toBe(true);
    expect(res.entries).toHaveLength(1_000);
    expect(res.truncated).toBe(true);
  });
});

describe("workspace.openPath", () => {
  it("opens a regular in-project file with the default app and logs the outcome without paths", async () => {
    const target = join(root, "settlement.sqlite");
    expect(await openPath({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: true });
    expect(openPathMock).toHaveBeenCalledWith(target);
    const entry = permissionEvents().find((value) => value.event === "workspace_root_action" && value.channel === CHANNELS.workspace.openPath);
    expect(JSON.stringify(entry)).not.toContain(root);
    expect(entry).toMatchObject({ outcome: "ok" });
  });

  it("omits a UUID-shaped operation label containing PII from the audit event", async ({ onTestFinished }) => {
    const operationLabel = "aaaaaaaa-aaaa-4010-8123-4567bbbbbbbb";
    const sanitize = permissionLog.permissionLogId;
    const spy = vi.spyOn(permissionLog, "permissionLogId").mockImplementation((value, ...options) =>
      sanitize(value === "workspace-open-path" ? operationLabel : value, ...options),
    );
    onTestFinished(() => spy.mockRestore());

    const target = join(root, "settlement.sqlite");
    expect(await openPath({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: true });
    const entry = permissionEvents().find((value) => value.event === "workspace_root_action" && value.channel === CHANNELS.workspace.openPath);
    expect(entry).toMatchObject({ outcome: "ok" });
    expect(entry?.sessionId).toBeUndefined();
    expect(spy).toHaveBeenCalledWith("workspace-open-path", "token");
  });

  it("opens a large presentation document for the person and refuses a confirmed key", async () => {
    const window = 1024 * 1024;
    const deck = join(root, "Big deck.key");
    const key = join(root, "big.key");
    writeFileSync(deck, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(window * 2, "s")]));
    writeFileSync(key, Buffer.concat([Buffer.from("-----BEGIN PRIVATE" + " KEY-----\nFIXTURE\n"), Buffer.alloc(window * 2, "x")]));
    try {
      expect(await openPath({ projectRoot: root, path: deck, intent: GESTURE })).toEqual({ ok: true });
      expect(openPathMock).toHaveBeenCalledWith(deck);
      expect(await openPath({ projectRoot: root, path: key, intent: GESTURE })).toEqual({ ok: false, error: "sensitive-path" });
      expect(openPathMock).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(deck, { force: true });
      rmSync(key, { force: true });
    }
  });

  it("follows an in-project link to an in-project file", async ({ skip }) => {
    needsFileLinks(skip);
    expect(await openPath({ projectRoot: root, path: join(root, "inside-link.md"), intent: GESTURE })).toEqual({ ok: true });
    expect(openPathMock).toHaveBeenCalledWith(join(root, "src", "notes.md"));
  });

  it("refuses a call without a user gesture", async () => {
    const target = join(root, "settlement.sqlite");
    expect(await openPath({ projectRoot: root, path: target, intent: { inputOrigin: "user-keyboard", userActivation: false } }))
      .toEqual({ ok: false, error: "user-keyboard-required" });
    expect(await openPath({ projectRoot: root, path: target })).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(openPathMock).not.toHaveBeenCalled();
  });

  it("refuses a sender that is not an app window's main frame", async () => {
    const payload = { projectRoot: root, path: join(root, "settlement.sqlite"), intent: GESTURE };
    expect(await openPath(payload, frameEvent({ mainFrame: false }))).toEqual({ ok: false, error: "unauthorized" });
    expect(await openPath(payload, frameEvent({ url: "https://evil.example.com/" }))).toEqual({ ok: false, error: "unauthorized" });
    const detached = frameEvent();
    appWindows.length = 0;
    expect(await openPath(payload, detached)).toEqual({ ok: false, error: "unauthorized" });
    expect(openPathMock).not.toHaveBeenCalled();
  });

  it("refuses a project root that is not registered", async () => {
    expect(await openPath({ projectRoot: outside, path: join(outside, "secret.txt"), intent: GESTURE }))
      .toEqual({ ok: false, error: "root-not-registered" });
    expect(openPathMock).not.toHaveBeenCalled();
  });

  it("refuses path traversal out of the project", async () => {
    // Spelled with its `..` segments: `join` would fold them away.
    const traversal = [root, "src", "..", "..", outside.split(/[\\/]/).pop()!, "secret.txt"].join("/");
    expect(await openPath({ projectRoot: root, path: traversal, intent: GESTURE })).toEqual({ ok: false, error: "invalid-request" });
    expect(openPathMock).not.toHaveBeenCalled();
  });

  it("refuses an in-project link whose target escapes the project", async ({ skip }) => {
    needsFileLinks(skip);
    // The outside folder is readable scope here, so only the in-project check can refuse it.
    additionalDirectories.value = [root, outside];
    try {
      expect(await openPath({ projectRoot: root, path: join(root, "escape.txt"), intent: GESTURE }))
        .toEqual({ ok: false, error: "outside-project" });
    } finally {
      additionalDirectories.value = [root];
    }
    expect(openPathMock).not.toHaveBeenCalled();
  });

  it("judges the type on the requested spelling and on the link target", async ({ skip }) => {
    needsFileLinks(skip);
    expect(await openPath({ projectRoot: root, path: join(root, "deploy.sh"), intent: GESTURE }))
      .toEqual({ ok: false, error: "type-not-allowed" });
    expect(await openPath({ projectRoot: root, path: join(root, "innocent.sh"), intent: GESTURE }))
      .toEqual({ ok: false, error: "type-not-allowed" });
    additionalDirectories.value = [root, outside];
    try {
      expect(await openPath({ projectRoot: root, path: join(root, "looks-fine.txt"), intent: GESTURE }))
        .toEqual({ ok: false, error: "type-not-allowed" });
    } finally {
      additionalDirectories.value = [root];
    }
    expect(openPathMock).not.toHaveBeenCalled();
  });

  it("refuses a directory, including an .app bundle and one named like a document", async () => {
    mkdirSync(join(root, "Tool.app"), { recursive: true });
    mkdirSync(join(root, "bundle.zip"), { recursive: true });
    try {
      expect(await openPath({ projectRoot: root, path: join(root, "src"), intent: GESTURE }))
        .toEqual({ ok: false, error: "type-not-allowed" });
      expect(await openPath({ projectRoot: root, path: join(root, "bundle.zip"), intent: GESTURE }))
        .toEqual({ ok: false, error: "not-a-file" });
      expect(await openPath({ projectRoot: root, path: join(root, "Tool.app"), intent: GESTURE }))
        .toEqual({ ok: false, error: "type-not-allowed" });
    } finally {
      rmSync(join(root, "Tool.app"), { recursive: true, force: true });
      rmSync(join(root, "bundle.zip"), { recursive: true, force: true });
    }
    expect(openPathMock).not.toHaveBeenCalled();
  });

  it("refuses malformed payloads", async () => {
    expect(await openPath(null)).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(await openPath({ projectRoot: 3, path: join(root, "settlement.sqlite"), intent: GESTURE }))
      .toEqual({ ok: false, error: "invalid-request" });
    expect(await openPath({ projectRoot: root, path: "", intent: GESTURE })).toEqual({ ok: false, error: "invalid-request" });
    expect(await openPath({ projectRoot: root, path: "src/index.ts", intent: GESTURE })).toEqual({ ok: false, error: "invalid-request" });
  });

  it("refuses a file swapped for an outside link between the check and the open", async ({ skip }) => {
    needsFileLinks(skip);
    additionalDirectories.value = [root, outside];
    const swapped = join(root, "swap.txt");
    writeFileSync(swapped, "inside\n");
    const swap = () => {
      unlinkSync(swapped);
      symlinkSync(join(outside, "secret.txt"), swapped, "file");
    };
    const spy = process.platform === "win32"
      ? vi.spyOn(localFs, "stat").mockImplementationOnce(((stat) => (verdict) => {
        const result = stat(verdict);
        swap();
        return result;
      })(localFs.stat))
      : vi.spyOn(fsModule.promises, "stat").mockImplementationOnce(((stat) => async (...args) => {
        const result = await stat(...args);
        swap();
        return result;
      })(fsModule.promises.stat));
    try {
      const res = await openPath({ projectRoot: root, path: swapped, intent: GESTURE });
      expect(res.ok).toBe(false);
      expect(["changed", "outside-project"]).toContain(res.error);
      expect(openPathMock).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      additionalDirectories.value = [root];
      rmSync(swapped, { force: true });
    }
  });

  it.each(["openPath", "saveEdit"] as const)("%s: does nothing once the clicked page is gone after the first check", async (action) => {
    const target = join(root, "page-gone.txt");
    const text = "before\n";
    writeFileSync(target, text);
    const event = frameEvent();
    const leave = () => { event.senderFrame.detached = true; };
    const spy = process.platform === "win32"
      ? vi.spyOn(localFs, "stat").mockImplementationOnce(((stat) => (verdict) => { leave(); return stat(verdict); })(localFs.stat))
      : vi.spyOn(fsModule.promises, "stat").mockImplementationOnce(((stat) => async (...args) => { leave(); return stat(...args); })(fsModule.promises.stat));
    const request = { projectRoot: root, path: target, intent: GESTURE, baseHash: createHash("sha256").update(text).digest("hex"), text: "after\n" };
    try {
      expect(await invoke(CHANNELS.workspace[action], event, request)).toEqual({ ok: false, error: "unauthorized" });
      expect(event.senderFrame.detached).toBe(true);
      expect(openPathMock).not.toHaveBeenCalled();
      expect(readFileSync(target, "utf8")).toBe(text);
    } finally {
      spy.mockRestore();
      rmSync(target, { force: true });
    }
  });

  it("searches no folder outside the registered projects, even a readable one", async () => {
    const readable = vi.spyOn(readableFilePath, "assertReadableFilePath").mockReturnValueOnce({ ok: true, resolved: outside });
    try {
      expect(await invoke(CHANNELS.workspace.searchFiles, frameEvent(), "secret", { folder: outside })).toEqual({ ok: false, error: "folder-not-allowed" });
      expect(readable).toHaveBeenCalledOnce();
    } finally { readable.mockRestore(); }
  });

  it("reports the default app's failure without claiming success", async () => {
    openPathMock.mockResolvedValueOnce("No application knows how to open this file");
    expect(await openPath({ projectRoot: root, path: join(root, "settlement.sqlite"), intent: GESTURE }))
      .toEqual({ ok: false, error: "open-failed" });
  });

  // Only documents, media, plain data and zip reach the default app; everything else is refused, whatever the OS would do.
  it.each(["pdf", "png", "docx", "xlsx", "md", "csv", "json", "mp4", "zip", "sqlite"])("opens a .%s file", async (extension) => {
    const target = join(root, `sample.${extension}`);
    writeFileSync(target, "x", { mode: 0o644 });
    try {
      expect(await openPath({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: true });
      expect(openPathMock).toHaveBeenCalledWith(target);
    } finally {
      rmSync(target, { force: true });
    }
  });

  it.each([
    // Formats an earlier deny list named, and the ones review found it missed.
    "command", "webloc", "inetloc", "ftploc", "afploc", "mpkg", "lnk", "url", "js", "hta", "reg", "jar",
    "py", "pyw", "jnlp", "appinstaller", "diagcab", "library-ms", "search-ms", "searchConnector-ms", "ts", "html", "svg", "xml",
  ])("refuses to open a .%s file", async (extension) => {
    const target = join(root, `payload.${extension}`);
    writeFileSync(target, "x", { mode: 0o644 });
    try {
      expect(await openPath({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: false, error: "type-not-allowed" });
      expect(openPathMock).not.toHaveBeenCalled();
    } finally {
      rmSync(target, { force: true });
    }
  });

  it("refuses an extensionless file and judges a double extension by the last one", async () => {
    // Win32 trims a trailing dot, so that spelling is refused as a path before its type is judged.
    const trailingDot = process.platform === "win32" ? "path-not-allowed" : "type-not-allowed";
    const cases: Array<[string, boolean, string?]> = [["Makefile", false], ["report.pdf.exe", false], ["archive.exe.zip", true], ["notes.", false, trailingDot]];
    for (const [name, allowed, error = "type-not-allowed"] of cases) {
      const target = join(root, name);
      writeFileSync(target, "x", { mode: 0o644 });
      try {
        expect(await openPath({ projectRoot: root, path: target, intent: GESTURE }), name)
          .toEqual(allowed ? { ok: true } : { ok: false, error });
      } finally {
        rmSync(target, { force: true });
      }
    }
  });

  it("refuses a disallowed format reached through an innocent-looking link", async ({ skip }) => {
    needsFileLinks(skip);
    const shortcut = join(root, "elsewhere.lnk");
    writeFileSync(shortcut, "x", { mode: 0o644 });
    linkFile(shortcut, join(root, "notes.txt"));
    try {
      expect(await openPath({ projectRoot: root, path: join(root, "notes.txt"), intent: GESTURE }))
        .toEqual({ ok: false, error: "type-not-allowed" });
      expect(openPathMock).not.toHaveBeenCalled();
    } finally {
      rmSync(join(root, "notes.txt"), { force: true });
      rmSync(shortcut, { force: true });
    }
  });

  it("refuses an allowed format that carries an execute bit", async ({ skip }) => {
    if (process.platform === "win32") skip("Windows has no execute bit");
    for (const name of ["notes.txt", "photo.png"]) {
      const target = join(root, name);
      writeFileSync(target, "#!/bin/sh\n");
      chmodSync(target, 0o755);
      try {
        expect(await openPath({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: false, error: "executable" });
      } finally {
        rmSync(target, { force: true });
      }
    }
    expect(openPathMock).not.toHaveBeenCalled();
  });
});

describe("workspace.openPath links to network locations", () => {
  it("refuses a chain that ends at a UNC path before resolving anything", async ({ skip }) => {
    needsFileLinks(skip);
    linkFile("//fileserver/share/a.txt", join(root, "hop.txt"));
    linkFile("hop.txt", join(root, "shared-notes.txt"));
    const realpath = vi.spyOn(fsModule.promises, "realpath");
    try {
      expect(await openPath({ projectRoot: root, path: join(root, "shared-notes.txt"), intent: GESTURE }))
        .toEqual({ ok: false, error: "network-target" });
      expect(realpath).not.toHaveBeenCalled();
      expect(openPathMock).not.toHaveBeenCalled();
    } finally {
      realpath.mockRestore();
      rmSync(join(root, "shared-notes.txt"), { force: true });
      rmSync(join(root, "hop.txt"), { force: true });
    }
  });
});

describe("the open path's link chain with `..`", () => {
  it("refuses a link whose target climbs out of another link, which a lexical follow would place beside it", async ({ skip }) => {
    needsFileLinks(skip);
    const dir = join(root, "climb-open");
    mkdirSync(dir);
    writeFileSync(join(dir, "x.txt"), "x");
    symlinkSync("../out/sub", join(dir, "linkdir"), process.platform === "win32" ? "dir" : undefined);
    linkFile("linkdir/../x.txt", join(dir, "trick"));
    try {
      expect(await linkChainVerdict(join(dir, "x.txt"))).toBe("local");
      expect(await linkChainVerdict(join(dir, "trick"))).toBe("network");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a requested `.` or `..` segment before any lstat or realpath", async ({ skip }) => {
    needsFileLinks(skip);
    // `mnt/..` is `other` to the OS but `root` to a lexical fold, where `x.txt` links to a UNC path: the checks and the open
    // must never see different files.
    const dir = join(root, "climb-request");
    mkdirSync(join(dir, "other", "inner"), { recursive: true });
    writeFileSync(join(dir, "other", "x.txt"), "x");
    symlinkSync("other/inner", join(dir, "mnt"), process.platform === "win32" ? "dir" : undefined);
    linkFile("//fileserver/share/x.txt", join(dir, "x.txt"));
    const lstat = vi.spyOn(fsModule.promises, "lstat");
    const realpath = vi.spyOn(fsModule.promises, "realpath");
    try {
      for (const path of [`${dir}/mnt/../x.txt`, `${dir}/./x.txt`]) {
        expect(await openPath({ projectRoot: root, path, intent: GESTURE })).toEqual({ ok: false, error: "invalid-request" });
      }
      expect(lstat).not.toHaveBeenCalled();
      expect(realpath).not.toHaveBeenCalled();
      expect(openPathMock).not.toHaveBeenCalled();
    } finally {
      lstat.mockRestore();
      realpath.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("workspace.listDir under a root spelled in NFD", () => {
  it("keeps in-project links inside when the root's name is decomposed (a Finder-made Korean folder)", async ({ skip }) => {
    needsFileLinks(skip);
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "ave-folder-view-nfd-")));
    const nfdRoot = join(parent, "프로젝트".normalize("NFD"));
    mkdirSync(join(nfdRoot, "docs"), { recursive: true });
    writeFileSync(join(nfdRoot, "docs", "a.txt"), "x");
    linkFile("docs/a.txt", join(nfdRoot, "relative"));
    // A link written with the composed spelling of the same root: one folder on APFS, which compares names by meaning.
    const composed = process.platform === "darwin" ? join(parent, "프로젝트".normalize("NFC"), "docs", "a.txt") : join(nfdRoot, "docs", "a.txt");
    linkFile(composed, join(nfdRoot, "absolute"));
    linkFile(join(outside, "secret.txt"), join(nfdRoot, "away"));
    additionalDirectories.value = [root, nfdRoot];
    try {
      const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), nfdRoot)) as ListResult;
      const outsideOf = (name: string) => res.entries?.find((entry) => entry.name === name)?.outside;
      expect(outsideOf("relative")).toBe(false);
      // Link targets compare as spelled, with no NFC folding: the composed spelling of the root is outside on macOS (fail
      // closed), and the decomposed spelling elsewhere is inside.
      expect(outsideOf("absolute")).toBe(process.platform === "darwin");
      expect(outsideOf("away")).toBe(true);
    } finally {
      additionalDirectories.value = [root];
      await cleanupTmpDir(parent);
    }
  });
});

describe("workspace.listDir links to network locations", () => {
  it("never resolves through a link: chains and linked folders on the way count as outside", async ({ skip }) => {
    needsFileLinks(skip);
    const dir = join(root, "chain");
    mkdirSync(dir);
    writeFileSync(join(dir, "plain.txt"), "x");
    linkFile("//fileserver/share/config", join(dir, "b"));
    linkFile("b", join(dir, "a"));
    symlinkSync("//fileserver/share", join(dir, "mnt"), process.platform === "win32" ? "dir" : undefined);
    linkFile("mnt/file.txt", join(dir, "through-folder"));
    linkFile("plain.txt", join(dir, "local"));
    linkFile("../src/index.ts", join(dir, "up"));
    const realpath = vi.spyOn(fsModule.promises, "realpath");
    try {
      const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), dir)) as ListResult;
      const outsideOf = (name: string) => res.entries?.find((entry) => entry.name === name)?.outside;
      expect(outsideOf("a")).toBe(true);
      expect(outsideOf("b")).toBe(true);
      expect(outsideOf("mnt")).toBe(true);
      expect(outsideOf("through-folder")).toBe(true);
      expect(outsideOf("local")).toBe(false);
      // A `..` in a target is not judged lexically: fail closed, even when it would land inside.
      expect(outsideOf("up")).toBe(true);
      // Only the listed folder and its project root are resolved, never a link.
      expect(realpath.mock.calls.map(([path]) => relative(root, String(path)))).toEqual(process.platform === "win32" ? [] : ["chain", ""]);
    } finally {
      realpath.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });


  it("marks a link whose target climbs through another link outside", async ({ skip }) => {
    needsFileLinks(skip);
    const dir = join(root, "climb");
    mkdirSync(dir);
    writeFileSync(join(dir, "x.txt"), "x");
    // The OS resolves `linkdir/..` to the parent of `../out/sub`, not to `climb`: `trick` names `../out/x.txt`.
    symlinkSync("../out/sub", join(dir, "linkdir"), process.platform === "win32" ? "dir" : undefined);
    linkFile("linkdir/../x.txt", join(dir, "trick"));
    try {
      const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), dir)) as ListResult;
      expect(res.entries?.find((entry) => entry.name === "trick")).toMatchObject({ type: "link", outside: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks a link outside when its target names an NFC sibling of an NFD folder (Linux keeps both)", async ({ skip }) => {
    needsFileLinks(skip);
    if (process.platform !== "linux") skip();
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "ave-folder-view-nfc-sibling-")));
    const nfdRoot = join(parent, "프로젝트".normalize("NFD"));
    const nfcSibling = join(parent, "프로젝트".normalize("NFC"));
    mkdirSync(nfdRoot);
    mkdirSync(nfcSibling);
    writeFileSync(join(nfcSibling, "a.txt"), "sibling");
    linkFile(join(nfcSibling, "a.txt"), join(nfdRoot, "sibling"));
    additionalDirectories.value = [root, nfdRoot];
    try {
      const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), nfdRoot)) as ListResult;
      expect(res.entries?.find((entry) => entry.name === "sibling")?.outside).toBe(true);
    } finally {
      additionalDirectories.value = [root];
      await cleanupTmpDir(parent);
    }
  });

  it("marks a link to a UNC path outside without resolving it", async ({ skip }) => {
    needsFileLinks(skip);
    const dir = join(root, "net");
    mkdirSync(dir);
    linkFile("//fileserver/share/config", join(dir, "shared"));
    const realpath = vi.spyOn(fsModule.promises, "realpath");
    try {
      const res = (await invoke(CHANNELS.workspace.listDir, frameEvent(), dir)) as ListResult;
      expect(res.entries?.find((entry) => entry.name === "shared")).toMatchObject({ type: "link", outside: true });
      expect(realpath.mock.calls.some(([path]) => String(path) === join(dir, "shared"))).toBe(false);
    } finally {
      realpath.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("workspace.openInEditor", () => {
  type EditorResult = { ok: boolean; error?: string };
  const openInEditor = (payload: unknown, event: unknown = frameEvent()) =>
    invoke(CHANNELS.workspace.openInEditor, event, payload) as Promise<EditorResult>;
  // A stand-in editor: the runner's script runtime records the arguments it was started with, then exits.
  let recorder: string;
  let runs = 0;
  beforeAll(() => {
    recorder = join(outside, "record-arguments.cjs");
    writeFileSync(recorder, 'require("node:fs").writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));\nprocess.exit(0);\n');
  });
  function recordingEditor(template: string): { started: () => Promise<string[]> } {
    const out = join(outside, `editor-run-${++runs}.json`);
    const runtime = process.env.AVE_TEST_NODE_EXEC_PATH;
    if (!runtime) throw new Error("The test runner must provide its script runtime");
    editorCommand.value = `"${runtime}" "${recorder}" "${out}" ${template}`;
    return {
      started: async () => {
        await vi.waitFor(() => expect(existsSync(out) && readFileSync(out, "utf8").length > 0).toBe(true), { timeout: 20_000, interval: 50 });
        return JSON.parse(readFileSync(out, "utf8")) as string[];
      },
    };
  }

  it("starts the configured command with the file and the line as whole arguments, and logs the outcome without paths", async () => {
    const target = join(root, "src", "index.ts");
    const editor = recordingEditor("--goto {file}:{line}");
    expect(await openInEditor({ projectRoot: root, path: target, line: 7, intent: GESTURE })).toEqual({ ok: true });
    expect(await editor.started()).toEqual(["--goto", `${target}:7`]);
    expect(openPathMock).not.toHaveBeenCalled();
    const entry = permissionEvents().find((value) => value.event === "workspace_root_action" && value.channel === CHANNELS.workspace.openInEditor);
    expect(JSON.stringify(entry)).not.toContain(root);
    expect(entry).toMatchObject({ outcome: "ok" });
  });

  it("keeps a path with blanks, a quote and shell characters inside one argument, and uses line 1 when none is given", async () => {
    // Every character here is valid in a file name on all three platforms.
    const odd = join(root, "my notes; it's odd $(touch pwned) & more %PATH% ^.txt");
    writeFileSync(odd, "text\n");
    try {
      const editor = recordingEditor("+{line} {file}");
      expect(await openInEditor({ projectRoot: root, path: odd, intent: GESTURE })).toEqual({ ok: true });
      expect(await editor.started()).toEqual(["+1", odd]);
      expect(existsSync(join(root, "pwned"))).toBe(false);
    } finally {
      rmSync(odd, { force: true });
    }
  });

  it("opens a script and a file with an execute bit, which the default app refuses", async ({ skip }) => {
    if (process.platform === "win32") skip("execute bits are POSIX");
    const runnable = join(root, "run-me.txt");
    writeFileSync(runnable, "#!/bin/sh\n");
    chmodSync(runnable, 0o755);
    try {
      for (const target of [join(root, "deploy.sh"), runnable]) {
        const editor = recordingEditor("{file}");
        expect(await openInEditor({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: true });
        expect(await editor.started()).toEqual([target]);
        expect((await openPath({ projectRoot: root, path: target, intent: GESTURE })).ok).toBe(false);
      }
    } finally {
      rmSync(runnable, { force: true });
    }
  });

  it("passes the real file when the requested name is an in-project link", async ({ skip }) => {
    needsFileLinks(skip);
    const editor = recordingEditor("{file}");
    expect(await openInEditor({ projectRoot: root, path: join(root, "inside-link.md"), intent: GESTURE })).toEqual({ ok: true });
    expect(await editor.started()).toEqual([join(root, "src", "notes.md")]);
  });

  it("answers not-configured when no command is set and invalid-command for one it will not start", async () => {
    const target = join(root, "src", "index.ts");
    expect(await openInEditor({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: false, error: "not-configured" });
    editorCommand.value = 'edit "{file}';
    expect(await openInEditor({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: false, error: "invalid-command" });
    editorCommand.value = "./edit {file}";
    expect(await openInEditor({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: false, error: "invalid-command" });
  });

  it("reports a program that cannot be started", async () => {
    editorCommand.value = `"${join(outside, "no-such-editor")}" {file}`;
    expect(await openInEditor({ projectRoot: root, path: join(root, "src", "index.ts"), intent: GESTURE }))
      .toEqual({ ok: false, error: "launch-failed" });
    const entry = permissionEvents().find((value) => value.event === "workspace_root_action" && value.channel === CHANNELS.workspace.openInEditor);
    expect(entry).toMatchObject({ outcome: "failed", reasonCode: "open-failed" });
  });

  it("refuses everything the default-app open refuses before the hand-off, and starts nothing", async ({ skip }) => {
    needsFileLinks(skip);
    recordingEditor("{file}");
    const out = join(outside, `editor-run-${runs}.json`);
    const target = join(root, "src", "index.ts");
    expect(await openInEditor({ projectRoot: root, path: target })).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(await openInEditor({ projectRoot: root, path: target, intent: { inputOrigin: "user-keyboard", userActivation: false } }))
      .toEqual({ ok: false, error: "user-keyboard-required" });
    expect(await openInEditor({ projectRoot: root, path: target, intent: GESTURE }, frameEvent({ mainFrame: false })))
      .toEqual({ ok: false, error: "unauthorized" });
    expect(await openInEditor({ projectRoot: root, path: target, intent: GESTURE }, frameEvent({ url: "https://evil.example.com/" })))
      .toEqual({ ok: false, error: "unauthorized" });
    expect(await openInEditor({ projectRoot: outside, path: join(outside, "secret.txt"), intent: GESTURE }))
      .toEqual({ ok: false, error: "root-not-registered" });
    expect(await openInEditor({ projectRoot: root, path: `${join(root, "src")}/../src/index.ts`, intent: GESTURE }))
      .toEqual({ ok: false, error: "invalid-request" });
    for (const line of [0, -1, 1.5, "3", Number.NaN]) {
      expect(await openInEditor({ projectRoot: root, path: target, line, intent: GESTURE })).toEqual({ ok: false, error: "invalid-request" });
    }
    expect(await openInEditor({ projectRoot: root, path: join(root, "src"), intent: GESTURE })).toEqual({ ok: false, error: "not-a-file" });
    expect(await openInEditor({ projectRoot: root, path: join(root, "gone.txt"), intent: GESTURE })).toEqual({ ok: false, error: "not-found" });
    additionalDirectories.value = [root, outside];
    try {
      expect(await openInEditor({ projectRoot: root, path: join(root, "escape.txt"), intent: GESTURE }))
        .toEqual({ ok: false, error: "outside-project" });
    } finally {
      additionalDirectories.value = [root];
    }
    const secret = join(root, ".env");
    writeFileSync(secret, "TOKEN=1\n");
    try {
      expect(await openInEditor({ projectRoot: root, path: secret, intent: GESTURE })).toEqual({ ok: false, error: "sensitive-path" });
    } finally {
      rmSync(secret, { force: true });
    }
    expect(existsSync(out)).toBe(false);
  });
});

describe("workspace.readForEdit and workspace.saveEdit", () => {
  type ReadResult = { ok: boolean; error?: string; text?: string; hash?: string };
  type SaveResult = { ok: boolean; error?: string; hash?: string };
  const readForEdit = (payload: unknown, event: unknown = frameEvent()) =>
    invoke(CHANNELS.workspace.readForEdit, event, payload) as Promise<ReadResult>;
  const saveEdit = (payload: unknown, event: unknown = frameEvent()) =>
    invoke(CHANNELS.workspace.saveEdit, event, payload) as Promise<SaveResult>;
  let target: string;
  let serial = 0;
  beforeEach(() => {
    // The checkpoint ledger the save consults lives under this test's own state folder.
    vi.stubEnv("AVE_HOME", join(outside, "edit-state"));
    target = join(root, `editable-${++serial}.txt`);
  });
  afterAll(() => { vi.unstubAllEnvs(); });
  async function opened(path = target): Promise<string> {
    const read = await readForEdit({ projectRoot: root, path, intent: GESTURE });
    if (!read.ok || read.hash === undefined) throw new Error(`read refused: ${read.error}`);
    return read.hash;
  }

  it("reads the text with LF line breaks and saves an edit back in the file's own CRLF and byte order mark", async () => {
    writeFileSync(target, "﻿one\r\ntwo\r\nthree\r\n");
    const read = await readForEdit({ projectRoot: root, path: target, intent: GESTURE });
    expect(read).toMatchObject({ ok: true, text: "one\ntwo\nthree\n" });
    const saved = await saveEdit({ projectRoot: root, path: target, baseHash: read.hash, text: "one\nTWO\nthree\n", intent: GESTURE });
    expect(saved.ok).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("﻿one\r\nTWO\r\nthree\r\n");
    // The returned hash is the new base: a second save from it goes through without another read.
    expect((await saveEdit({ projectRoot: root, path: target, baseHash: saved.hash, text: "x\n", intent: GESTURE })).ok).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("﻿x\r\n");
  });

  it("writes nothing when the project is removed while the save is on its way", async () => {
    writeFileSync(target, "start\n");
    const baseHash = await opened();
    // The write guard is asked before staging, after staging and at the effect. The project leaves the list after the
    // second answer, so only a guard that reads the list again at the effect can refuse.
    let calls = 0;
    const guard = vi.spyOn(fileAccessPolicy, "ensureFileAccess").mockImplementation(() => {
      if (++calls === 2) additionalDirectories.value = [];
      return null;
    });
    try {
      expect(await saveEdit({ projectRoot: root, path: target, baseHash, text: "mine\n", intent: GESTURE })).toEqual({ ok: false, error: "denied" });
    } finally {
      guard.mockRestore();
      additionalDirectories.value = [root];
    }
    expect(calls).toBe(2);
    expect(readFileSync(target, "utf8")).toBe("start\n");
  });

  it("writes nothing when the project is removed while the file is read for the last check", async () => {
    writeFileSync(target, "start\n");
    const baseHash = await opened();
    // The third answer opens the last check; the project leaves the list while that check reads the file. Only a
    // question asked after the read, directly before the rename, finds the project gone.
    let calls = 0;
    const guard = vi.spyOn(fileAccessPolicy, "ensureFileAccess").mockImplementation(() => {
      if (++calls === 3) queueMicrotask(() => { additionalDirectories.value = []; });
      return null;
    });
    try {
      expect(await saveEdit({ projectRoot: root, path: target, baseHash, text: "mine\n", intent: GESTURE })).toEqual({ ok: false, error: "denied" });
    } finally {
      guard.mockRestore();
      additionalDirectories.value = [root];
    }
    expect(calls).toBe(3);
    expect(readFileSync(target, "utf8")).toBe("start\n");
  });

  it("writes nothing when the file changed after it was opened", async () => {
    writeFileSync(target, "start\n");
    const baseHash = await opened();
    writeFileSync(target, "changed in another program\n");
    expect(await saveEdit({ projectRoot: root, path: target, baseHash, text: "mine\n", intent: GESTURE })).toEqual({ ok: false, error: "changed" });
    expect(readFileSync(target, "utf8")).toBe("changed in another program\n");
  });

  it("refuses files a text box cannot give back byte for byte, with the reason", async () => {
    writeFileSync(target, "a\r\nb\n");
    expect(await readForEdit({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: false, error: "mixed-line-endings" });
    writeFileSync(target, Buffer.from([0x61, 0x00, 0xff]));
    expect(await readForEdit({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: false, error: "not-text" });
    writeFileSync(target, Buffer.alloc(1024 * 1024 + 1, 0x61));
    expect(await readForEdit({ projectRoot: root, path: target, intent: GESTURE })).toEqual({ ok: false, error: "too-large" });
  });

  it("needs the user gesture, the app window's main frame and a registered project for the read and for the save", async () => {
    writeFileSync(target, "start\n");
    const baseHash = await opened();
    const save = { projectRoot: root, path: target, baseHash, text: "mine\n" };
    expect(await readForEdit({ projectRoot: root, path: target })).toMatchObject({ ok: false, error: "user-keyboard-required" });
    expect(await saveEdit(save)).toMatchObject({ ok: false, error: "user-keyboard-required" });
    expect(await saveEdit({ ...save, intent: GESTURE }, frameEvent({ mainFrame: false }))).toEqual({ ok: false, error: "unauthorized" });
    expect(await saveEdit({ ...save, projectRoot: outside, intent: GESTURE })).toEqual({ ok: false, error: "root-not-registered" });
    expect(await saveEdit({ ...save, baseHash: "not-a-hash", intent: GESTURE })).toEqual({ ok: false, error: "invalid-request" });
    expect(await saveEdit({ ...save, baseHash: "not-a-hash" })).toMatchObject({ ok: false, error: "user-keyboard-required" });
    expect(readFileSync(target, "utf8")).toBe("start\n");
  });

  it("does not write through a link that leaves the project", async () => {
    const elsewhere = join(outside, `edit-elsewhere-${serial}.txt`);
    writeFileSync(elsewhere, "outside\n");
    const link = join(root, `edit-link-${serial}.txt`);
    symlinkSync(elsewhere, link);
    try {
      const read = await readForEdit({ projectRoot: root, path: link, intent: GESTURE });
      expect(read.ok).toBe(false);
      const saved = await saveEdit({ projectRoot: root, path: link, baseHash: "0".repeat(64), text: "mine\n", intent: GESTURE });
      expect(saved.ok).toBe(false);
      expect(readFileSync(elsewhere, "utf8")).toBe("outside\n");
    } finally {
      unlinkSync(link);
    }
  });

  it("logs the save outcome without the file path", async () => {
    writeFileSync(target, "start\n");
    const baseHash = await opened();
    expect((await saveEdit({ projectRoot: root, path: target, baseHash, text: "mine\n", intent: GESTURE })).ok).toBe(true);
    const entry = permissionEvents().find((value) => value.event === "workspace_root_action" && value.channel === CHANNELS.workspace.saveEdit);
    expect(entry).toMatchObject({ outcome: "ok" });
    expect(JSON.stringify(entry)).not.toContain(target);
  });
});
