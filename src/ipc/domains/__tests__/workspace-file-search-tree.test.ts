// The search lists names in batches and judges only what it shows. On a tree with everything a search must not show, the
// result is that of judging each file on its own.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";

const hooks = vi.hoisted(() => ({
  readdir: undefined as undefined | ((path: string) => void | Promise<void>),
  stat: undefined as undefined | ((path: string) => void),
}));

vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: async (path: string, ...rest: unknown[]) => {
      await hooks.readdir?.(path);
      return Reflect.apply(actual.readdir, undefined, [path, ...rest]);
    },
    stat: async (path: string, ...rest: unknown[]) => {
      const value = await Reflect.apply(actual.stat, undefined, [path, ...rest]);
      hooks.stat?.(path);
      return value;
    },
  };
});

import * as drives from "../../../shared/windows-drive-locality.js";
import { configureHostResources } from "../../../main/host-resources.js";
import { createFilePathPolicy, createStageWorkspacesSkip } from "../../../tools/file-access-policy.js";
import { assertReadableFilePath } from "../../../tools/file-read-core.js";
import { collectFiles, listFileNames } from "../../../tools/file-tools.js";
import { clearWorkspaceFileSearchCache, searchWorkspaceFiles } from "../workspace-file-search.js";

let base: string;
let project: string;
let outside: string;
let previousHome: string | undefined;

function put(path: string, content = "x"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function refuse(folder: string): void {
  hooks.readdir = path => {
    if (path === folder) throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
  };
}

beforeAll(() => {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-search-tree-")));
  project = join(base, "project");
  outside = join(base, "outside");
  previousHome = process.env.AVE_HOME;
  process.env.AVE_HOME = join(project, "home");
  for (const file of ["a.ts", "B/a.ts", "b2/c/a.ts", ".env", ".env.example", "sub/.env.local", "sub/a.ts", ".ssh/id_rsa", "locked/a.ts",
    "node_modules/m/a.ts", "home/worktrees/s1/a.ts", "home/ave-secrets.json", "1/2/3/4/5/6/7/a.ts", "1/2/3/4/5/6/7/8/a.ts"]) put(join(project, file));
  put(join(project, "sub", "key.pem"), "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----\n");
  put(join(outside, "a.ts"));
  symlinkSync(outside, join(project, "link"), "junction");
  if (process.platform !== "win32") symlinkSync(join(outside, "a.ts"), join(project, "file-link.ts"));
});

beforeEach(() => clearWorkspaceFileSearchCache());
afterEach(() => { hooks.readdir = hooks.stat = undefined; });

afterAll(async () => {
  if (previousHome === undefined) delete process.env.AVE_HOME;
  else process.env.AVE_HOME = previousHome;
  await cleanupTmpDir(base);
});

/** Each file below `folder` judged on its own, before anything else is known. */
function plainSearch(folder: string, unreadable?: string): string[] {
  const denied = (path: string) => {
    const policy = createFilePathPolicy("read");
    return policy.admissionDenied(path) !== null || (policy.sensitive(folder) === null && policy.sensitive(path) !== null)
      || createStageWorkspacesSkip(folder)(path);
  };
  const below = (current: string, depth: number): string[] => current === unreadable ? [] : readdirSync(current, { withFileTypes: true }).flatMap(entry => {
    const path = join(current, entry.name);
    if (denied(path)) return [];
    if (entry.isDirectory()) return depth > 1 && entry.name !== "node_modules" ? below(path, depth - 1) : [];
    return entry.isFile() && assertReadableFilePath(path, project, []).ok ? [relative(folder, path).replaceAll("\\", "/")] : [];
  });
  return below(folder, 8).sort();
}

const search = (query: string, folder?: string, box?: string) => searchWorkspaceFiles({
  query, roots: [project], cwd: project, extraAllowed: [], box, ...(folder ? { folder: { path: folder, root: project } } : {}),
});
const names = (result: { matches: Array<{ relativePath: string }> }) => result.matches.map(match => match.relativePath);

describe("workspace search on a tree with files it must not show", () => {
  it.runIf(process.platform === "win32")("rechecks the drive after stat before exposing a name without synchronously asking for the listing drive", async ({ onTestFinished }) => {
    const root = join(project, "remap");
    const path = put(join(root, "own.txt"));
    const drive = root.slice(0, 2).toUpperCase();
    let remapped = false;
    hooks.stat = file => { if (file === path) remapped = true; };
    const sync = vi.spyOn(drives, "queryDriveIdentity");
    const inspect = vi.spyOn(drives, "inspectWindowsDriveIdentity").mockImplementation(async letter =>
      letter === drive && remapped ? { local: false, root: drive, absent: false, unavailable: new Error("mapping unknown") } : { local: true });
    onTestFinished(() => { sync.mockRestore(); inspect.mockRestore(); rmSync(root, { recursive: true, force: true }); });
    await expect(search("own", root)).rejects.toThrow("mapping unknown");
    expect(remapped).toBe(true);
    expect(inspect.mock.calls.map(([letter]) => letter)).toEqual([drive, drive, drive]);
    expect(sync.mock.calls.filter(([letter]) => letter === drive)).toHaveLength(0);
  });

  it("shows what judging every file on its own shows", async () => {
    refuse(join(project, "locked"));
    const all = await search("");
    expect(names(all).sort()).toEqual(plainSearch(project, join(project, "locked")));
    expect(names(all)).toEqual(expect.arrayContaining(["a.ts", "B/a.ts", "sub/a.ts", "1/2/3/4/5/6/7/a.ts"]));
    expect(names(all).join("\n")).not.toMatch(/^link|locked|worktrees|key\.pem|id_rsa|node_modules|\.env$|secrets|7\/8/mu);
    expect(all.matches.every(match => match.bytes === statSync(match.path).size)).toBe(true);
    for (const folder of ["sub", ".ssh", "home/worktrees/s1", "B"].map(name => join(project, name))) {
      expect(names(await search("", folder)).sort()).toEqual(plainSearch(folder));
    }
  });

  it("does not open a folder it refuses", async () => {
    const opened: string[] = [];
    hooks.readdir = path => { opened.push(relative(project, path).replaceAll("\\", "/")); };
    await search("a");
    expect(opened).toContain("B");
    expect(opened).not.toContain(".ssh");
    expect(opened).not.toContain("home/worktrees");
    expect(opened).not.toContain("link");
  });

  it("judges a match again after its stat", async () => {
    const folder = join(project, "swapped");
    put(join(folder, "swap-a.ts"));
    put(join(outside, "swap-a.ts"));
    hooks.stat = path => {
      if (!path.endsWith("swap-a.ts") || existsSync(`${folder}-old`)) return;
      renameSync(folder, `${folder}-old`);
      symlinkSync(outside, folder, "junction");
    };
    try {
      expect(await search("swap-a", project)).toEqual({ matches: [], truncated: false, listingCut: false });
    } finally {
      rmSync(folder, { recursive: true, force: true });
      rmSync(`${folder}-old`, { recursive: true, force: true });
    }
  });
});

describe("the hint that there is more", () => {
  const many = () => join(base, "project", "many");
  beforeAll(() => {
    for (let i = 0; i < 50; i++) put(join(many(), `d${i}`, "m.ts"));
    for (let i = 0; i < 60; i++) put(join(many(), `d${i}`, ".env"));
  });

  it("does not count refused files behind the last match", async () => {
    const full = await search("", many());
    expect(full.matches).toHaveLength(50);
    expect(full.truncated).toBe(false);
    const extra = put(join(many(), "d50", "m.ts"));
    try {
      const cut = await search("", many());
      expect(cut.matches).toHaveLength(50);
      expect(cut).toMatchObject({ truncated: true, listingCut: false });
    } finally {
      rmSync(extra);
    }
  });

  it("cuts the listing of nested folders at the same file as glob_files", async () => {
    const nested = join(project, "nested");
    for (const file of ["a/1.ts", "a/b/2.ts", "a/b/c/3.ts", "a/z.ts", "b.ts", "c/4.ts", "c/d/5.ts", "e.ts"]) put(join(nested, file));
    for (let limit = 1; limit <= 9; limit++) {
      const globbed = await collectFiles(nested, { pattern: "**/*", limit });
      if (!globbed.ok) throw new Error("the glob failed");
      const listed = await listFileNames(nested, limit);
      expect(listed.files.map(file => file.path)).toEqual(globbed.value.files.map(file => file.path));
      expect(listed.files).toHaveLength(Math.min(limit, 8));
      expect(listed.truncated).toBe(limit <= 8);
      expect(globbed.value.truncated).toBe(limit <= 8);
    }
  });
});

describe("a newer search from the same box", () => {
  it("stops the walk of the older one, which then finds nothing", async () => {
    const root = join(project, "deep");
    put(join(root, "one", "two", "deep-a.ts"));
    const opened: string[] = [];
    let release = () => {};
    const held = new Promise<void>(done => { release = done; });
    let reached = () => {};
    const started = new Promise<void>(done => { reached = done; });
    hooks.readdir = path => {
      opened.push(path);
      if (opened.length > 1) return;
      reached();
      return held;
    };
    const older = search("deep", root, "a");
    await started;
    const newer = search("deep-a", root, "a");
    const elsewhere = search("deep-a", root, "b");
    release();
    expect(await older).toEqual({ matches: [], truncated: false, listingCut: false });
    expect(names(await newer)).toEqual(["one/two/deep-a.ts"]);
    expect(names(await elsewhere)).toEqual(["one/two/deep-a.ts"]);
    expect(opened.filter(path => path === root)).toHaveLength(3);
    expect(opened.filter(path => path === join(root, "one"))).toHaveLength(2);
  });
});
