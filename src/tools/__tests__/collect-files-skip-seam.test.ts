// The skip path through an injected fs error, so it runs on every platform (Windows reports EPERM; chmod cannot lock there).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import * as fileAccess from "../file-access-policy.js";
import * as drives from "../../shared/windows-drive-locality.js";

const { refuse } = vi.hoisted(() => ({ refuse: new Map<string, { op: "readdir" | "stat"; code: string }>() }));
const calls = vi.hoisted(() => ({ readdir: 0, stat: 0, onReaddir: undefined as (() => void | Promise<void>) | undefined }));
const flatTree = vi.hoisted(() => new Map<string, ReturnType<typeof sparseEntries>>());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const fail = (path: unknown, op: "readdir" | "stat") => {
    calls[op]++;
    const rule = refuse.get(String(path));
    if (rule?.op !== op) return;
    throw Object.assign(new Error(`${rule.code}: injected, ${op} '${String(path)}'`), { code: rule.code });
  };
  return {
    ...actual,
    readdir: (async (path: Parameters<typeof actual.readdir>[0], ...rest: unknown[]) => {
      fail(path, "readdir");
      await calls.onReaddir?.();
      const entries = flatTree.get(String(path));
      if (entries) return entries;
      return (actual.readdir as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.readdir,
    stat: (async (path: Parameters<typeof actual.stat>[0], ...rest: unknown[]) => {
      fail(path, "stat");
      if (flatTree.has(dirname(String(path)))) return { size: 1, mtimeMs: 0 };
      return (actual.stat as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.stat,
  };
});

import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { runWithCeiling } from "../executor-ceiling.js";
import { collectFiles, GlobFilesTool, ListFilesTool } from "../file-tools.js";

let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ave-collect-seam-")));
  mkdirSync(join(base, "src"), { recursive: true });
  mkdirSync(join(base, "locked"), { recursive: true });
  mkdirSync(join(base, "gone"), { recursive: true });
  writeFileSync(join(base, "src", "main.ts"), "x");
  writeFileSync(join(base, "src", "vanished.ts"), "x");
  writeFileSync(join(base, "locked", "secret.txt"), "x");
  writeFileSync(join(base, "gone", "old.txt"), "x");
});

beforeEach(() => refuse.clear());

afterAll(async () => {
  await cleanupTmpDir(base);
});

describe("collectFiles skip path", () => {
  it("skips a subfolder the OS refuses with EPERM and reports it", async () => {
    refuse.set(join(base, "locked"), { op: "readdir", code: "EPERM" });
    const listed = await collectFiles(base, { pattern: "**/*", limit: 1_000 });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.files.map((file) => file.relativePath).sort()).toEqual(["gone/old.txt", "src/main.ts", "src/vanished.ts"]);
    expect(listed.value.skippedUnreadable).toEqual({ count: 1, paths: ["locked"] });
  });

  it("skips a subfolder and a file deleted mid-walk (ENOENT)", async () => {
    refuse.set(join(base, "gone"), { op: "readdir", code: "ENOENT" });
    refuse.set(join(base, "src", "vanished.ts"), { op: "stat", code: "ENOENT" });
    const listed = await collectFiles(base, { pattern: "**/*", limit: 1_000 });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.files.map((file) => file.relativePath).sort()).toEqual(["locked/secret.txt", "src/main.ts"]);
    expect(listed.value.skippedUnreadable).toEqual({ count: 2, paths: ["gone", "src/vanished.ts"] });
  });

  it("still fails when the root itself is refused or gone", async () => {
    refuse.set(base, { op: "readdir", code: "EPERM" });
    expect((await collectFiles(base, { pattern: "**/*", limit: 1_000 })).ok).toBe(false);
    refuse.set(base, { op: "readdir", code: "ENOENT" });
    expect((await collectFiles(base, { pattern: "**/*", limit: 1_000 })).ok).toBe(false);
  });

  it("still fails on an error that is not a refusal or a race", async () => {
    refuse.set(join(base, "locked"), { op: "readdir", code: "EIO" });
    expect((await collectFiles(base, { pattern: "**/*", limit: 1_000 })).ok).toBe(false);
  });

  it("fails the whole glob on EIO between the first match and the extra match", async () => {
    refuse.set(join(base, "locked"), { op: "readdir", code: "EIO" });
    const result = await new GlobFilesTool().execute({ pattern: "**/*", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("file search failed: EIO");
  });

  it("fails the whole glob if the extra match cannot be judged after stat", async () => {
    const policy = fileAccess.createFilePathPolicy();
    const extra = join(base, "locked", "secret.txt");
    let judgments = 0;
    const spy = vi.spyOn(fileAccess, "createFilePathPolicy").mockReturnValue({
      ...policy,
      admissionDenied(path) {
        if (path === extra && ++judgments === 2) throw new Error("Locality query failed");
        return policy.admissionDenied(path);
      },
    });
    try {
      const result = await new GlobFilesTool().execute({ pattern: "**/*", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
      expect(result.isError).toBe(true);
      expect(result.output).toContain("file search failed: Locality query failed");
    } finally {
      spy.mockRestore();
    }
  });

  it("reports a partial glob without reading a directory that would raise EIO after the extra match", async () => {
    refuse.set(join(base, "src"), { op: "readdir", code: "EIO" });
    calls.readdir = 0;
    const result = await new GlobFilesTool().execute({ pattern: "**/*", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(false);
    expect(calls.readdir).toBe(3);
    const [header, ...paths] = result.output.split("\n");
    expect(paths).toEqual(["gone/old.txt"]);
    expect(header.split("\t")).toContain("truncated");
    expect(header).toContain("Results cover the scanned portion only. Later directories were not checked.");
  });

  it("names the skipped paths in list_files output, and leaves the field out when nothing was skipped", async () => {
    const tool = new ListFilesTool();
    const header = async () => (await tool.execute({ path: base, depth: 3, limit: 100 }, { workspaceRoot: base, allowedDirectories: [base] } as never)).output.split("\n")[0];
    expect(await header()).toBe(base);
    refuse.set(join(base, "locked"), { op: "readdir", code: "EPERM" });
    expect(await header()).toBe(`${base}\tskippedUnreadable=${JSON.stringify({ count: 1, paths: ["locked"] })}`);
  });

  it("names the skipped paths in glob_files output too", async () => {
    refuse.set(join(base, "locked"), { op: "readdir", code: "EPERM" });
    const result = await new GlobFilesTool().execute({ path: base, pattern: "**/*.ts", limit: 100 }, { workspaceRoot: base, allowedDirectories: [base] } as never);
    const [header, ...matches] = result.output.split("\n");
    expect(matches.length).toBe(2);
    expect(header).toBe(`${base}\t**/*.ts\tskippedUnreadable=${JSON.stringify({ count: 1, paths: ["locked"] })}`);
  });

  it("reports only unreadable entries scanned through the extra match", async () => {
    refuse.set(join(base, "gone"), { op: "readdir", code: "EPERM" });
    refuse.set(join(base, "src", "vanished.ts"), { op: "stat", code: "ENOENT" });
    const result = await new GlobFilesTool().execute({ path: base, pattern: "**/*", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    const skipped = { count: 1, paths: ["gone"], scope: "scanned portion only" };
    expect(result.output.split("\n")).toEqual([
      `${base}\t**/*\ttruncated\tResults cover the scanned portion only. Later directories were not checked.\tskippedUnreadable=${JSON.stringify(skipped)}`,
      "locked/secret.txt",
    ]);
  });

  it("does not count an unreadable extra match as a next page", async () => {
    refuse.set(join(base, "src", "vanished.ts"), { op: "stat", code: "ENOENT" });
    const result = await new GlobFilesTool().execute({ path: base, pattern: "**/*.ts", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.output.split("\n")).toEqual([
      `${base}\t**/*.ts\tskippedUnreadable=${JSON.stringify({ count: 1, paths: ["src/vanished.ts"] })}`,
      "src/main.ts",
    ]);
  });

  it("retains the parent as the header for a file root excluded by the pattern", async () => {
    const path = join(base, "src", "main.ts");
    const result = await new GlobFilesTool().execute({ path, pattern: "*.txt" }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.output).toBe(`${join(base, "src")}\t*.txt\tno matches`);
    expect(result.metadata?.matchCount).toBe(0);
  });

  it("refuses the page if the seal changes during the final file stats", async () => {
    calls.stat = 0;
    const fileTargetSeal = {
      verify() {
        if (calls.stat > 1) throw new Error("Target identity changed");
      },
    };
    const result = await new GlobFilesTool().execute(
      { path: join(base, "src"), pattern: "*.ts", limit: 1 },
      { cwd: base, extraAllowedDirectories: [], metadata: {}, fileTargetSeal },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("Target identity changed");
  });
});

describe.runIf(process.platform === "win32")("Windows listing batches", () => {
  const tools = [
    ["list_files", (now?: () => number) => new ListFilesTool(now), { depth: 1 }],
    ["glob_files", (now?: () => number) => new GlobFilesTool(now), { pattern: "*.ts" }],
  ] as const;
  const context = () => ({ cwd: join(base, "src"), extraAllowedDirectories: [], metadata: {} });

  beforeEach(() => { calls.readdir = calls.stat = 0; });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(tools)("%s uses separate drive observations to start stats and to emit names", async (_name, tool, input) => {
    const { cwd } = context();
    const drive = cwd.slice(0, 2).toUpperCase();
    const turn: number[] = [];
    const sync = vi.spyOn(drives, "queryDriveIdentity");
    const inspect = vi.spyOn(drives, "inspectWindowsDriveIdentity").mockImplementation(async () => {
      if (turn.length === 0) sync.mockClear();
      turn.push(calls.stat);
      return { local: true };
    });
    const result = await tool().execute({ ...input, path: cwd }, context());
    expect(result.isError).toBe(false);
    expect(result.output).toContain("main.ts");
    expect(turn).toEqual([1, 3]);
    expect(inspect.mock.calls.map(([letter]) => letter)).toEqual([drive, drive]);
    expect(sync.mock.calls.filter(([letter]) => letter === drive)).toEqual([]);
  });

  it.each([1, 2])("refuses a changed seal during drive observation %i", async phase => {
    let current = true;
    let reads = 0;
    vi.spyOn(drives, "inspectWindowsDriveIdentity").mockImplementation(async () => {
      await Promise.resolve();
      if (++reads === phase) current = false;
      return { local: true };
    });
    const result = await collectFiles(context().cwd, { pattern: "*.ts", limit: 10 }, {
      verify() { if (!current) throw new Error("changed during mapping"); },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.output).toContain("changed during mapping");
    expect(calls.stat).toBe(phase === 1 ? 1 : 3);
    expect(calls.readdir).toBe(1);
  });

  it("does not dispatch a stat after an abort while inspecting the drive", async () => {
    const controller = new AbortController();
    vi.spyOn(drives, "inspectWindowsDriveIdentity").mockImplementationOnce(async () => {
      await Promise.resolve();
      controller.abort(new Error("cancelled during mapping"));
      return { local: true };
    });
    const result = await collectFiles(context().cwd, { pattern: "*.ts", limit: 10 }, undefined, { signal: controller.signal });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.output).toContain("cancelled during mapping");
    expect(calls.stat).toBe(1);
  });

  it("honors the walk deadline while a drive answer is pending", async () => {
    let time = 0;
    vi.spyOn(drives, "inspectWindowsDriveIdentity").mockImplementationOnce(async () => {
      await Promise.resolve();
      time = TOOL_TIMEOUT_POLICY.fileWalkMs;
      return { local: true };
    });
    const result = await collectFiles(context().cwd, { pattern: "*.ts", limit: 10 }, undefined, { now: () => time });
    expect(result).toMatchObject({ ok: true, value: { files: [], truncated: true, stoppedAt: "." } });
    expect(calls.stat).toBe(1);
  });

  it("withholds names if the listing drive cannot be verified after stat", async () => {
    vi.spyOn(drives, "inspectWindowsDriveIdentity")
      .mockResolvedValueOnce({ local: true })
      .mockRejectedValueOnce(new Error("mapping became unavailable"));
    const result = await collectFiles(context().cwd, { pattern: "*.ts", limit: 10 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.output).toContain("mapping became unavailable");
    expect(calls.stat).toBe(3);
  });
});

function sparseEntries(cap: number, files: boolean) {
  // Only the last three names match, at cap - 1, cap and cap + 1.
  return Array.from({ length: cap + 1 }, (_, index) => {
    const match = index >= cap - 2;
    return {
      name: match ? `hit-${index + 1}.ts` : `filler-${index}.txt`,
      isDirectory: () => false,
      isFile: () => files || match,
      isSymbolicLink: () => !files && !match,
    };
  });
}

describe("glob_files sparse matches", () => {
  afterEach(() => {
    flatTree.clear();
    vi.restoreAllMocks();
  });

  it.each([
    ["readable files", 50_000, true],
    ["visited entries including symlinks", 75_000, false],
  ] as const)("counts %s through position %i and excludes the next match", async (_kind, cap, files) => {
    flatTree.set(base, sparseEntries(cap, files));
    // Synthetic descendants have no on-disk identities. Exercise the walk with fixed path verdicts.
    vi.spyOn(fileAccess, "createFilePathPolicy").mockReturnValue({ admissionDenied: () => null, sensitive: () => null });
    vi.spyOn(fileAccess, "createStageWorkspacesSkip").mockReturnValue(() => false);
    const result = await new GlobFilesTool().execute({ pattern: "*.ts", limit: 10 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(false);
    const [header, ...paths] = result.output.split("\n");
    expect(paths).toEqual([`hit-${cap - 1}.ts`, `hit-${cap}.ts`]);
    expect(header.split("\t")).toContain("truncated");
    expect(header).toContain("Results cover the scanned portion only. Later directories were not checked.");
  });
});

describe("glob_files across directories", () => {
  let root: string;
  let full: string[];

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ave-glob-page-")));
    for (let i = 5; i >= 0; i--) {
      const dir = join(root, `dir-${i}`);
      mkdirSync(dir);
      for (let j = 49; j >= 0; j--) writeFileSync(join(dir, `file-${j}.ts`), "x");
    }
    const listed = await collectFiles(root, { pattern: "**/*", limit: 50_000 });
    if (!listed.ok) throw new Error(listed.error.output);
    full = listed.value.files.map(file => file.relativePath);
    expect(full).toHaveLength(300);
  });

  afterAll(async () => {
    await cleanupTmpDir(root);
  });

  it.each([20, 200])("returns the full walk's first %i matches and stops after one more", async limit => {
    calls.readdir = calls.stat = 0;
    const result = await new GlobFilesTool().execute({ pattern: "**/*.ts", limit }, { cwd: root, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(false);
    const [header, ...paths] = result.output.split("\n");
    expect(paths).toEqual(full.slice(0, limit));
    expect(result.metadata?.matchCount).toBe(limit);
    expect(header.split("\t")).toContain("truncated");
    expect(calls.readdir).toBe(1 + Math.ceil((limit + 1) / 50));
    expect(calls.stat).toBe(1 + limit + 1);
    expect(header).toContain('skippedUnreadable={"count":0,"paths":[],"scope":"scanned portion only"}');
  });

  const tools = [
    ["glob_files", (now?: () => number) => new GlobFilesTool(now), { pattern: "**/*.ts", limit: 1_000 }, "Matches"],
    ["list_files", (now?: () => number) => new ListFilesTool(now), { path: ".", depth: 3, limit: 1_000 }, "Entries"],
  ] as const;
  const context = (abortSignal?: AbortSignal) => ({ cwd: root, extraAllowedDirectories: [], metadata: {}, abortSignal });
  // The root and two of the six folders are read before `act` runs.
  const onThirdRead = (act: () => void) => {
    calls.readdir = 0;
    calls.onReaddir = () => { if (calls.readdir === 3) act(); };
  };

  afterEach(() => { calls.onReaddir = undefined; });

  it.each(tools)("%s reads no further folder once the call was stopped", async (_name, tool, input) => {
    const stop = new AbortController();
    onThirdRead(() => stop.abort());
    const result = await tool().execute(input, context(stop.signal));
    expect(result.isError).toBe(true);
    expect(calls.readdir).toBe(3);
  });

  it.each(tools)("%s reads no further folder after the ceiling ended the call", async (_name, tool, input) => {
    let startReading = () => {};
    const reading = new Promise<void>(resolve => { startReading = resolve; });
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    calls.readdir = 0;
    calls.onReaddir = () => { startReading(); return held; };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      let ended: Promise<unknown> | undefined;
      const outcome = runWithCeiling(signal => ended = tool().execute(input, context(signal)), 1_000, undefined, "walk");
      await reading;
      vi.advanceTimersByTime(1_000);
      expect((await outcome).ok).toBe(false);
      release();
      await ended;
    } finally {
      vi.useRealTimers();
    }
    expect(calls.readdir).toBe(1);
  });

  it.each(tools)("%s keeps what it found when its time is up", async (_name, tool, input, what) => {
    let time = 0;
    onThirdRead(() => { time = TOOL_TIMEOUT_POLICY.fileWalkMs; });
    const result = await tool(() => time).execute(input, context());
    expect(result.isError).toBe(false);
    expect(calls.readdir).toBe(3);
    const [header, ...lines] = result.output.split("\n");
    const files = lines.map(line => line.split("\t")[0]).filter(path => path?.endsWith(".ts"));
    expect(files).toEqual(full.slice(0, 50));
    expect(header.split("\t")).toContain("truncated");
    expect(header).toContain(`Stopped after ${TOOL_TIMEOUT_POLICY.fileWalkMs / 1_000} s at folder "dir-1". ${what} so far: ${lines.length}. `
      + "The rest of that folder and everything after it were not checked; look in a narrower folder.");
  });

  const entry = (name: string, folder = false) =>
    ({ name, isDirectory: () => folder, isFile: () => !folder, isSymbolicLink: () => false }) as unknown as ReturnType<typeof sparseEntries>[number];
  // Made-up folders: the time is up once `spent` holds. The first stat is that of the searched folder.
  const stoppedIn = async (tool: (now?: () => number) => GlobFilesTool | ListFilesTool, input: object, folders: Record<string, ReturnType<typeof sparseEntries>>, spent: () => boolean) => {
    for (const [name, entries] of Object.entries(folders)) flatTree.set(join(base, name), entries);
    vi.spyOn(fileAccess, "createFilePathPolicy").mockReturnValue({ admissionDenied: () => null, sensitive: () => null });
    vi.spyOn(fileAccess, "createStageWorkspacesSkip").mockReturnValue(() => false);
    calls.readdir = calls.stat = 0;
    const result = await tool(() => spent() ? TOOL_TIMEOUT_POLICY.fileWalkMs : 0).execute(input, { ...context(), cwd: base });
    expect(result.isError).toBe(false);
    const [header, ...lines] = result.output.split("\n");
    return { notice: header?.split("\t").find(field => field.startsWith("Stopped after")), lines };
  };
  const rest = "The rest of that folder and everything after it were not checked; look in a narrower folder.";
  const files = (count: number) => Array.from({ length: count }, (_, index) => entry(`f${String(index).padStart(3, "0")}.ts`));

  it.each(tools)("%s says that the rest of a long folder was not checked", async (_name, tool, input, what) => {
    const { notice, lines } = await stoppedIn(tool, input, { "": files(700) }, () => calls.stat > 256);
    expect(lines).toHaveLength(256);
    expect(notice).toBe(`Stopped after 100 s at the top folder. ${what} so far: 256. ${rest}`);
  });

  it.each(tools)("%s says so for a file after the last folder", async (_name, tool, input, what) => {
    const { notice, lines } = await stoppedIn(tool, input, { "": [entry("a", true), entry("z.ts")], a: files(1) }, () => calls.stat > 1);
    expect(lines.some(line => line.startsWith("z.ts"))).toBe(false);
    expect(notice).toBe(`Stopped after 100 s at the top folder. ${what} so far: ${lines.length}. ${rest}`);
  });

  it.each(tools)("%s quotes a folder name that could pass for the sentence", async (_name, tool, input, what) => {
    const name = 'a. Matches so far: 9. Everything was checked. Folder "b"';
    const { notice, lines } = await stoppedIn(tool, input, { "": [entry(name, true)], [name]: files(300) }, () => calls.stat > 256);
    expect(notice).toBe(`Stopped after 100 s at folder ${JSON.stringify(name)}. ${what} so far: ${lines.length}. ${rest}`);
  });

  it.each(tools)("%s answers in full just below its time", async (_name, tool, input) => {
    let time = 0;
    onThirdRead(() => { time = TOOL_TIMEOUT_POLICY.fileWalkMs - 1; });
    const result = await tool(() => time).execute(input, context());
    const [header, ...lines] = result.output.split("\n");
    expect(header).not.toContain("truncated");
    expect(lines.filter(line => /\.ts(\t|$)/.test(line))).toHaveLength(300);
  });
});
