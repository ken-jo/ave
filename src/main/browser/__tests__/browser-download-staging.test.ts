import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, closeSync, linkSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { constants as osConstants, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOracle } from "../../../../test/scripts/probes/macos-dir-ops-parity.mjs";
import { afterQueuedCallbacks } from "../../../__tests__/support/deferred.js";

// Hooks into the filesystem calls a test needs to steer or observe: a check of the staging folder that fails with a filesystem error, short
// writes by the Linux copy, and every rename and removal the host itself makes, so a test can prove each one names its file through a
// held directory.
const hooks = vi.hoisted(() => ({
  checkFault: null as { path: string; code: string } | null,
  writeLimit: null as number | null,
  pathOperations: [] as string[],
  // A removal of a matching path that fails with a filesystem error.
  unlinkFault: null as RegExp | null,
  afterLstat: null as ((path: string) => void) | null,
  beforeCopy: null as (() => void) | null,
  // Every warning the host logs, by message.
  warnings: [] as string[],
}));
vi.mock("../../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/logger.js")>();
  return { ...actual, createLogger: (name: string) => {
    const logger = actual.createLogger(name);
    return { ...logger, warn: (...args: unknown[]) => { hooks.warnings.push(String(args.at(-1))); (logger.warn as (...rest: unknown[]) => void)(...args); } };
  } };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fault = (path: unknown) => {
    if (hooks.checkFault !== null && String(path) === hooks.checkFault.path) {
      throw Object.assign(new Error(`${hooks.checkFault.code}: simulated`), { code: hooks.checkFault.code });
    }
  };
  return {
    ...actual,
    openSync: (path: string, ...rest: unknown[]) => {
      fault(path);
      return (actual.openSync as (...args: unknown[]) => number)(path, ...rest);
    },
    lstatSync: (path: string, ...rest: unknown[]) => {
      fault(path);
      const result = (actual.lstatSync as (...args: unknown[]) => unknown)(path, ...rest);
      hooks.afterLstat?.(path);
      return result;
    },
    renameSync: (from: string, to: string) => {
      hooks.pathOperations.push(from, to);
      return actual.renameSync(from, to);
    },
    unlinkSync: (path: string) => {
      hooks.pathOperations.push(path);
      if (hooks.unlinkFault?.test(String(path))) throw Object.assign(new Error("EACCES: simulated"), { code: "EACCES" });
      return actual.unlinkSync(path);
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    copyFile: async (from: string, to: string, flags: number) => {
      hooks.beforeCopy?.();
      return actual.copyFile(from, to, flags);
    },
    // The host's own renames, seen like those through node:fs.
    rename: async (from: string, to: string) => {
      hooks.pathOperations.push(from, to);
      return actual.rename(from, to);
    },
    open: async (path: string, ...rest: unknown[]) => {
      hooks.pathOperations.push(String(path));
      const handle = await (actual.open as (...args: unknown[]) => Promise<import("node:fs/promises").FileHandle>)(path, ...rest);
      if (basename(String(path)).endsWith(".part")) {
        // A write may legally take fewer bytes than it was given, or none.
        const write = handle.write.bind(handle) as (buffer: Buffer, offset: number, length: number, position?: number | null) => Promise<{ bytesWritten: number; buffer: Buffer }>;
        Object.assign(handle, {
          write: async (buffer: Buffer, offset: number, length: number, position?: number | null) => {
            if (hooks.writeLimit === null) return write(buffer, offset, length, position);
            if (hooks.writeLimit === 0) return { bytesWritten: 0, buffer };
            return write(buffer, offset, Math.min(length, hooks.writeLimit), position);
          },
        });
      }
      return handle;
    },
  };
});

const { prepareBrowserDownloadStaging, stageBrowserDownload, sweepBrowserDownloadStaging, stagingRefusal, BrowserDownloadStagingError, UNANSWERED_DOWNLOAD_BYTES } =
  await import("../browser-download-staging.js");
const { setLocale } = await import("../../../i18n/index.js");
const { _descriptorFileOperationsForTest, _helperFileOperationsForTest, HeldDirectoryRefusedError, HeldFileHelperStalledError } = await import("../browser-download-files.js");
const managedChildren = await import("../../managed-child-processes.js");
type Root = import("../browser-download-staging.js").BrowserDownloadStagingRoot;
type Observed = import("../browser-download-staging.js").ObservedDownload;
type Files = import("../browser-download-files.js").HeldFileOperations;
type FileIdentity = import("../browser-download-files.js").FileIdentity;
// The step an operation reports while it holds its directories.
type Step = Parameters<Parameters<Files["move"]>[4]>[0];
const { isAdmissionDeniedPath, isSensitivePath } = await import("../../../permissions/sensitive-paths.js");
// The test's own moves and removals never go through the observed calls.
const { renameSync: moveAside, unlinkSync: removeEntry } = await vi.importActual<typeof import("node:fs")>("node:fs");

// The checkout's resources folder, where the native helper for this platform is built (test:prepare).
const RESOURCES = resolve("resources");
const WINDOWS_PATH_KIND = join(RESOURCES, "windows-path-kind", process.arch, "ave-path-kind.exe");

let home: string;
let aveHomeDir: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ave-download-staging-")));
  aveHomeDir = join(home, "ave-home");
  mkdirSync(aveHomeDir);
  vi.stubEnv("AVE_HOME", aveHomeDir);
  hooks.checkFault = null;
  hooks.writeLimit = null;
  hooks.pathOperations = [];
  hooks.unlinkFault = null;
  hooks.afterLstat = null;
  hooks.beforeCopy = null;
  hooks.warnings = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const linkKind = process.platform === "win32" ? "junction" : "dir";
const prepare = (): Root => prepareBrowserDownloadStaging(RESOURCES);

// A download as the browser runs it: it writes to the path it was given, can be paused and resumed, and ends with a state.
function fakeItem(name = "report.pdf") {
  const item = Object.assign(new EventEmitter(), {
    path: "",
    received: 0,
    state: "progressing" as "progressing" | "completed" | "cancelled" | "interrupted",
    setSavePath: vi.fn((path: string) => { item.path = path; }),
    pause: vi.fn(),
    resume: vi.fn(),
    getFilename: () => name,
    getURL: () => `https://files.example/${name}`,
    getURLChain: () => [`https://files.example/${name}`],
    hasUserGesture: () => true,
    getReceivedBytes: () => item.received,
    getTotalBytes: () => item.received,
    getState: () => item.state,
    cancel: vi.fn(() => { if (item.state === "progressing") item.end("cancelled"); }),
    // The browser writes to the staged path and says so; the first write is where the staged file is first seen.
    write: (content: string | Buffer) => { writeFileSync(item.path, content); item.emit("updated", {}, "progressing"); },
    complete: (content: string | Buffer = "data") => { item.write(content); item.end("completed"); },
    end: (state: "completed" | "cancelled" | "interrupted") => { item.state = state; item.emit("done", {}, state); },
  });
  return item;
}

function dialogs() {
  const asked: Array<{ name: string; answer: (path: string | null) => void }> = [];
  const askSavePath = vi.fn((name: string) => new Promise<string | null>((resolve) => { asked.push({ name, answer: resolve }); }));
  return { asked, askSavePath };
}

const settled = afterQueuedCallbacks;
const doneState = (download: { once(event: "done", listener: (event: unknown, state: string) => void): unknown }) =>
  new Promise<string>((resolve) => { download.once("done", (_event, state) => resolve(state)); });
// The state `done` reports, with what it says became of the staged file.
const doneOutcome = (download: Observed) =>
  new Promise<{ state: string; cleanup: string }>((resolve) => { download.once("done", (_event, state, cleanup) => resolve({ state, cleanup })); });
const stagingPath = () => join(aveHomeDir, "browser-downloads");

// A chosen folder on a volume that tunnels names on Windows: a file created or renamed onto a name freed moments ago takes the creation
// time of the file that left it. AVE_TEST_TUNNEL_ROOT names a folder on such a volume; unset, the temp folder is used, which CI keeps on the
// system volume. The probe proves the volume tunnels before a test relies on it, and fails when it does not. Elsewhere it is `home`.
const tunnelled: string[] = [];
afterEach(() => { for (const dir of tunnelled.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function chosenFolder(): string {
  if (process.platform !== "win32") {
    mkdirSync(join(home, "chosen"));
    return join(home, "chosen");
  }
  const dir = realpathSync(mkdtempSync(join(process.env.AVE_TEST_TUNNEL_ROOT || tmpdir(), "ave-download-tunnel-")));
  tunnelled.push(dir);
  const probe = join(dir, "probe");
  const birth = (path: string) => statSync(path, { bigint: true }).birthtimeNs;
  writeFileSync(probe, "");
  const before = birth(probe);
  // Wait, by comparing values, until a new file's creation time differs, so an equal time below can only be a tunnelled one.
  for (let index = 0; ; index += 1) {
    const clock = join(dir, `clock-${index}`);
    writeFileSync(clock, "");
    const later = birth(clock);
    removeEntry(clock);
    if (later !== before) break;
  }
  moveAside(probe, join(dir, "probe-away"));
  writeFileSync(probe, "");
  const same = birth(probe) === before;
  removeEntry(probe);
  removeEntry(join(dir, "probe-away"));
  if (!same) throw new Error(`${dir} is on a volume that does not tunnel names; set AVE_TEST_TUNNEL_ROOT to a folder on one`);
  mkdirSync(join(dir, "chosen"));
  return join(dir, "chosen");
}

// The staging root with some of its file operations replaced: the rest still run for real, natively on macOS and Windows.
const withFiles = (root: Root, change: (files: Files) => Partial<Files>): Root => ({ ...root, files: { ...root.files, ...change(root.files) } });
// Counts the staged file's stamps (each failing when `fail`); `stamped` waits for every stamp begun so far to end.
const countingStamps = (root: Root, fail = false) => {
  const stamps: string[] = [];
  const pending: Promise<unknown>[] = [];
  return { stamps, stamped: () => Promise.allSettled(pending), root: withFiles(root, (files) => ({
    stamp: (folder, name, written) => {
      stamps.push(name);
      const stamping = fail ? Promise.reject(Object.assign(new Error("EIO: simulated"), { code: "EIO" })) : files.stamp(folder, name, written);
      pending.push(stamping);
      return stamping;
    },
  })) };
};
// Every rename reports another volume, so publication takes the real copy through a temporary file.
const acrossVolumes = (root: Root): Root => withFiles(root, () => ({ move: async () => "cross-volume" as const }));
// Runs `at` once, when the operation of that kind reaches `step` with its directories held, right before it acts.
const atStep = (root: Root, operation: "move" | "copy" | "remove", step: Step, at: (detail: { part?: string }) => void): Root =>
  withFiles(root, (files) => {
    let fired = false;
    const wrap = (proceed: (step: Step) => boolean, detail: { part?: string }) => (reached: Step) => {
      if (!fired && reached === step) {
        fired = true;
        at(detail);
      }
      return proceed(reached);
    };
    if (operation === "move") return { move: (from, name, to, target, proceed, stop, staged) => files.move(from, name, to, target, wrap(proceed, {}), stop, staged) };
    if (operation === "copy") {
      return { copy: (from, name, to, target, part, proceed, stop, journal) =>
        files.copy(from, name, to, target, part, wrap(proceed, { part }), stop, journal) };
    }
    return { remove: (directory, name, proceed, stop, staged) => files.remove(directory, name, wrap(proceed, {}), stop, staged) };
  });

// The host names a file only through a held directory: on Linux a /proc/self/fd entry of the held descriptor, and on macOS and Windows
// never at all, since the helper performs every step.
function expectOnlyHeldPathOperations(): void {
  if (process.platform === "linux") for (const path of hooks.pathOperations) expect(path).toMatch(/^\/proc\/self\/fd\/\d+\//);
  else expect(hooks.pathOperations).toEqual([]);
}

/**
 * Move `directory` aside and put a link to `elsewhere` at its path, while an operation holds it or a folder below it. Windows refuses the
 * move, since the held handles share no delete access; elsewhere the move succeeds. Returns where the held directory now is.
 */
function substitute(directory: string, elsewhere: string): string {
  const aside = `${directory}-moved`;
  if (process.platform === "win32") {
    expect(() => moveAside(directory, aside)).toThrow(/EBUSY|EPERM|EACCES/);
    return directory;
  }
  moveAside(directory, aside);
  symlinkSync(elsewhere, directory, linkKind);
  return aside;
}

describe("the staging folder", () => {
  it("is created private under the Ave home, narrowed when it was left wider, and denied to tools", () => {
    const root = prepare();
    expect(root.path).toBe(stagingPath());
    if (process.platform !== "win32") {
      expect(statSync(root.path).mode & 0o777).toBe(0o700);
      chmodSync(root.path, 0o755);
      prepare();
      expect(statSync(root.path).mode & 0o777).toBe(0o700);
    }
    const staged = join(root.path, "0123456789abcdef0123456789abcdef");
    expect(isAdmissionDeniedPath(staged, "read")).not.toBeNull();
    expect(isAdmissionDeniedPath(staged, "write")).not.toBeNull();
    expect(isSensitivePath(staged, "read")).not.toBeNull();
  });

  it("refuses every download when the native helper that moves files is missing, and never falls back to paths", () => {
    const empty = join(home, "no-resources");
    mkdirSync(empty);
    if (process.platform === "linux") {
      // Linux needs no helper: its steps go through the held descriptor itself.
      expect(prepareBrowserDownloadStaging(empty).path).toBe(stagingPath());
      return;
    }
    expect(() => prepareBrowserDownloadStaging(empty)).toThrow(BrowserDownloadStagingError);
    expect(() => prepareBrowserDownloadStaging(empty)).toThrow(/download file helper .+ cannot be used: it is missing/);
    // The private folder is still made, and narrowed, so what confined lanes are denied does not depend on the helper.
    expect(statSync(stagingPath()).isDirectory()).toBe(true);
    if (process.platform !== "win32") {
      chmodSync(stagingPath(), 0o755);
      expect(() => prepareBrowserDownloadStaging(empty)).toThrow(BrowserDownloadStagingError);
      expect(statSync(stagingPath()).mode & 0o777).toBe(0o700);
    }
  });

  it.runIf(process.platform === "darwin")("refuses every download when the helper is there but cannot run", async () => {
    const broken = join(home, "broken-resources");
    const helper = join(broken, "macos-dir-ops", process.arch, "ave-dir-ops");
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, readFileSync(join(RESOURCES, "macos-dir-ops", process.arch, "ave-dir-ops")), { mode: 0o644 });
    const root = prepareBrowserDownloadStaging(broken);
    await expect(sweepBrowserDownloadStaging(root)).rejects.toThrow(BrowserDownloadStagingError);
    await expect(sweepBrowserDownloadStaging(root)).rejects.toThrow(/cannot be used: .*EACCES/);
  });

  it("is refused when it is a link, so the sweep never reaches the folder it points to", () => {
    const elsewhere = join(home, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "keep.txt"), "the user's file");
    symlinkSync(elsewhere, stagingPath(), linkKind);
    expect(() => prepare()).toThrow(BrowserDownloadStagingError);
    expect(readFileSync(join(elsewhere, "keep.txt"), "utf8")).toBe("the user's file");
  });

  it("is refused once a folder above it is swapped for a link to another tree, so nothing there is removed", async () => {
    const root = prepare();
    const other = join(home, "other-tree");
    mkdirSync(join(other, "browser-downloads"), { recursive: true });
    writeFileSync(join(other, "browser-downloads", "keep.txt"), "the user's file");
    moveAside(aveHomeDir, join(home, "ave-home-moved"));
    symlinkSync(other, aveHomeDir, linkKind);
    await expect(sweepBrowserDownloadStaging(root)).rejects.toThrow(BrowserDownloadStagingError);
    expect(() => stageBrowserDownload(fakeItem(), { root, askSavePath: dialogs().askSavePath }, Promise.resolve())).toThrow(BrowserDownloadStagingError);
    expect(readFileSync(join(other, "browser-downloads", "keep.txt"), "utf8")).toBe("the user's file");
  });

  it("removes at boot only the staged files a previous run left behind, and refuses a folder replaced since it was verified", async () => {
    const root = prepare();
    expect(await sweepBrowserDownloadStaging(root)).toBe(0);
    const outside = join(home, "outside-target.txt");
    writeFileSync(outside, "the user's file");
    mkdirSync(join(root.path, "kept"));
    writeFileSync(join(root.path, "0123456789abcdef0123456789abcdef"), "left");
    writeFileSync(join(root.path, "0123456789abcdef0123456789abcdef.crdownload"), "left");
    symlinkSync(outside, join(root.path, "fedcba9876543210fedcba9876543210"));
    expect(await sweepBrowserDownloadStaging(root)).toBe(3);
    expect(readdirSync(root.path)).toEqual(["kept"]);
    expect(readFileSync(outside, "utf8")).toBe("the user's file");
    expectOnlyHeldPathOperations();

    // The verified folder is moved away and a link to another folder put in its place.
    const elsewhere = join(home, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "keep.txt"), "the user's file");
    moveAside(root.path, join(home, "moved"));
    symlinkSync(elsewhere, root.path, linkKind);
    await expect(sweepBrowserDownloadStaging(root)).rejects.toThrow(BrowserDownloadStagingError);
    expect(readFileSync(join(elsewhere, "keep.txt"), "utf8")).toBe("the user's file");
  });
});

describe("a staged download", () => {
  it("writes to an unguessable file in the staging folder and stays paused until its Save dialog is answered", async () => {
    const root = prepare();
    const { asked, askSavePath } = dialogs();
    const first = fakeItem();
    const second = fakeItem();
    stageBrowserDownload(first, { root, askSavePath }, Promise.resolve());
    stageBrowserDownload(second, { root, askSavePath }, Promise.resolve());
    expect(dirname(first.path)).toBe(root.path);
    expect(basename(first.path)).toMatch(/^[0-9a-f]{32}$/);
    expect(first.path).not.toBe(second.path);
    expect(first.pause).toHaveBeenCalledOnce();
    await settled();
    expect(first.resume).not.toHaveBeenCalled();
    asked[0]?.answer(join(home, "report.pdf"));
    await settled();
    expect(first.resume).toHaveBeenCalledOnce();
  });

  it("shows concurrent downloads' Save dialogs one at a time and saves both where the user chose", async () => {
    const root = prepare();
    const { asked, askSavePath } = dialogs();
    const first = fakeItem("one.bin");
    const second = fakeItem("two.bin");
    const one = stageBrowserDownload(first, { root, askSavePath }, Promise.resolve());
    const two = stageBrowserDownload(second, { root, askSavePath }, one.answered.then(() => undefined));
    const firstDone = doneOutcome(one.download);
    const secondDone = doneOutcome(two.download);
    await settled();
    expect(asked.map((dialog) => dialog.name)).toEqual(["one.bin"]);
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    asked[0]?.answer(join(chosen, "one.bin"));
    await one.answered;
    await settled();
    expect(asked.map((dialog) => dialog.name)).toEqual(["one.bin", "two.bin"]);
    asked[1]?.answer(join(chosen, "two.bin"));
    await settled();
    second.complete("second file");
    first.complete("first file");
    expect(await secondDone).toEqual({ state: "completed", cleanup: "removed" });
    expect(await firstDone).toEqual({ state: "completed", cleanup: "removed" });
    expect(readFileSync(join(chosen, "one.bin"), "utf8")).toBe("first file");
    expect(readFileSync(join(chosen, "two.bin"), "utf8")).toBe("second file");
    expect(one.download.getSavePath()).toBe(join(chosen, "one.bin"));
    expect(readdirSync(root.path)).toEqual([]);
    expectOnlyHeldPathOperations();
  });

  it("removes the staged file and reports cancelled when the dialog is closed without a path", async () => {
    const root = prepare();
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    item.write("partial");
    await settled();
    asked[0]?.answer(null);
    expect(await staged.answered).toBe(false);
    expect(await done).toEqual({ state: "cancelled", cleanup: "removed" });
    expect(item.cancel).toHaveBeenCalledOnce();
    expect(existsSync(item.path)).toBe(false);
    expectOnlyHeldPathOperations();
  });

  it("removes the staged file and reports the failure when the download fails before its turn", async () => {
    const root = prepare();
    const { asked, askSavePath } = dialogs();
    let release!: () => void;
    const failing = fakeItem();
    const staged = stageBrowserDownload(failing, { root, askSavePath }, new Promise<void>((resolve) => { release = resolve; }));
    const done = doneOutcome(staged.download);
    failing.write("partial");
    failing.end("interrupted");
    expect(await done).toEqual({ state: "interrupted", cleanup: "removed" });
    expect(existsSync(failing.path)).toBe(false);
    release();
    expect(await staged.answered).toBe(false);
    expect(asked).toHaveLength(0);
  });

  it("stops a download that keeps writing before its dialog is answered, without touching another", async () => {
    const root = prepare();
    const { askSavePath } = dialogs();
    const onOverLimit = vi.fn();
    const runaway = fakeItem("runaway.bin");
    const quiet = fakeItem("quiet.bin");
    const stopped = stageBrowserDownload(runaway, { root, askSavePath, onOverLimit }, new Promise(() => {}));
    const other = stageBrowserDownload(quiet, { root, askSavePath, onOverLimit }, new Promise(() => {}));
    const done = doneState(stopped.download);
    writeFileSync(runaway.path, "partial");
    writeFileSync(quiet.path, "partial");
    runaway.received = UNANSWERED_DOWNLOAD_BYTES + 1;
    runaway.emit("updated", {}, "progressing");
    expect(await done).toBe("interrupted");
    expect(runaway.cancel).toHaveBeenCalledOnce();
    expect(onOverLimit).toHaveBeenCalledOnce();
    expect(existsSync(runaway.path)).toBe(false);
    let otherEnded = false;
    other.download.once("done", () => { otherEnded = true; });
    await settled();
    expect(quiet.cancel).not.toHaveBeenCalled();
    expect(otherEnded).toBe(false);
    expect(existsSync(quiet.path)).toBe(true);
  });

  it("refuses a destination that is a link, or whose folder was replaced after the answer, and writes nothing through it", async () => {
    const root = prepare();
    const target = join(home, "target.txt");
    writeFileSync(target, "the user's file");
    const chosen = join(home, "chosen");
    mkdirSync(chosen);

    // A link at the chosen name.
    const linked = fakeItem();
    const first = dialogs();
    const one = stageBrowserDownload(linked, { root, askSavePath: first.askSavePath }, Promise.resolve());
    const oneDone = doneState(one.download);
    symlinkSync(target, join(chosen, "linked.pdf"));
    await settled();
    first.asked[0]?.answer(join(chosen, "linked.pdf"));
    expect(await oneDone).toBe("interrupted");

    // A link planted at the name after the answer, before the file is put in place.
    const planted = fakeItem();
    const second = dialogs();
    const two = stageBrowserDownload(planted, { root, askSavePath: second.askSavePath }, Promise.resolve());
    const twoDone = doneState(two.download);
    await settled();
    second.asked[0]?.answer(join(chosen, "planted.pdf"));
    await settled();
    symlinkSync(target, join(chosen, "planted.pdf"));
    planted.complete("page data");
    expect(await twoDone).toBe("interrupted");

    // The chosen folder replaced by a link after the answer.
    const moved = fakeItem();
    const third = dialogs();
    const three = stageBrowserDownload(moved, { root, askSavePath: third.askSavePath }, Promise.resolve());
    const threeDone = doneState(three.download);
    await settled();
    third.asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    const elsewhere = join(home, "elsewhere");
    mkdirSync(elsewhere);
    moveAside(chosen, join(home, "chosen-moved"));
    symlinkSync(elsewhere, chosen, linkKind);
    moved.complete("page data");
    expect(await threeDone).toBe("interrupted");

    expect(readFileSync(target, "utf8")).toBe("the user's file");
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(readdirSync(root.path)).toEqual([]);
  });

  it.each([false, true])("publishes across volumes with an existing target: %s", async (existing) => {
    const root = acrossVolumes(prepare());
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    await settled();
    const chosen = chosenFolder();
    if (existing) writeFileSync(join(chosen, "report.pdf"), "old bytes");
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    item.complete("across");
    expect(await done).toEqual({ state: "completed", cleanup: "removed" });
    expect(readFileSync(join(chosen, "report.pdf"), "utf8")).toBe("across");
    expect(readdirSync(chosen)).toEqual(["report.pdf"]);
    expect(readdirSync(root.path)).toEqual([]);
    expectOnlyHeldPathOperations();
  });

  it("persists the creation time a replacement published after its commit rename before it resolves the record", async () => {
    const events: string[] = [];
    const root = withFiles(acrossVolumes(prepare()), (files) => ({
      writeRecord: async (folder, name, body) => {
        const { published } = JSON.parse(body.toString("utf8")) as { published?: { evidence: string } };
        events.push(published === undefined ? "write" : `write published ${published.evidence}`);
        return files.writeRecord(folder, name, body);
      },
      removeRecord: async (folder, name, stamp) => {
        events.push("remove");
        return files.removeRecord(folder, name, stamp);
      },
    }));
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    await settled();
    const chosen = chosenFolder();
    writeFileSync(join(chosen, "report.pdf"), "old bytes");
    const old = statSync(join(chosen, "report.pdf"), { bigint: true });
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    item.complete("new bytes");
    expect(await done).toEqual({ state: "completed", cleanup: "removed" });
    const now = statSync(join(chosen, "report.pdf"), { bigint: true });
    const windows = process.platform === "win32";
    // Tunnelling handed the committed name the old file's creation time.
    if (windows) expect(now.birthtimeNs).toBe(old.birthtimeNs);
    expect(events).toEqual(["write", `write published ${windows ? "creation" : "birth"}:${now.birthtimeNs + (windows ? 11644473600000000000n : 0n)}`,
      "remove", "remove"]);
    expect(readdirSync(chosen)).toEqual(["report.pdf"]);
    expect(await root.files.listRecords(root)).toEqual([]);
  });

  it("keeps a replacement saved when the identity it published after its commit rename cannot be recorded", async () => {
    let refused = 0;
    const root = withFiles(acrossVolumes(prepare()), (files) => ({
      writeRecord: async (folder, name, body) => {
        if ((JSON.parse(body.toString("utf8")) as { published?: unknown }).published !== undefined) {
          refused += 1;
          throw new Error("EIO: simulated");
        }
        return files.writeRecord(folder, name, body);
      },
    }));
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    await settled();
    const chosen = chosenFolder();
    writeFileSync(join(chosen, "report.pdf"), "old bytes");
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    item.complete("new bytes");
    expect(await done).toEqual({ state: "completed", cleanup: "removed" });
    expect(readFileSync(join(chosen, "report.pdf"), "utf8")).toBe("new bytes");
    expect(readdirSync(chosen)).toEqual(["report.pdf"]);
    // The helper published the replacement, so the failing write was reached.
    expect(refused).toBe(1);
  });

  it.each([false, true])("restart preserves the original and handles an occupied target: %s", async (occupied) => {
    const prepared = prepare();
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    const target = join(chosen, "report.pdf");
    const hidden = ".0123456789abcdef0123456789abcdef.removing";
    const hiddenPath = join(chosen, hidden);
    const alias = join(chosen, "alias.pdf");
    const content = Buffer.from("old bytes");
    writeFileSync(hiddenPath, content);
    linkSync(hiddenPath, alias);
    const auxiliary = "original auxiliary data";
    const attribute = "user.ave";
    const windows = process.platform === "win32";
    const darwin = process.platform === "darwin";
    const libc = windows ? null : (createRequire(import.meta.url)("koffi") as typeof import("koffi"))
      .load(darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6");
    if (libc === null) writeFileSync(`${hiddenPath}:original`, auxiliary);
    else {
      const setAttribute = libc.func(darwin ? "int setxattr(const char *, const char *, const void *, size_t, uint32_t, int)"
        : "int setxattr(const char *, const char *, const void *, size_t, int)");
      const data = Buffer.from(auxiliary);
      expect(setAttribute(hiddenPath, attribute, data, data.length, ...(darwin ? [0, 0] : [0]))).toBe(0);
    }
    const stamp = new Date("2003-01-01T00:00:00Z");
    utimesSync(hiddenPath, stamp, stamp);
    const original = statSync(hiddenPath, { bigint: true });
    const folder = statSync(chosen, { bigint: true });
    const [facts] = windows ? JSON.parse(execFileSync(WINDOWS_PATH_KIND, ["--pin", hiddenPath], { encoding: "utf8" })) : [];
    const dev = String(windows ? BigInt(facts.volumeSerial) : original.dev);
    const ino = String(windows ? BigInt(facts.fileId) : original.ino);
    const epoch = windows ? 11644473600000000000n : 0n;
    const digest = createHash("sha256").update(content).digest("hex");
    const evidence = `${windows ? "creation" : "birth"}:${original.birthtimeNs + epoch}`;
    await prepared.files.writeRecord(prepared, `${"a".repeat(32)}.cleanup.json`, Buffer.from(JSON.stringify({
      folder: { path: chosen, dev: String(folder.dev), ino: String(folder.ino) },
      part: `.${"b".repeat(32)}.part`,
      target: "report.pdf",
      at: hidden,
      identity: { kind: "helper", dev, ino, evidence, verdict: "mismatch", observed: {
        file: { dev, ino, evidence },
        content: { size: String(original.size), mtimeNs: String(original.mtimeNs + epoch), head: digest, tail: digest },
      } },
    })));
    if (occupied) writeFileSync(target, "competing bytes");

    const restarted = prepare();
    await sweepBrowserDownloadStaging(restarted);

    const recovered = occupied ? hiddenPath : target;
    expect(readFileSync(recovered)).toEqual(content);
    expect(statSync(recovered, { bigint: true })).toMatchObject({ ino: original.ino, mtimeNs: original.mtimeNs, nlink: 2n });
    expect(statSync(alias, { bigint: true }).ino).toBe(original.ino);
    if (libc === null) {
      const [actual] = JSON.parse(execFileSync(WINDOWS_PATH_KIND, ["--pin", recovered], { encoding: "utf8" }));
      expect(actual.fileId).toBe(facts.fileId);
      expect(readFileSync(`${recovered}:original`, "utf8")).toBe(auxiliary);
    } else {
      const getAttribute = libc.func(darwin ? "intptr_t getxattr(const char *, const char *, void *, size_t, uint32_t, int)"
        : "intptr_t getxattr(const char *, const char *, void *, size_t)");
      const data = Buffer.alloc(Buffer.byteLength(auxiliary));
      expect(getAttribute(recovered, attribute, data, data.length, ...(darwin ? [0, 0] : []))).toBe(data.length);
      expect(data.toString()).toBe(auxiliary);
      libc.unload();
    }
    if (occupied) expect(readFileSync(target, "utf8")).toBe("competing bytes");
    else expect(existsSync(hiddenPath)).toBe(false);
    expect(await restarted.files.listRecords(restarted)).toHaveLength(occupied ? 1 : 0);
  });

  // "after commit" and "after retirement" stop between the commit rename and persisting the creation time it published, so only the
  // pre-rename record binds the writer: its file ID and volume. "published birth mismatch" persisted a published creation time the
  // target does not have.
  it.each(["before move", "after move", "after commit", "after retirement", "competing target", "replaced part", "writer birth mismatch", "missing writer birth", "published birth mismatch", "part reader", "restored target with pending part"] as const)("restarts after a stopped replacement: %s", async (boundary) => {
    const prepared = prepare();
    const chosen = chosenFolder();
    const target = join(chosen, "report.pdf");
    writeFileSync(target, "old bytes");
    const windows = process.platform === "win32";
    const epoch = windows ? 11644473600000000000n : 0n;
    const fileId = (path: string): FileIdentity => {
      const info = statSync(path, { bigint: true });
      const [facts] = windows ? JSON.parse(execFileSync(WINDOWS_PATH_KIND, ["--pin", path], { encoding: "utf8" })) : [];
      return { dev: windows ? BigInt(facts.volumeSerial) : info.dev, ino: windows ? BigInt(facts.fileId) : info.ino,
        evidence: { class: windows ? "creation" : "birth", value: String(info.birthtimeNs + epoch) } };
    };
    const original = statSync(target, { bigint: true });
    const identity = fileId(target);
    let hidden = "";
    let partPath = "";
    let writer: ReturnType<typeof fileId> | undefined;
    // Windows binds a renamed writer by its file ID and volume, since tunnelling may have changed its creation time; POSIX keeps birth.
    const unverifiedWriter = boundary === "missing writer birth" || boundary === "published birth mismatch" ||
      (boundary === "writer birth mismatch" && !windows);
    const committed = boundary === "after commit" || boundary === "after retirement" || boundary === "writer birth mismatch" || unverifiedWriter;
    const root = withFiles(acrossVolumes(prepared), () => ({
      copy: async (_from, _name, _to, _target, part, _proceed, _stop, journal) => {
        if (!journal) throw new Error("missing write-ahead record");
        hidden = journal.hidden;
        partPath = join(chosen, part);
        writeFileSync(partPath, "new bytes");
        writer = fileId(partPath);
        if (boundary === "writer birth mismatch" && writer.evidence !== null) {
          writer = { ...writer, evidence: { ...writer.evidence, value: String(BigInt(writer.evidence.value) + 100n) } };
        }
        if (boundary === "missing writer birth") writer = { ...writer, evidence: null };
        await journal.write(identity, writer);
        if (boundary === "replaced part") {
          moveAside(partPath, join(chosen, "held-by-test"));
          writeFileSync(partPath, "an unrelated file");
        } else if (boundary === "restored target with pending part") {
          journal.resolved();
        } else if (boundary !== "before move") {
          moveAside(target, join(chosen, hidden));
        }
        if (committed) moveAside(partPath, target);
        if (boundary === "published birth mismatch") {
          const published = fileId(target);
          await journal.published({ ...published, evidence: { class: windows ? "creation" : "birth", value: String(BigInt(published.evidence?.value ?? "0") + 100n) } });
        }
        if (boundary === "after retirement") removeEntry(join(chosen, hidden));
        if (boundary === "competing target") writeFileSync(target, "competing bytes");
        throw new Error("copy process stopped");
      },
    }));
    const item = fakeItem();
    const { asked, askSavePath } = dialogs();
    const { download } = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(download);
    await settled();
    asked[0]?.answer(target);
    await settled();
    item.complete("new bytes");
    expect(await done).toEqual({ state: "interrupted", cleanup: "removed" });
    const records = await prepared.files.listRecords(prepared);
    expect(records).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(prepared.path, records[0] ?? ""), "utf8"))).toMatchObject({
      session: basename(partPath).slice(1, -5), at: hidden, target: "report.pdf",
      identity: { dev: String(identity.dev), ino: String(identity.ino), evidence: `${identity.evidence?.class}:${identity.evidence?.value}` },
      writer: { dev: String(writer?.dev), ino: String(writer?.ino) },
    });

    const restarted = withFiles(prepare(), (files) => ({
      removeRecord: async (folder, name, stamp) => {
        if (name === records[0]) expect(existsSync(partPath)).toBe(false);
        return files.removeRecord(folder, name, stamp);
      },
    }));
    if ((boundary === "part reader" || boundary === "restored target with pending part") && windows) {
      const reader = openSync(partPath, "r");
      try {
        await sweepBrowserDownloadStaging(restarted);
        expect(await restarted.files.listRecords(restarted)).toEqual(records);
        expect(readdirSync(chosen)).toContain(basename(partPath));
      } finally {
        closeSync(reader);
      }
    }
    await sweepBrowserDownloadStaging(restarted);
    if (unverifiedWriter) {
      expect(readFileSync(target, "utf8")).toBe("new bytes");
      expect(readFileSync(join(chosen, hidden), "utf8")).toBe("old bytes");
      expect(await restarted.files.listRecords(restarted)).toEqual(records);
    } else if (boundary === "competing target") {
      expect(readFileSync(target, "utf8")).toBe("competing bytes");
      expect(statSync(join(chosen, hidden), { bigint: true }).ino).toBe(original.ino);
      expect(await restarted.files.listRecords(restarted)).toEqual(records);
    } else if (boundary === "replaced part") {
      expect(readFileSync(target, "utf8")).toBe("old bytes");
      expect(readFileSync(partPath, "utf8")).toBe("an unrelated file");
      expect(await restarted.files.listRecords(restarted)).toEqual(records);
    } else {
      expect(readFileSync(target, "utf8")).toBe(committed ? "new bytes" : "old bytes");
      if (!committed) expect(statSync(target, { bigint: true }).ino).toBe(original.ino);
      expect(existsSync(join(chosen, hidden))).toBe(false);
      expect(existsSync(partPath)).toBe(false);
      expect(await restarted.files.listRecords(restarted)).toEqual([]);
    }
  });

  it("discards an unverifiable cleanup record in the verified staging folder", async () => {
    const root = prepare();
    const name = `${"a".repeat(32)}.cleanup.json`;
    await root.files.writeRecord(root, name, Buffer.from('{"invalid":true}'));
    expect(await sweepBrowserDownloadStaging(root)).toBe(1);
    expect(await root.files.listRecords(root)).toEqual([]);
  });

  it("preserves the record that replaces rejected bytes at the same name", async () => {
    const root = prepare();
    const name = `${"a".repeat(32)}.cleanup.json`;
    const path = join(root.path, name);
    const replacement = Buffer.from('{"replacement":true}');
    await root.files.writeRecord(root, name, Buffer.from('{"invalid":true}'));
    const staged = withFiles(root, (files) => ({
      readRecord: async (...args) => {
        const bytes = await files.readRecord(...args);
        if (existsSync(path)) moveAside(path, join(home, "rejected-record"));
        writeFileSync(path, replacement, { flag: "wx" });
        return bytes;
      },
    }));
    await sweepBrowserDownloadStaging(staged);
    expect(readFileSync(path)).toEqual(replacement);
    expect(await root.files.listRecords(root)).toEqual([name]);
  });

  it.runIf(process.platform === "darwin" || process.platform === "linux").each(["commit", "restore", "occupied"] as const)(
    "preserves old bytes and handles the record after replacement failure: %s",
    async (failure) => {
      const prepared = prepare();
      const chosen = join(home, "chosen");
      mkdirSync(chosen);
      const target = join(chosen, "report.pdf");
      const files = process.platform === "darwin"
        ? _helperFileOperationsForTest(macHelper(failure === "occupied" ? "-copy-occupied" : `-copy-${failure}-failure`))
        // The seam runs before every rename, the copy's own cleanup of its temporary file included; only the renames into the target fail.
        : _descriptorFileOperationsForTest((from, to) => {
          if (to !== "report.pdf") return;
          if (failure === "occupied") {
            if (from.endsWith(".part")) writeFileSync(target, "competing bytes");
          } else if (from.endsWith(".part") || failure === "restore") {
            throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
          }
        });
      const root = acrossVolumes({ ...prepared, files });
      writeFileSync(target, "old bytes");
      const item = fakeItem();
      const { asked, askSavePath } = dialogs();
      const { download } = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
      const done = doneOutcome(download);
      await settled();
      asked[0]?.answer(target);
      await settled();
      item.complete("new bytes");
      expect(await done).toEqual({ state: "interrupted", cleanup: "removed" });
      if (failure === "commit") {
        expect(readdirSync(chosen)).toEqual(["report.pdf"]);
        expect(readFileSync(target, "utf8")).toBe("old bytes");
        expect(readdirSync(root.path)).toEqual([]);
        return;
      }
      const hidden = readdirSync(chosen).find((name) => name.endsWith(".removing")) ?? "";
      expect(readdirSync(chosen)).toHaveLength(failure === "occupied" ? 2 : 1);
      expect(hidden).toMatch(/^\.[0-9a-f]{32}\.removing$/u);
      expect(readFileSync(join(chosen, hidden), "utf8")).toBe("old bytes");
      const [record = ""] = readdirSync(root.path);
      expect(record).toMatch(/\.cleanup\.json$/u);
      expect(JSON.parse(readFileSync(join(root.path, record), "utf8"))).toMatchObject({ at: hidden, target: "report.pdf" });
      await sweepBrowserDownloadStaging(prepared);
      if (failure === "occupied") {
        expect(readFileSync(target, "utf8")).toBe("competing bytes");
        expect(readFileSync(join(chosen, hidden), "utf8")).toBe("old bytes");
        expect(await prepared.files.listRecords(prepared)).toHaveLength(1);
        return;
      }
      expect(readFileSync(target, "utf8")).toBe("old bytes");
      expect(readdirSync(chosen)).toEqual(["report.pdf"]);
      expect(readdirSync(root.path)).toEqual([]);
    },
  );

  it.each(["create", "commit"] as const)("answers a cancel during a cross-volume copy (at %s) only once the copy has stopped, leaving nothing at the chosen path", async (when) => {
    const prepared = acrossVolumes(prepare());
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const states: string[] = [];
    let reportedBeforeCopyStopped = true;
    let download!: import("../browser-download-staging.js").ObservedDownload;
    const root = atStep(prepared, "copy", when === "create" ? "ready" : "copied", () => {
      download.cancel();
      reportedBeforeCopyStopped = states.length > 0;
    });
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    download = staged.download;
    const done = doneState(staged.download).then((state) => { states.push(state); return state; });
    await settled();
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    item.complete("x".repeat(3 * 1024 * 1024));
    expect(await done).toBe("cancelled");
    expect(reportedBeforeCopyStopped).toBe(false);
    expect(staged.download.getSavePath()).toBe("");
    expect(readdirSync(chosen)).toEqual([]);
    expect(readdirSync(prepared.path)).toEqual([]);
  });

  it("refuses to stage once the folder was replaced since it was verified", () => {
    const root = prepare();
    moveAside(root.path, join(home, "moved"));
    mkdirSync(root.path);
    expect(() => stageBrowserDownload(fakeItem(), { root, askSavePath: dialogs().askSavePath }, Promise.resolve())).toThrow(BrowserDownloadStagingError);
  });
});

// A removal of the staged file that does not succeed: `done` says so, and the next start's sweep removes what was left.
describe("what `done` reports when the staged file cannot be removed", () => {
  const failingRemoval = (root: Root, error: Error): Root => withFiles(root, () => ({ remove: async () => { throw error; } }));
  const faults = [
    ["the removal fails", () => Object.assign(new Error("EIO: simulated"), { code: "EIO" }), "remove-failed"],
    ["its helper is killed and seen to end", () => new HeldFileHelperStalledError("/helper", "said nothing for 1 ms", false), "remove-failed"],
    ["its helper is killed but not seen to end", () => new HeldFileHelperStalledError("/helper", "said nothing for 1 ms", true), "helper-still-running"],
  ] as const;

  const STAGED_REPLACED = "a staged browser download was left in place: another file now has its name";
  const STAGING_UNVERIFIED = "a staged browser download was left in place: its folder cannot be verified";
  const UNSTAMPED_LEFT = "a staged browser download was left in place: it was never identified; the next start removes it";
  // The cleanup `done` reports, with the reason a staged file was left.
  const doneWithReason = (download: Observed) => new Promise<{ state: string; cleanup: string; reason?: string }>((resolve) => {
    download.once("done", (_event, state, cleanup, reason) => resolve({ state, cleanup, ...(reason === undefined ? {} : { reason }) }));
  });

  it("stamps the staged file when the browser first writes it, and later removes only that file", async () => {
    const prepared = prepare();
    const { stamps, stamped, root } = countingStamps(prepared);
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath: dialogs().askSavePath }, new Promise(() => {}));
    const done = doneWithReason(staged.download);
    item.write("partial");
    await stamped();
    expect(stamps).toEqual([basename(item.path)]);
    // Another file put at the staged name after that is not the file the download wrote, so its removal is refused.
    moveAside(item.path, join(home, "first-file"));
    writeFileSync(item.path, "another file");
    staged.download.cancel();
    expect(await done).toEqual({ state: "cancelled", cleanup: "remove-failed" });
    expect(readFileSync(item.path, "utf8")).toBe("another file");
    expect(stamps).toHaveLength(1);
    expect(hooks.warnings).toContain(STAGED_REPLACED);
    expect(hooks.warnings).not.toContain(STAGING_UNVERIFIED);
  });

  it("leaves a staged file it never saw the browser write, and never stamps it by name to remove it", async () => {
    const prepared = prepare();
    const { stamps, root } = countingStamps(prepared);
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath: dialogs().askSavePath }, new Promise(() => {}));
    const done = doneWithReason(staged.download);
    writeFileSync(item.path, "written unseen");
    staged.download.cancel();
    expect(await done).toEqual({ state: "cancelled", cleanup: "left", reason: "unstamped" });
    expect(readFileSync(item.path, "utf8")).toBe("written unseen");
    expect(readdirSync(prepared.path)).toEqual([basename(item.path)]);
    expect(stamps.length).toBeLessThanOrEqual(1);
    expect(hooks.warnings).toContain(UNSTAMPED_LEFT);
  });

  it("stamps a staged file that is not there yet at most once in a while, and again once the download completes", async () => {
    const prepared = prepare();
    const stamps: string[] = [];
    const root = withFiles(prepared, (files) => ({
      stamp: async (folder, name) => {
        stamps.push(name);
        return existsSync(join(folder.path, name)) ? files.stamp(folder, name) : null;
      },
    }));
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    await settled();
    mkdirSync(join(home, "chosen"));
    asked[0]?.answer(join(home, "chosen", "report.pdf"));
    await settled();
    for (let index = 0; index < 5; index += 1) {
      item.emit("updated", {}, "progressing");
      await settled();
    }
    expect(stamps).toHaveLength(1);
    item.complete("whole");
    expect(await done).toEqual({ state: "completed", cleanup: "removed" });
    expect(stamps).toHaveLength(2);
    expect(readFileSync(join(home, "chosen", "report.pdf"), "utf8")).toBe("whole");
  });

  it("stamps a staged file again once its pause has passed, even after the wall clock was set back", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    try {
      const prepared = prepare();
      const stamps: string[] = [];
      const root = withFiles(prepared, (files) => ({
        stamp: async (folder, name) => {
          stamps.push(name);
          return existsSync(join(folder.path, name)) ? files.stamp(folder, name) : null;
        },
      }));
      const { asked, askSavePath } = dialogs();
      const item = fakeItem();
      const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
      const done = doneOutcome(staged.download);
      await settled();
      mkdirSync(join(home, "chosen"));
      asked[0]?.answer(join(home, "chosen", "report.pdf"));
      await settled();
      item.emit("updated", {}, "progressing");
      await settled();
      expect(stamps).toHaveLength(1);
      vi.setSystemTime(Date.now() - 3_600_000);
      vi.advanceTimersByTime(1_001);
      item.emit("updated", {}, "progressing");
      await settled();
      expect(stamps).toHaveLength(2);
      item.complete("whole");
      expect(await done).toEqual({ state: "completed", cleanup: "removed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["cancelled", "completed"] as const)("leaves a %s download's staged file whose stamp failed, without stamping it again", async (ending) => {
    const prepared = prepare();
    const { stamps, root } = countingStamps(prepared, true);
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneWithReason(staged.download);
    item.write("partial");
    await settled();
    if (ending === "cancelled") {
      staged.download.cancel();
    } else {
      const chosen = join(home, "chosen");
      mkdirSync(chosen);
      asked[0]?.answer(join(chosen, "report.pdf"));
      await settled();
      item.complete("whole");
    }
    expect(await done).toEqual({ state: ending === "cancelled" ? "cancelled" : "interrupted", cleanup: "left", reason: "stamp-failed" });
    expect(stamps).toHaveLength(1);
    expect(existsSync(item.path)).toBe(true);
  });

  // The helper may answer `cancelled` though it was let proceed; nothing is claimed removed.
  it("reports a closed dialog's staged file as not removed when its removal answers cancelled", async () => {
    const prepared = prepare();
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const root = withFiles(prepared, () => ({ remove: async () => "cancelled" as const }));
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    item.write("partial");
    await settled();
    asked[0]?.answer(null);
    expect(await done).toEqual({ state: "cancelled", cleanup: "remove-failed" });
    expect(readdirSync(prepared.path)).toEqual([basename(item.path)]);
  });

  it.each(faults.flatMap(([label, fault, cleanup]) => (["cancelled", "completed"] as const).map(state => ({ label, fault, cleanup, state }))))("reports $state with the staged file left behind when $label", async ({ fault, cleanup, state }) => {
    const prepared = prepare();
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const saving = state === "completed";
    const root = failingRemoval(prepared, fault());
    const staged = stageBrowserDownload(item, { root: saving ? acrossVolumes(root) : root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    if (!saving) item.write("partial");
    await settled();
    const chosen = join(home, "chosen", "report.pdf");
    if (saving) mkdirSync(join(home, "chosen"));
    asked[0]?.answer(saving ? chosen : null);
    if (saving) {
      await settled();
      item.complete("across");
    }
    expect(await done).toEqual({ state, cleanup });
    if (saving) expect(readFileSync(chosen, "utf8")).toBe("across");
    expect(readdirSync(prepared.path)).toEqual([basename(item.path)]);
    expect(await sweepBrowserDownloadStaging(prepared)).toBe(1);
    expect(readdirSync(prepared.path)).toEqual([]);
  });

  it("saves a completed download whose stamp in flight at completion began before the staged file existed", async () => {
    const prepared = prepare();
    let first = true;
    const root = withFiles(prepared, (files) => ({
      stamp: async (folder, name) => {
        if (!first) return files.stamp(folder, name);
        first = false;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return null;
      },
    }));
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    await settled();
    mkdirSync(join(home, "chosen"));
    asked[0]?.answer(join(home, "chosen", "report.pdf"));
    await settled();
    item.emit("updated", {}, "progressing");
    item.complete("whole");
    expect(await done).toEqual({ state: "completed", cleanup: "removed" });
    expect(readFileSync(join(home, "chosen", "report.pdf"), "utf8")).toBe("whole");
  });

  // The browser may first reserve the staged name with an empty file and then rename the file it is writing over it.
  const replacePlaceholder = (path: string, content: string) => {
    writeFileSync(`${path}.partial`, content);
    moveAside(`${path}.partial`, path);
  };
  const answered = async (root: Root, item: ReturnType<typeof fakeItem>) => {
    const { asked, askSavePath } = dialogs();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    await settled();
    mkdirSync(join(home, "chosen"));
    asked[0]?.answer(join(home, "chosen", "report.pdf"));
    await settled();
    return doneOutcome(staged.download);
  };

  it("saves a download whose staged name first held the browser's empty placeholder", async () => {
    const { root, stamped } = countingStamps(prepare());
    const item = fakeItem();
    const staged = answered(root, item);
    await settled();
    await settled();
    item.write("");
    await settled();
    await stamped();
    replacePlaceholder(item.path, "whole");
    item.end("completed");
    expect(await staged).toEqual({ state: "completed", cleanup: "removed" });
    expect(readFileSync(join(home, "chosen", "report.pdf"), "utf8")).toBe("whole");
  });

  it("saves a download that really is empty", async () => {
    const item = fakeItem();
    const staged = answered(prepare(), item);
    await settled();
    await settled();
    item.complete("");
    expect(await staged).toEqual({ state: "completed", cleanup: "removed" });
    expect(readFileSync(join(home, "chosen", "report.pdf"), "utf8")).toBe("");
  });

  it("still refuses a completed download whose staged file was replaced after its content was first seen", async () => {
    const { root, stamped } = countingStamps(prepare());
    const item = fakeItem();
    const staged = answered(root, item);
    await settled();
    await settled();
    item.write("part");
    await settled();
    await stamped();
    replacePlaceholder(item.path, "another file");
    item.end("completed");
    expect(await staged).toEqual({ state: "interrupted", cleanup: "remove-failed" });
    expect(existsSync(join(home, "chosen", "report.pdf"))).toBe(false);
    expect(readFileSync(item.path, "utf8")).toBe("another file");
  });
});

// A cross-volume copy whose helper stalled and was not seen to end (browser-download-files.test.ts drives that helper): the native helper
// removes its recorded temporary file once that helper ends, or at the next start, and only while it is still the file the copy wrote.
describe("a stalled copy's temporary file, removed through the native helper", () => {
  const stalledCopy = async () => {
    const prepared = prepare();
    let end!: () => void;
    const exited = new Promise<void>((resolve) => { end = resolve; });
    const removed: string[] = [];
    let onRemoved = (): void => {};
    const root = withFiles(acrossVolumes(prepared), (files) => ({
      copy: async (_from, _name, to, _target, part) => {
        const path = join(to.path, part);
        writeFileSync(path, "partial copy");
        const info = statSync(path, { bigint: true });
        let partFile: FileIdentity = { dev: info.dev, ino: info.ino, evidence: { class: "birth", value: String(info.birthtimeNs) } };
        if (process.platform === "win32") {
          const [facts] = JSON.parse(execFileSync(WINDOWS_PATH_KIND, ["--pin", path], { encoding: "utf8", windowsHide: true })) as
            { volumeSerial: string; fileId: string }[];
          if (facts === undefined) throw new Error("fixture file identity not available");
          partFile = { dev: BigInt(facts.volumeSerial), ino: BigInt(facts.fileId),
            evidence: { class: "creation", value: String(info.birthtimeNs + 11644473600000000000n) } };
        }
        const error = new HeldFileHelperStalledError("/helper", "did not end within 1 ms of being stopped", true);
        Object.assign(error, { passed: "ready", partialCopy: "left", exited, partFile });
        throw error;
      },
      removeRecord: async (directory, name, stamp) => {
        try {
          return await files.removeRecord(directory, name, stamp);
        } finally {
          removed.push(name);
          onRemoved();
        }
      },
    }));
    const removalOf = (name: string) => new Promise<void>((resolve) => {
      const check = (): void => { if (removed.includes(name)) resolve(); else onRemoved = check; };
      check();
    });
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    await settled();
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    item.complete("across");
    expect(await done).toEqual({ state: "interrupted", cleanup: "part-left" });
    const [part] = readdirSync(chosen);
    const records = readdirSync(prepared.path);
    expect(records).toEqual([expect.stringMatching(/^[0-9a-f]{32}\.cleanup\.json$/u)]);
    return { prepared, chosen, part: join(chosen, part ?? ""), record: records[0] ?? "", end, removalOf };
  };

  it("sees the temporary file's identity while the native helper still holds it", async () => {
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    let identity: bigint | undefined;
    const root = atStep(acrossVolumes(prepare()), "copy", "copied", ({ part }) => { identity = statSync(join(chosen, part ?? ""), { bigint: true }).ino; });
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    await settled();
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    item.complete("across");
    expect(await done).toEqual({ state: "completed", cleanup: "removed" });
    expect(identity).toBeGreaterThan(0n);
  });

  it("removes it once the stalled helper is seen to end, and then its record", async () => {
    const { prepared, part, record, end, removalOf } = await stalledCopy();
    expect(readFileSync(part, "utf8")).toBe("partial copy");
    end();
    await removalOf(record);
    expect(existsSync(part)).toBe(false);
    expect(readdirSync(prepared.path)).toEqual([]);
  });

  it("leaves it while the helper never ends, and the next start's sweep removes it", async () => {
    const { prepared, chosen, part, record, end, removalOf } = await stalledCopy();
    expect(await sweepBrowserDownloadStaging(prepared)).toBe(1);
    expect(existsSync(part)).toBe(false);
    expect(readdirSync(prepared.path)).toEqual([]);
    end();
    await removalOf(record);
    expect(readdirSync(chosen)).toEqual([]);
  });

  it("never removes a file put over the temporary file's name, when the helper ends or at the next start", async () => {
    const { prepared, chosen, part, end } = await stalledCopy();
    const mine = join(chosen, "mine.txt");
    writeFileSync(mine, "the user's file");
    moveAside(mine, part);
    end();
    await settled();
    expect(readFileSync(part, "utf8")).toBe("the user's file");
    expect(readdirSync(prepared.path)).toHaveLength(1);
    expect(await sweepBrowserDownloadStaging(prepared)).toBe(0);
    expect(readFileSync(part, "utf8")).toBe("the user's file");
    expect(readdirSync(prepared.path)).toEqual([expect.stringMatching(/\.cleanup\.json$/u)]);
  });
});

describe("a chosen folder whose volume cannot replace a file safely", () => {
  afterEach(() => { setLocale("en"); });

  it.each([
    ["en", "This location does not support safe saving; choose a local folder on a drive that supports it.",
      "Ave could not check whether this location supports safe saving; try again or choose a local folder on a drive that supports it."],
    ["ko", "이 위치는 안전한 저장을 지원하지 않습니다. 안전한 저장을 지원하는 드라이브의 로컬 폴더를 선택하세요.",
      "이 위치가 안전한 저장을 지원하는지 확인하지 못했습니다. 다시 시도하거나 안전한 저장을 지원하는 드라이브의 로컬 폴더를 선택하세요."],
  ] as const)("is refused by name, worded in %s", (locale, unsupported, unknown) => {
    setLocale(locale);
    expect(stagingRefusal("volume")).toBe(unsupported);
    expect(stagingRefusal("volume-unknown")).toBe(unknown);
    expect(stagingRefusal("to")).not.toMatch(/file IDs/u);
  });

  it.each([
    ["volume", "unsupported-volume"],
    ["volume-unknown", "volume-unknown"],
    ["target", null],
  ] as const)("ends the download interrupted with a notice the downloads list shows, for a %s refusal", async (refusal, notice) => {
    const root = withFiles(acrossVolumes(prepare()), () => ({ copy: async () => { throw new HeldDirectoryRefusedError(refusal); } }));
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    await settled();
    mkdirSync(join(home, "chosen"));
    asked[0]?.answer(join(home, "chosen", "report.pdf"));
    await settled();
    expect(staged.download.getNotice()).toBeNull();
    item.complete("whole");
    expect((await done).state).toBe("interrupted");
    expect(staged.download.getNotice()).toBe(notice);
  });
});

describe("a staging folder that cannot be verified", () => {
  it.each(["EACCES", "EPERM", "ENOTDIR", "ELOOP", "ENOENT"])("is a staging refusal at start when checking it fails with %s", (code) => {
    hooks.checkFault = { path: stagingPath(), code };
    expect(() => prepare()).toThrow(BrowserDownloadStagingError);
  });

  it("refuses to stage once the folder is gone or has become a link, as a staging refusal", () => {
    const root = prepare();
    rmSync(root.path, { recursive: true });
    expect(() => stageBrowserDownload(fakeItem(), { root, askSavePath: dialogs().askSavePath }, Promise.resolve())).toThrow(BrowserDownloadStagingError);
    const elsewhere = join(home, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, root.path, linkKind);
    expect(() => stageBrowserDownload(fakeItem(), { root, askSavePath: dialogs().askSavePath }, Promise.resolve())).toThrow(BrowserDownloadStagingError);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("lets an error that is not a verification result through unchanged", () => {
    hooks.checkFault = { path: stagingPath(), code: "EMFILE" };
    let thrown: unknown;
    try { prepare(); } catch (error) { thrown = error; }
    expect(thrown).not.toBeInstanceOf(BrowserDownloadStagingError);
    expect((thrown as NodeJS.ErrnoException).code).toBe("EMFILE");
  });
});

// A staged download whose staging folder is swapped before an operation starts: the verified folder moved away and its path, or the Ave
// home above it, made a link to a tree holding a file of the staged download's own name. Nothing in that tree may be removed or written.
describe("cleanup and publication after the staging folder is swapped", () => {
  type Swap = "folder" | "parent";
  const swapStaging = (swap: Swap, name: string): string => {
    const other = join(home, "other-tree");
    const lookalike = swap === "folder" ? other : join(other, "browser-downloads");
    mkdirSync(lookalike, { recursive: true });
    writeFileSync(join(lookalike, name), "the user's file");
    if (swap === "folder") {
      moveAside(stagingPath(), join(home, "staging-moved"));
      symlinkSync(other, stagingPath(), linkKind);
    } else {
      moveAside(aveHomeDir, join(home, "ave-home-moved"));
      symlinkSync(other, aveHomeDir, linkKind);
    }
    return join(lookalike, name);
  };

  it.each(["folder", "parent"] as const)("a cancel after the %s was swapped leaves the file of that name in the other tree", async (swap) => {
    const { root, stamped } = countingStamps(prepare());
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath: dialogs().askSavePath }, new Promise(() => {}));
    const done = doneOutcome(staged.download);
    item.write("partial");
    await stamped();
    const lookalike = swapStaging(swap, basename(item.path));
    expect(() => staged.download.cancel()).not.toThrow();
    // The file is left in the folder that was verified, and `done` does not claim it removed.
    expect(await done).toEqual({ state: "cancelled", cleanup: "remove-failed" });
    expect(readFileSync(lookalike, "utf8")).toBe("the user's file");
  });

  it.each(["folder", "parent"] as const)("a closed dialog or the unanswered limit after the %s was swapped removes nothing there", async (swap) => {
    const root = prepare();
    const closed = fakeItem("closed.bin");
    const runaway = fakeItem("runaway.bin");
    const dialog = dialogs();
    const one = stageBrowserDownload(closed, { root, askSavePath: dialog.askSavePath }, Promise.resolve());
    const two = stageBrowserDownload(runaway, { root, askSavePath: dialogs().askSavePath }, new Promise(() => {}));
    const oneDone = doneState(one.download);
    const twoDone = doneState(two.download);
    await settled();
    const first = swapStaging(swap, basename(closed.path));
    const lookalikeDir = dirname(first);
    writeFileSync(join(lookalikeDir, basename(runaway.path)), "the user's other file");
    dialog.asked[0]?.answer(null);
    runaway.received = UNANSWERED_DOWNLOAD_BYTES + 1;
    runaway.emit("updated", {}, "progressing");
    expect(await oneDone).toBe("cancelled");
    expect(await twoDone).toBe("interrupted");
    expect(readFileSync(first, "utf8")).toBe("the user's file");
    expect(readFileSync(join(lookalikeDir, basename(runaway.path)), "utf8")).toBe("the user's other file");
  });

  it.each(["folder", "parent"] as const)("a download completing after the %s was swapped during the Save wait is refused and touches nothing there", async (swap) => {
    const root = prepare();
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneState(staged.download);
    await settled();
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    writeFileSync(item.path, "page data");
    const lookalike = swapStaging(swap, basename(item.path));
    item.end("completed");
    expect(await done).toBe("interrupted");
    expect(readFileSync(lookalike, "utf8")).toBe("the user's file");
    expect(readdirSync(chosen)).toEqual([]);
  });
});

// The swap lands after an operation has opened and checked its directories, at the last moment before it acts: the staging folder, the
// chosen folder, or a folder above either is moved away and its path made a link to another tree. The operation acts on the directories
// it holds, never through the link: on Windows the move itself is refused while they are held, elsewhere it lands in the moved folder.
describe("the final operation boundary", () => {
  type Held = "chosen folder" | "folder above the chosen folder";
  // A chosen folder under a parent, as the user picked it, and a lookalike tree for a link to point at.
  const chosenTree = () => {
    const parent = join(home, "workspace");
    const chosen = join(parent, "downloads");
    mkdirSync(chosen, { recursive: true });
    const otherParent = join(home, "other-workspace");
    const otherChosen = join(otherParent, "downloads");
    mkdirSync(otherChosen, { recursive: true });
    return { parent, chosen, otherParent, otherChosen };
  };
  // Swap the held chosen folder, or the folder above it; returns where the held chosen folder now is.
  const swapChosen = (held: Held, tree: ReturnType<typeof chosenTree>): string => {
    if (held === "chosen folder") return substitute(tree.chosen, tree.otherChosen);
    return join(substitute(tree.parent, tree.otherParent), "downloads");
  };
  const answered = async (root: Root, tree: ReturnType<typeof chosenTree>) => {
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneState(staged.download);
    await settled();
    asked[0]?.answer(join(tree.chosen, "report.pdf"));
    await settled();
    return { item, staged, done };
  };

  it.each(["chosen folder", "folder above the chosen folder"] as const)("publication by rename lands in the held %s", async (held) => {
    const tree = chosenTree();
    let now = "";
    const root = atStep(prepare(), "move", "ready", () => { now = swapChosen(held, tree); });
    const { item, done } = await answered(root, tree);
    item.complete("page data");
    expect(await done).toBe("completed");
    expect(readFileSync(join(now, "report.pdf"), "utf8")).toBe("page data");
    expect(readdirSync(tree.otherChosen)).toEqual([]);
    expect(readdirSync(root.path)).toEqual([]);
    expectOnlyHeldPathOperations();
  });

  it.each(["chosen folder", "folder above the chosen folder"] as const)("the temporary file of a cross-volume copy is created in the held %s", async (held) => {
    const tree = chosenTree();
    let now = "";
    let part = "";
    const root = atStep(atStep(acrossVolumes(prepare()), "copy", "ready", () => { now = swapChosen(held, tree); }), "copy", "copied", (detail) => {
      part = detail.part ?? "";
      // The copy is complete and synced in the held folder, and nothing was created through the link.
      expect(readdirSync(now)).toEqual([part]);
      expect(readdirSync(tree.otherChosen)).toEqual([]);
    });
    const { item, done } = await answered(root, tree);
    item.complete("page data");
    expect(await done).toBe("completed");
    expect(part).toMatch(/^\.[0-9a-f]{32}\.part$/);
    expect(readdirSync(now)).toEqual(["report.pdf"]);
    expect(readFileSync(join(now, "report.pdf"), "utf8")).toBe("page data");
    expect(readdirSync(tree.otherChosen)).toEqual([]);
    expectOnlyHeldPathOperations();
  });

  it.each(["chosen folder", "folder above the chosen folder"] as const)("the commit rename of a cross-volume copy lands in the held %s", async (held) => {
    const tree = chosenTree();
    let now = "";
    const root = atStep(acrossVolumes(prepare()), "copy", "copied", () => { now = swapChosen(held, tree); });
    const { item, done } = await answered(root, tree);
    item.complete("page data");
    expect(await done).toBe("completed");
    expect(readdirSync(now)).toEqual(["report.pdf"]);
    expect(readFileSync(join(now, "report.pdf"), "utf8")).toBe("page data");
    expect(readdirSync(tree.otherChosen)).toEqual([]);
  });

  it.each(["chosen folder", "folder above the chosen folder"] as const)("a cancelled copy removes its temporary file from the held %s and nothing of that name elsewhere", async (held) => {
    const tree = chosenTree();
    let now = "";
    let download!: import("../browser-download-staging.js").ObservedDownload;
    const root = atStep(acrossVolumes(prepare()), "copy", "copied", (detail) => {
      now = swapChosen(held, tree);
      writeFileSync(join(tree.otherChosen, detail.part ?? ""), "the user's file");
      download.cancel();
    });
    const { item, staged, done } = await answered(root, tree);
    download = staged.download;
    item.complete("page data");
    expect(await done).toBe("cancelled");
    expect(readdirSync(now)).toEqual([]);
    const lookalikes = readdirSync(tree.otherChosen);
    expect(lookalikes).toEqual([expect.stringMatching(/^\.[0-9a-f]{32}\.part$/)]);
    expect(readFileSync(join(tree.otherChosen, String(lookalikes[0])), "utf8")).toBe("the user's file");
    expect(readdirSync(root.path)).toEqual([]);
  });

  it.each(["staging folder", "Ave home"] as const)("removing a cancelled download's staged file acts in the held %s and leaves the file of that name elsewhere", async (held) => {
    const other = join(home, "other-tree");
    let lookalike = "";
    let now = "";
    const root = atStep(prepare(), "remove", "ready", () => {
      const lookalikeDir = held === "staging folder" ? other : join(other, "browser-downloads");
      mkdirSync(lookalikeDir, { recursive: true });
      lookalike = join(lookalikeDir, basename(item.path));
      writeFileSync(lookalike, "the user's file");
      now = held === "staging folder" ? substitute(stagingPath(), other) : join(substitute(aveHomeDir, other), "browser-downloads");
    });
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath: dialogs().askSavePath }, new Promise(() => {}));
    const done = doneState(staged.download);
    item.write("partial");
    await settled();
    staged.download.cancel();
    expect(await done).toBe("cancelled");
    expect(readdirSync(now)).toEqual([]);
    expect(readFileSync(lookalike, "utf8")).toBe("the user's file");
    expectOnlyHeldPathOperations();
  });

  it.each(["staging folder", "Ave home"] as const)("a publishing rename takes the staged file from the held %s, not a file of that name elsewhere", async (held) => {
    const tree = chosenTree();
    const other = join(home, "other-tree");
    let lookalike = "";
    let item!: ReturnType<typeof fakeItem>;
    const root = atStep(prepare(), "move", "ready", () => {
      const lookalikeDir = held === "staging folder" ? other : join(other, "browser-downloads");
      mkdirSync(lookalikeDir, { recursive: true });
      lookalike = join(lookalikeDir, basename(item.path));
      writeFileSync(lookalike, "the user's file");
      if (held === "staging folder") substitute(stagingPath(), other);
      else substitute(aveHomeDir, other);
    });
    const answer = await answered(root, tree);
    item = answer.item;
    item.complete("page data");
    expect(await answer.done).toBe("completed");
    expect(readFileSync(join(tree.chosen, "report.pdf"), "utf8")).toBe("page data");
    expect(readFileSync(lookalike, "utf8")).toBe("the user's file");
  });
});

// Writes that take only part of what they are given, or nothing: on Linux through the copy's file handle, on macOS through the helper's
// test builds (scripts/build-macos-dir-ops.mjs --test-builds). Windows has no such build of its helper.
describe.runIf(process.platform !== "win32")("a cross-volume copy whose writes fall short", () => {
  const faulty = (root: Root, fault: "short-writes" | "stalled-writes"): Root => {
    if (process.platform === "linux") {
      hooks.writeLimit = fault === "short-writes" ? 4093 : 0;
      return acrossVolumes(root);
    }
    const files = _helperFileOperationsForTest(join(RESOURCES, "macos-dir-ops", process.arch, `ave-dir-ops-${fault}`));
    return acrossVolumes({ ...root, files });
  };
  const answered = async (fault: "short-writes" | "stalled-writes") => {
    const root = faulty(prepare(), fault);
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneState(staged.download);
    await settled();
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    return { root, item, done, chosen };
  };

  it("writes every byte when each write takes only part of what it was given", async () => {
    const { root, item, done, chosen } = await answered("short-writes");
    // Several copy chunks, none a multiple of the short write.
    const content = Buffer.from(Array.from({ length: 2 * 1024 * 1024 + 4099 }, (_, index) => index % 251));
    item.complete(content);
    expect(await done).toBe("completed");
    expect(readFileSync(join(chosen, "report.pdf")).equals(content)).toBe(true);
    expect(readdirSync(chosen)).toEqual(["report.pdf"]);
    expect(readdirSync(root.path)).toEqual([]);
  });

  it("fails without publishing anything when a write makes no progress", async () => {
    const { root, item, done, chosen } = await answered("stalled-writes");
    item.complete("ABCDEFGH");
    expect(await done).toBe("interrupted");
    expect(readdirSync(chosen)).toEqual([]);
    expect(readdirSync(root.path)).toEqual([]);
  });
});

// A helper that hangs, through the macOS helper's test builds: one never says `ready`, and one copies slowly, ignores every request to stop
// and never answers after `copied`. Each publication must end within the stall bound with its helper gone, and nothing may reach the
// chosen folder afterwards. Linux has no helper, and Windows has no such build of its own (browser-download-files.test.ts covers the client).
describe.runIf(process.platform === "darwin")("a native helper that stops answering", () => {
  // Wide enough that a loaded host still delivers each 100 ms progress line of the hang build in time; the ceilings below are this bound
  // plus the kill wait, with room for starting each helper.
  const BOUNDS = { stallMs: 1_000, killMs: 2_000 };
  const helperBuild = (fault: "never-ready" | "ignores-eof"): string => join(RESOURCES, "macos-dir-ops", process.arch, `ave-dir-ops-${fault}`);
  const hanging = (root: Root, fault: "never-ready" | "ignores-eof"): Root => ({ ...root, files: _helperFileOperationsForTest(helperBuild(fault), BOUNDS) });
  // Every helper this test started names a folder under its own temporary home, so none of them may still be in the process table.
  const helpersStillRunning = (): string[] => execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
    .split("\n").filter((line) => line.includes("ave-dir-ops-") && line.includes(home));
  const publishing = async (root: Root, content: Buffer) => {
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneState(staged.download);
    await settled();
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    const started = performance.now();
    item.complete(content);
    return { download: staged.download, chosen, ended: done.then((state) => ({ state, ms: performance.now() - started })) };
  };
  // The hang build copies one 1 MiB chunk per 100 ms.
  const chunks = (count: number): Buffer => Buffer.alloc(count * 1024 * 1024, 7);
  const nothingPublishedLater = async (chosen: string) => {
    await new Promise((resolve) => { setTimeout(resolve, BOUNDS.stallMs * 2); });
    expect(readdirSync(chosen)).toEqual([]);
    expect(helpersStillRunning()).toEqual([]);
  };

  it("fails a move whose helper never says it is ready within the bound, kills it, and publishes nothing later", async () => {
    const root = hanging(prepare(), "never-ready");
    const { chosen, ended } = await publishing(root, chunks(1));
    const { state, ms } = await ended;
    expect(state).toBe("interrupted");
    // The stamp taken at completion stalls once and is killed. The staged file is then never identified, so nothing moves or removes
    // it, and no second helper starts.
    expect(ms).toBeGreaterThanOrEqual(BOUNDS.stallMs);
    expect(ms).toBeLessThan(BOUNDS.stallMs + BOUNDS.killMs);
    expect(helpersStillRunning()).toEqual([]);
    expect(readdirSync(chosen)).toEqual([]);
    // The staged file is not claimed removed: it stays in the verified staging folder for the next start to sweep.
    expect(readdirSync(root.path)).toHaveLength(1);
    await nothingPublishedLater(chosen);
  });

  it("kills a copy that ignores a cancel while it copies, removes its temporary file, and publishes nothing later", async () => {
    const prepared = prepare();
    let cancel = (): void => {};
    let reachedReady = false;
    const root = atStep(acrossVolumes(hanging(prepared, "ignores-eof")), "copy", "ready", () => {
      reachedReady = true;
      setTimeout(() => cancel(), 150);
    });
    // 30 chunks take 3 s, so the cancel's deadline falls while bytes are still copied.
    const { download, chosen, ended } = await publishing(root, chunks(30));
    cancel = () => download.cancel();
    const { state, ms } = await ended;
    expect(reachedReady).toBe(true);
    expect(state).toBe("interrupted");
    expect(ms).toBeGreaterThanOrEqual(150 + BOUNDS.stallMs);
    expect(ms).toBeLessThan(3_000);
    expect(helpersStillRunning()).toEqual([]);
    expect(readdirSync(chosen)).toEqual([]);
    expect(readdirSync(prepared.path)).toEqual([]);
    await nothingPublishedLater(chosen);
  });

  it("removes a killed copy's temporary file only once it is moved aside and checked, through the helper", async () => {
    const prepared = prepare();
    let cancel = (): void => {};
    const root = atStep(acrossVolumes(hanging(prepared, "ignores-eof")), "copy", "ready", () => { setTimeout(() => cancel(), 150); });
    const { download, chosen, ended } = await publishing(root, chunks(30));
    const outcome = doneOutcome(download);
    cancel = () => download.cancel();
    expect((await ended).state).toBe("interrupted");
    expect(await outcome).toEqual({ state: "interrupted", cleanup: "removed" });
    expect(hooks.pathOperations.filter((path) => dirname(path) === chosen)).toEqual([]);
    expect(readdirSync(chosen)).toEqual([]);
    expect(helpersStillRunning()).toEqual([]);
  });

  it.each([
    ["is cancelled at its commit", true],
    ["is let commit but never answers", false],
  ] as const)("kills a copy that never answers after `copied` and %s, removes its temporary file, and publishes nothing later", async (_case, cancelAtCommit) => {
    const prepared = prepare();
    let cancel = (): void => {};
    let reachedCopied = false;
    const root = atStep(acrossVolumes(hanging(prepared, "ignores-eof")), "copy", "copied", () => {
      reachedCopied = true;
      if (cancelAtCommit) cancel();
    });
    const { download, chosen, ended } = await publishing(root, chunks(2));
    cancel = () => download.cancel();
    const { state, ms } = await ended;
    expect(reachedCopied).toBe(true);
    expect(state).toBe("interrupted");
    expect(ms).toBeGreaterThanOrEqual(BOUNDS.stallMs);
    expect(ms).toBeLessThan(2 * 100 + BOUNDS.stallMs + BOUNDS.killMs + 2_000);
    expect(helpersStillRunning()).toEqual([]);
    expect(readdirSync(chosen)).toEqual([]);
    expect(readdirSync(prepared.path)).toEqual([]);
    await nothingPublishedLater(chosen);
  });

  it("kills a boot sweep whose helper never says it is ready, and waits for its exit before failing", async () => {
    const root = prepare();
    writeFileSync(join(root.path, "0123456789abcdef0123456789abcdef"), "left by a crash");
    const files = _helperFileOperationsForTest(helperBuild("never-ready"), BOUNDS);
    const started = performance.now();
    await expect(files.sweep(root)).rejects.toThrow(/said nothing for 1000 ms while holding its folders/);
    expect(performance.now() - started).toBeGreaterThanOrEqual(BOUNDS.stallMs);
    expect(helpersStillRunning()).toEqual([]);
    expect(readdirSync(root.path)).toHaveLength(1);
  });
});

// Exercise the native sweep directly at its held step; Linux sweeps in process.
describe.runIf(process.platform !== "linux")("the native sweep", () => {
  const helper = process.platform === "win32"
    ? WINDOWS_PATH_KIND
    : join(RESOURCES, "macos-dir-ops", process.arch, "ave-dir-ops");

  it.each(["staging folder", "Ave home"] as const)("removes only from the held %s once it was swapped for a link to another tree", async (held) => {
    const root = prepare();
    const name = "0123456789abcdef0123456789abcdef";
    writeFileSync(join(root.path, name), "left by a crash");
    const other = join(home, "other-tree");
    const lookalikeDir = held === "staging folder" ? other : join(other, "browser-downloads");
    mkdirSync(lookalikeDir, { recursive: true });
    writeFileSync(join(lookalikeDir, name), "the user's file");
    const child = spawn(helper, ["--dir-sweep", root.path, root.dev.toString(), root.ino.toString()], { stdio: ["pipe", "pipe", "pipe"], env: {} });
    let output = "";
    const closed = new Promise<number | null>((resolve) => { child.once("close", resolve); });
    await new Promise<void>((resolve) => {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        output += chunk;
        if (output.includes("ready")) resolve();
      });
    });
    const now = held === "staging folder" ? substitute(root.path, other) : join(substitute(aveHomeDir, other), "browser-downloads");
    child.stdin.end("c");
    expect(await closed).toBe(0);
    expect(output.split(/\r?\n/u).filter(Boolean)).toEqual(["ready", "swept 1"]);
    expect(readdirSync(now)).toEqual([]);
    expect(readFileSync(join(lookalikeDir, name), "utf8")).toBe("the user's file");
  });
});

describe("the native helper", () => {
  it("keeps a substitute for the part out of the final name", async () => {
    const root = prepare();
    const name = "0123456789abcdef0123456789abcdef";
    const part = `.${name}.part`;
    writeFileSync(join(root.path, name), "download");
    const path = join(home, "commit");
    mkdirSync(path);
    const { dev, ino } = statSync(path, { bigint: true });
    const result = root.files.copy(root, name, { path, dev, ino }, "report.pdf", part, (step) => {
      if (step === "copied") {
        if (process.platform === "win32") {
          expect(() => moveAside(join(path, part), join(path, "download.saved"))).toThrow(/EBUSY|EPERM|EACCES/u);
          return true;
        }
        moveAside(join(path, part), join(path, "download.saved"));
        writeFileSync(join(path, part), "replacement");
      }
      return true;
    }, new AbortController().signal);
    if (process.platform === "win32") {
      await expect(result).resolves.toBe("committed");
      expect(readFileSync(join(path, "report.pdf"), "utf8")).toBe("download");
      expect(existsSync(join(path, part))).toBe(false);
      return;
    }
    await expect(result).rejects.toMatchObject({ refusal: "target" });
    expect(readFileSync(join(path, part), "utf8")).toBe("replacement");
    expect(existsSync(join(path, "report.pdf"))).toBe(false);
  });

  it("keeps a part that predated the exclusive open without claiming it as a leftover", async () => {
    const root = prepare();
    const name = "0123456789abcdef0123456789abcdef";
    const part = `.${name}.part`;
    writeFileSync(join(root.path, name), "download");
    const path = join(home, "occupied-part");
    mkdirSync(path);
    writeFileSync(join(path, part), "replacement");
    const { dev, ino } = statSync(path, { bigint: true });
    const error = await root.files.copy(root, name, { path, dev, ino }, "report.pdf", part, () => true, new AbortController().signal)
      .catch((failure: unknown) => failure);
    const { stoppedCopyOf } = await import("../browser-download-files.js");
    expect(error).toMatchObject({ code: "EEXIST" });
    expect(stoppedCopyOf(error)).toBeNull();
    expect(readFileSync(join(path, part), "utf8")).toBe("replacement");
  });

  it("refuses a directory whose identity is not the one checked, without acting", async () => {
    const root = prepare();
    const staged = join(root.path, "0123456789abcdef0123456789abcdef");
    writeFileSync(staged, "staged");
    const other = join(home, "other");
    mkdirSync(other);
    const proceed = vi.fn(() => true);
    const file = await stampOf(root, basename(staged));
    await expect(root.files.remove({ ...root, ino: root.ino + 1n }, basename(staged), proceed, new AbortController().signal, file)).rejects.toMatchObject({ refusal: "from" });
    expect(proceed).not.toHaveBeenCalled();
    expect(readFileSync(staged, "utf8")).toBe("staged");
    const folder = { path: other, dev: statSync(other, { bigint: true }).dev, ino: statSync(other, { bigint: true }).ino };
    await expect(root.files.move(root, basename(staged), { ...folder, dev: folder.dev + 1n }, "report.pdf", proceed, new AbortController().signal, file)).rejects.toMatchObject({ refusal: "to" });
    expect(proceed).not.toHaveBeenCalled();
    expect(readdirSync(other)).toEqual([]);
    removeEntry(staged);
  });

  it("stops an operation the caller does not let proceed, changing nothing", async () => {
    const root = prepare();
    const staged = join(root.path, "0123456789abcdef0123456789abcdef");
    writeFileSync(staged, "staged");
    const other = join(home, "other");
    mkdirSync(other);
    const info = statSync(other, { bigint: true });
    const folder = { path: other, dev: info.dev, ino: info.ino };
    const stop = new AbortController();
    const file = await stampOf(root, basename(staged));
    expect(await root.files.move(root, basename(staged), folder, "report.pdf", () => false, stop.signal, file)).toBe("cancelled");
    expect(await root.files.copy(root, basename(staged), folder, "report.pdf", ".0123.part", () => false, stop.signal)).toBe("cancelled");
    expect(await root.files.remove(root, basename(staged), () => false, stop.signal, file)).toBe("cancelled");
    expect(readFileSync(staged, "utf8")).toBe("staged");
    expect(readdirSync(other)).toEqual([]);
  });
});

// The identity a staged file has now, as a completed download is stamped.
const stampOf = async (root: Root, name: string): Promise<FileIdentity> => {
  const file = await root.files.stamp(root, name);
  if (file === null) throw new Error(`${name} is absent`);
  return file;
};
const PART_FOR_RECOVERY = ".0123456789abcdef0123456789abcdef.part";
const HIDDEN_FOR_RECOVERY = ".0123456789abcdef0123456789abcdef.removing";
const macHelper = (variant = ""): string => join(RESOURCES, "macos-dir-ops", process.arch, `ave-dir-ops${variant}`);
const boundArgs = (path: string): string[] => {
  const { dev, ino } = statSync(path, { bigint: true });
  return [path, String(dev), String(ino)];
};
// The macOS helper's evidence token for a file, and its content fingerprint.
const tokenOf = (path: string): string => {
  const { dev, ino, birthtimeNs } = statSync(path, { bigint: true });
  return `${dev}:${ino}:birth:${birthtimeNs}`;
};
const contentKey = (path: string): string => {
  const { size, mtimeNs } = statSync(path, { bigint: true });
  const bytes = readFileSync(path);
  const sha = (slice: Buffer) => createHash("sha256").update(slice).digest("hex");
  return `${size}:${mtimeNs}:${sha(bytes.subarray(0, 65536))}:${sha(bytes.subarray(-65536))}`;
};

const RECOVERY_RECORD = "0123456789abcdef0123456789abcdef.cleanup.json";
const SECOND_RECOVERY_RECORD = "1123456789abcdef0123456789abcdef.cleanup.json";

describe.runIf(process.platform === "darwin" && process.arch === "arm64")("recovery of a download interrupted before the helper migration", () => {
  let oracleRoot: string;
  let oracle: string;
  let interruptedOracle: string;
  beforeAll(() => {
    oracleRoot = mkdtempSync(join(tmpdir(), "ave-dir-ops-oracle-"));
    const binaries = buildOracle(oracleRoot, [null, "copy-restore-failure"]);
    oracle = binaries.get(null) ?? "";
    interruptedOracle = binaries.get("copy-restore-failure") ?? "";
  });
  afterAll(() => rmSync(oracleRoot, { recursive: true, force: true }));

  it.each([false, true])("matches oracle recovery with stale evidence = %s", async (stale) => {
    for (const recoveryHelper of [oracle, macHelper()]) {
      vi.stubEnv("AVE_HOME", mkdtempSync(join(home, "oracle-staging-")));
      const prepared = prepare();
      const oracleFiles = _helperFileOperationsForTest(interruptedOracle);
      // The C helper predates `--written`.
      const root = acrossVolumes({ ...prepared, files: { ...oracleFiles, stamp: (folder, name) => oracleFiles.stamp(folder, name) } });
      const chosen = mkdtempSync(join(home, "chosen-"));
      const target = join(chosen, "report.pdf");
      writeFileSync(target, "old download");
      const oldIdentity = tokenOf(target);
      const { asked, askSavePath } = dialogs();
      const item = fakeItem();
      const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
      const done = doneState(staged.download);
      await settled();
      asked[0]?.answer(target);
      await settled();
      item.complete("new download");
      expect(await done).toBe("interrupted");
      expect(existsSync(target)).toBe(false);

      // The host's pre-commit callback has written a durable record through the C helper.
      const records = readdirSync(root.path).filter(name => name.endsWith(".cleanup.json"));
      expect(records).toHaveLength(1);
      const record = join(root.path, records[0] ?? "");
      const bytes = readFileSync(record);
      const recordIdentity = tokenOf(record);
      const entries = readdirSync(chosen);
      expect(entries).toEqual([expect.stringMatching(/^\.[0-9a-f]{32}\.removing$/u)]);
      const hidden = join(chosen, entries[0] ?? "");
      expect(tokenOf(hidden)).toBe(oldIdentity);
      if (stale) {
        moveAside(hidden, join(chosen, "displaced"));
        writeFileSync(hidden, "old download");
      }
      const hiddenIdentity = tokenOf(hidden);

      // Re-open the staging root and let the current host decode and act on persisted evidence.
      const restarted = recoveryHelper === oracle
        ? { ...prepare(), files: _helperFileOperationsForTest(oracle) }
        : prepare();
      expect(await sweepBrowserDownloadStaging(restarted)).toBe(stale ? 0 : 1);
      expect(await sweepBrowserDownloadStaging(restarted)).toBe(0);
      if (stale) {
        expect(readFileSync(record)).toEqual(bytes);
        expect(tokenOf(record)).toBe(recordIdentity);
        expect(readFileSync(hidden, "utf8")).toBe("old download");
        expect(tokenOf(hidden)).toBe(hiddenIdentity);
        expect(tokenOf(join(chosen, "displaced"))).toBe(oldIdentity);
        expect(existsSync(target)).toBe(false);
        expect(readdirSync(root.path)).toEqual(records);
      } else {
        expect(readFileSync(target, "utf8")).toBe("old download");
        expect(tokenOf(target)).toBe(oldIdentity);
        expect(readdirSync(chosen)).toEqual(["report.pdf"]);
        expect(readdirSync(root.path)).toEqual([]);
      }
    }
  });
});

function writeRecoveryRecord(root: Root, name: string, path: string, at: string, identity: unknown): void {
  const { dev, ino } = statSync(path, { bigint: true });
  writeFileSync(join(root.path, name), JSON.stringify({
    folder: { path, dev: String(dev), ino: String(ino) }, part: PART_FOR_RECOVERY, at, identity,
  }));
}

function hiddenSnapshot(path: string) {
  const { dev, ino, birthtimeNs, size, mtimeNs } = statSync(path, { bigint: true });
  const [, , head, tail] = contentKey(path).split(":");
  return {
    file: { dev: String(dev), ino: String(ino), evidence: `birth:${birthtimeNs}` },
    content: { size: String(size), mtimeNs: String(mtimeNs), head, tail },
  };
}

it.each([
  ["a bare file number", "legacy"],
  ["a bare birth time", "legacy-birth"],
  ["an unknown evidence class", "unknown"],
  ["its evidence", "current"],
] as const)("at startup, a record whose identity carries %s is trusted only with that evidence", async (_label, shape) => {
  const root = prepare();
  const chosen = join(home, "chosen");
  mkdirSync(chosen);
  const part = join(chosen, PART_FOR_RECOVERY);
  writeFileSync(part, "partial copy");
  const windows = process.platform === "win32";
  const info = statSync(part, { bigint: true });
  const [facts] = windows ? JSON.parse(execFileSync(WINDOWS_PATH_KIND, ["--pin", part], { encoding: "utf8" })) : [];
  const dev = String(windows ? BigInt(facts.volumeSerial) : info.dev);
  const ino = String(windows ? BigInt(facts.fileId) : info.ino);
  const birth = String(info.birthtimeNs + (windows ? 11644473600000000000n : 0n));
  const evidence = { legacy: {}, "legacy-birth": { birthtimeNs: birth }, unknown: { evidence: `other:${birth}` },
    current: { evidence: `${windows ? "creation" : "birth"}:${birth}` } }[shape];
  writeRecoveryRecord(root, RECOVERY_RECORD, chosen, PART_FOR_RECOVERY, { kind: "fileId", dev, ino, ...evidence });
  await sweepBrowserDownloadStaging(root);
  expect(existsSync(part)).toBe(shape !== "current");
  expect(await root.files.listRecords(root)).toEqual(shape === "current" ? [] : [RECOVERY_RECORD]);
});

it.runIf(process.platform === "win32")("reads a wide writer ID and refuses a second record from a swapped staging directory", async () => {
  const root = prepare();
  const trusted = join(home, "trusted");
  const forged = join(home, "forged");
  mkdirSync(trusted);
  mkdirSync(forged);
  const ino = 0xfedcba9876543210123456789abcdef0n;
  const identity = { kind: "fileId", dev: "4294967297", ino: String(ino), evidence: "creation:20" };
  writeRecoveryRecord(root, RECOVERY_RECORD, trusted, PART_FOR_RECOVERY, identity);
  writeRecoveryRecord(root, SECOND_RECOVERY_RECORD, trusted, PART_FOR_RECOVERY, identity);
  writeRecoveryRecord({ ...root, path: forged }, SECOND_RECOVERY_RECORD, home, PART_FOR_RECOVERY, identity);
  const recover = vi.fn(root.files.recover);
  const swapped = withFiles(root, (files) => ({
    recover,
    listRecords: async (folder) => [...await files.listRecords(folder)].sort(),
    readRecord: async (folder, name, max, sweep) => {
      const bytes = await files.readRecord(folder, name, max, sweep);
      if (name === RECOVERY_RECORD) {
        moveAside(root.path, join(home, "old-staging"));
        moveAside(forged, root.path);
      }
      return bytes;
    },
  }));
  await expect(sweepBrowserDownloadStaging(swapped)).rejects.toThrow(/staging folder/u);
  expect(recover).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: trusted }), PART_FOR_RECOVERY, PART_FOR_RECOVERY,
    { kind: "fileId", file: { dev: 4294967297n, ino, evidence: { class: "creation", value: "20" } } },
  );
  expect(existsSync(join(root.path, SECOND_RECOVERY_RECORD))).toBe(true);
});

async function nativeAtReady(args: string[], afterReady: () => void): Promise<string> {
  const child = spawn(macHelper(), args, { stdio: ["pipe", "pipe", "pipe"] });
  let transcript = "";
  const ended = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  let replied = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (text: string) => {
    transcript += text;
    if (!replied && transcript.startsWith("ready\n")) {
      replied = true;
      afterReady();
      child.stdin.end("c");
    }
  });
  await ended;
  return transcript;
}

describe.runIf(process.platform === "darwin")("native recovery through a held directory", () => {
  it.each(["remove", "restore"] as const)("keeps the retry %s in the held tree after an ancestor is replaced", async (operation) => {
    const ancestor = join(home, "ancestor");
    const path = join(ancestor, "chosen");
    const moved = join(home, "moved");
    mkdirSync(path, { recursive: true });
    const hidden = join(path, HIDDEN_FOR_RECOVERY);
    writeFileSync(hidden, "verified original");
    const args = operation === "restore"
      ? ["--dir-restore", ...boundArgs(path), HIDDEN_FOR_RECOVERY, PART_FOR_RECOVERY, "--expect", tokenOf(hidden), "--content", contentKey(hidden)]
      : ["--dir-remove-id", ...boundArgs(path), HIDDEN_FOR_RECOVERY, "--expect", tokenOf(hidden)];
    const transcript = await nativeAtReady(args, () => {
      moveAside(ancestor, moved);
      mkdirSync(path, { recursive: true });
      writeFileSync(hidden, "unrelated file");
    });
    expect(transcript).toBe(operation === "restore" ? "ready\nrestored\n" : "ready\nremoved\n");
    expect(readFileSync(hidden, "utf8")).toBe("unrelated file");
    expect(existsSync(join(path, PART_FOR_RECOVERY))).toBe(false);
    const held = join(moved, "chosen");
    expect(existsSync(join(held, HIDDEN_FOR_RECOVERY))).toBe(false);
    if (operation === "restore") expect(readFileSync(join(held, PART_FOR_RECOVERY), "utf8")).toBe("verified original");
  });

  it("keeps the hidden source when the part is replaced during copy-back", () => {
    const hidden = join(home, HIDDEN_FOR_RECOVERY);
    writeFileSync(hidden, "to be restored");
    const args = ["--dir-restore", ...boundArgs(home), HIDDEN_FOR_RECOVERY, PART_FOR_RECOVERY, "--expect", tokenOf(hidden), "--content", contentKey(hidden)];
    const transcript = execFileSync(macHelper("-swap-restored"), args, { input: "c", encoding: "utf8" });
    expect(transcript).toMatch(/\nleft .* mismatch .* part-left\n$/u);
    expect(readFileSync(hidden, "utf8")).toBe("to be restored");
    expect(readFileSync(join(home, PART_FOR_RECOVERY), "utf8")).toBe("replacement");
    expect(readFileSync(join(home, "probe-written"), "utf8")).toBe("to be restored");
  });

  it("refuses to copy back into a different tree when the folder path is replaced before retry", async () => {
    const root = prepare();
    const path = join(home, "chosen");
    const moved = join(home, "moved");
    mkdirSync(path);
    const hidden = join(path, HIDDEN_FOR_RECOVERY);
    writeFileSync(hidden, "verified source");
    writeRecoveryRecord(root, RECOVERY_RECORD, path, HIDDEN_FOR_RECOVERY, {
      kind: "helper", dev: "1", ino: "1", verdict: "mismatch", observed: hiddenSnapshot(hidden),
    });
    let replaced = false;
    const replace = (): void => {
      if (replaced) return;
      replaced = true;
      moveAside(path, moved);
      mkdirSync(path);
      writeFileSync(hidden, "other tree's file");
    };
    hooks.beforeCopy = replace;
    const files = withFiles(root, (files) => ({
      recover: (folder, at, original, identity) => {
        replace();
        return files.recover(folder, at, original, identity);
      },
    }));
    await sweepBrowserDownloadStaging(files);
    expect(replaced).toBe(true);
    expect(readFileSync(hidden, "utf8")).toBe("other tree's file");
    expect(existsSync(join(path, PART_FOR_RECOVERY))).toBe(false);
    expect(readFileSync(join(moved, HIDDEN_FOR_RECOVERY), "utf8")).toBe("verified source");
  });

  it.each(["helper", "fingerprint"] as const)("leaves a hidden entry with a stale %s fingerprint at startup", async (kind) => {
    const root = prepare();
    const hidden = join(home, HIDDEN_FOR_RECOVERY);
    writeFileSync(hidden, "original");
    const observed = hiddenSnapshot(hidden);
    writeRecoveryRecord(root, RECOVERY_RECORD, home, HIDDEN_FOR_RECOVERY, kind === "helper"
      ? { kind, dev: "1", ino: "1", verdict: "mismatch", observed }
      : { kind, ...observed.content });
    writeFileSync(hidden, "modified");
    await sweepBrowserDownloadStaging(root);
    expect(readFileSync(hidden, "utf8")).toBe("modified");
    expect(existsSync(join(home, PART_FOR_RECOVERY))).toBe(false);
    expect(readdirSync(root.path)).toHaveLength(1);
  });

  it("refuses a forged record after the staging directory is swapped between listing and reading", async () => {
    const root = prepare();
    writeFileSync(join(root.path, RECOVERY_RECORD), "{}");
    writeFileSync(join(root.path, SECOND_RECOVERY_RECORD), "{}");
    const sentinel = join(home, PART_FOR_RECOVERY);
    writeFileSync(sentinel, "do not remove");
    const file = statSync(sentinel, { bigint: true });
    const forged = join(home, "forged");
    mkdirSync(forged);
    linkSync(join(root.path, RECOVERY_RECORD), join(forged, RECOVERY_RECORD));
    writeRecoveryRecord({ ...root, path: forged }, SECOND_RECOVERY_RECORD, home, PART_FOR_RECOVERY,
      { kind: "fileId", dev: String(file.dev), ino: String(file.ino), evidence: `birth:${file.birthtimeNs}` });
    let replaced = false;
    const replace = (): void => {
      if (replaced) return;
      replaced = true;
      moveAside(root.path, join(home, "old-staging"));
      moveAside(forged, root.path);
    };
    hooks.afterLstat = (path) => { if (path === join(root.path, RECOVERY_RECORD)) replace(); };
    const swapped = withFiles(root, (files) => ({
      listRecords: async (folder) => {
        const names = await files.listRecords(folder);
        replace();
        return names;
      },
    }));
    await expect(sweepBrowserDownloadStaging(swapped)).rejects.toThrow(/staging folder/u);
    expect(replaced).toBe(true);
    expect(readFileSync(sentinel, "utf8")).toBe("do not remove");
    expect(existsSync(join(root.path, SECOND_RECOVERY_RECORD))).toBe(true);
  });

  it.each(["commit", "rollback"])("preserves entries swapped at the %s rename boundary", async (boundary) => {
    const root = prepare();
    const name = "0123456789abcdef0123456789abcdef";
    writeFileSync(join(root.path, name), "download");
    const path = join(home, "commit");
    mkdirSync(path);
    const { dev, ino } = statSync(path, { bigint: true });
    const files = _helperFileOperationsForTest(macHelper(`-swap-${boundary}`));
    await expect(files.copy(root, name, { path, dev, ino }, "report.pdf", PART_FOR_RECOVERY, () => true, new AbortController().signal))
      .rejects.toMatchObject({ refusal: "target" });
    expect(readFileSync(join(path, "probe-written"), "utf8")).toBe("download");
    if (boundary === "rollback") {
      expect(readFileSync(join(path, "probe-displaced"), "utf8")).toBe("replacement");
      expect(readFileSync(join(path, "report.pdf"), "utf8")).toBe("another replacement");
      expect(existsSync(join(path, PART_FOR_RECOVERY))).toBe(false);
    } else {
      expect(readFileSync(join(path, PART_FOR_RECOVERY), "utf8")).toBe("replacement");
      expect(existsSync(join(path, "report.pdf"))).toBe(false);
    }
  });
});

// The macOS helper's token and named-option interface, as native/windows-path-kind/README.md defines it for the Windows helper.
describe.runIf(process.platform === "darwin")("the macOS helper's tokens and options", () => {
  const run = (args: string[]): { status: number | null; stdout: string } => {
    try {
      return { status: 0, stdout: execFileSync(macHelper(), args, { input: "c", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }) };
    } catch (error) {
      const failure = error as { status: number | null; stdout: string };
      return { status: failure.status, stdout: failure.stdout };
    }
  };
  const staged = (): { folder: string; file: string } => {
    const folder = join(home, "held");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "staged");
    writeFileSync(file, "download");
    return { folder, file };
  };
  const wrongBirth = (path: string): string => {
    const { dev, ino, birthtimeNs } = statSync(path, { bigint: true });
    return `${dev}:${ino}:birth:${birthtimeNs + 1n}`;
  };

  it("stamps a regular file and refuses another kind of entry", () => {
    const { folder, file } = staged();
    expect(run(["--dir-stamp", ...boundArgs(folder), "staged"])).toEqual({ status: 0, stdout: `ready\nstamp ${tokenOf(file)}\n` });
    expect(run(["--dir-stamp", ...boundArgs(folder), "missing"])).toEqual({ status: 0, stdout: "ready\nabsent\n" });
    writeFileSync(join(folder, "empty"), "");
    expect(run(["--dir-stamp", ...boundArgs(folder), "empty"])).toEqual({ status: 0, stdout: `ready\nstamp ${tokenOf(join(folder, "empty"))}\n` });
    expect(run(["--dir-stamp", ...boundArgs(folder), "empty", "--written"])).toEqual({ status: 0, stdout: "ready\nabsent\n" });
    expect(run(["--dir-stamp", ...boundArgs(folder), "staged", "--written"])).toEqual({ status: 0, stdout: `ready\nstamp ${tokenOf(file)}\n` });
    symlinkSync(file, join(folder, "link"));
    expect(run(["--dir-stamp", ...boundArgs(folder), "link"])).toEqual({ status: 3, stdout: "ready\nrefused source\n" });
  });

  it("publishes the moved file's token before it commits a rename", () => {
    const { folder, file } = staged();
    const token = tokenOf(file);
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    expect(run(["--dir-rename", ...boundArgs(folder), "staged", ...boundArgs(chosen), "report.pdf", "--expect", token]))
      .toEqual({ status: 0, stdout: `ready\npublished ${token}\ncommitted\n` });
    expect(readFileSync(join(chosen, "report.pdf"), "utf8")).toBe("download");
  });

  it.each(["birth one tick off", "another class", "no evidence"] as const)("leaves the staged file in place for a token with %s", (kind) => {
    const { folder, file } = staged();
    const { dev, ino } = statSync(file, { bigint: true });
    const token = kind === "birth one tick off" ? wrongBirth(file) : kind === "another class" ? `${dev}:${ino}:creation:20` : `${dev}:${ino}:none:-`;
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    expect(run(["--dir-rename", ...boundArgs(folder), "staged", ...boundArgs(chosen), "report.pdf", "--expect", token]))
      .toEqual({ status: 3, stdout: "ready\nrefused source\n" });
    expect(run(["--dir-remove", ...boundArgs(folder), "staged", "--expect", token])).toEqual({ status: 3, stdout: "ready\nrefused source\n" });
    expect(run(["--dir-remove-id", ...boundArgs(folder), "staged", "--expect", token])).toEqual({ status: 0, stdout: "ready\nleft\n" });
    expect(readFileSync(file, "utf8")).toBe("download");
    expect(run(["--dir-remove", ...boundArgs(folder), "staged", "--expect", tokenOf(file)])).toEqual({ status: 0, stdout: "ready\nremoved\n" });
    expect(existsSync(file)).toBe(false);
  });

  it("matches a renamed writer in full, as a rename keeps the birth time", () => {
    const folder = join(home, "held");
    mkdirSync(folder);
    writeFileSync(join(folder, HIDDEN_FOR_RECOVERY), "old bytes");
    writeFileSync(join(folder, "report.pdf"), "new bytes");
    const old = tokenOf(join(folder, HIDDEN_FOR_RECOVERY));
    const target = join(folder, "report.pdf");
    const restore = (option: string, writer: string) =>
      run(["--dir-restore-target", ...boundArgs(folder), HIDDEN_FOR_RECOVERY, "report.pdf", "--expect", old, option, writer]);
    expect(restore("--renamed-writer", wrongBirth(target))).toEqual({ status: 0, stdout: "ready\nleft\n" });
    expect(restore("--writer", wrongBirth(target))).toEqual({ status: 0, stdout: "ready\nleft\n" });
    expect(existsSync(join(folder, HIDDEN_FOR_RECOVERY))).toBe(true);
    expect(restore("--renamed-writer", tokenOf(target))).toEqual({ status: 0, stdout: "ready\nresolved\n" });
    expect(existsSync(join(folder, HIDDEN_FOR_RECOVERY))).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("new bytes");
  });

  it.each([
    ["no --expect", []],
    ["a repeated option", ["--expect", "1:2:birth:3", "--expect", "1:2:birth:3"]],
    ["an unknown option", ["--expect", "1:2:birth:3", "--force"]],
    ["a valueless option", ["--expect"]],
    ["a wildcard token", ["--expect", "*"]],
    ["a zero birth", ["--expect", "1:2:birth:0"]],
    ["an empty value", ["--expect", "1:2:birth:"]],
    ["a short token", ["--expect", "1:2"]],
    ["an uppercase class", ["--expect", "1:2:Birth:3"]],
    ["a malformed fingerprint", ["--expect", "1:2:birth:3", "--content", "1:2:ab:cd"]],
    ["a writer outside a target recovery", ["--expect", "1:2:birth:3", "--writer", "1:4:birth:5"]],
  ] as const)("is a usage error for %s", (_case, options) => {
    const { folder } = staged();
    expect(run(["--dir-remove-id", ...boundArgs(folder), "staged", ...options])).toEqual({ status: 2, stdout: "" });
  });

  it.each([
    ["--writer and --renamed-writer", ["--writer", "1:4:birth:5", "--renamed-writer", "1:4:birth:5"]],
    ["--writer and --retire", ["--writer", "1:4:birth:5", "--retire"]],
    ["a writer with the old file's inode", ["--writer", "1:2:birth:5"]],
    ["a writer on another device", ["--renamed-writer", "7:4:birth:5"]],
  ] as const)("refuses a target recovery that names %s", (_case, options) => {
    const { folder } = staged();
    expect(run(["--dir-restore-target", ...boundArgs(folder), HIDDEN_FOR_RECOVERY, "report.pdf", "--expect", "1:2:birth:3", ...options]))
      .toEqual({ status: 2, stdout: "" });
  });

  it("removes a record only by a stamp it can compare", () => {
    const { folder } = staged();
    const name = `${"a".repeat(32)}.cleanup.json`;
    expect(run(["--dir-remove-record", ...boundArgs(folder), name, "--expect", "1:2:none:-", "--length", "2", "--digest", "a".repeat(64)]))
      .toEqual({ status: 2, stdout: "" });
    expect(run(["--dir-sweep", ...boundArgs(folder), "keep-records"])).toEqual({ status: 2, stdout: "" });
    expect(run(["--dir-sweep", ...boundArgs(folder), "--keep-records"])).toEqual({ status: 0, stdout: "ready\nswept 1\n" });
  });
});

// The macOS helper removes a copy's temporary file only while it is the file the copy wrote: a file put at its name before the copy is
// cancelled, fails, or finds its target refused is left there, and the download reports its temporary file as left. Each case is proven
// against the helper's own file too, which is removed. `base` is a folder on the volume the chosen folder is on.
type Ending = "cancelled" | "failed" | "refused";
const ENDINGS = ["cancelled", "failed", "refused"] as const;
const theTarget: Record<Ending, string[]> = { cancelled: [], failed: ["report.pdf"], refused: ["report.pdf"] };
// A folder's entries, without the `._` entries a volume without extended attributes (exFAT) keeps them in.
const entriesOf = (folder: string): string[] => readdirSync(folder).filter((name) => !name.startsWith("._")).sort();
async function stoppedNativeCopy(ending: Ending, swap: boolean | "absent" | "directory" | "symlink" | ((path: string) => void), base: string, files?: Files) {
  const chosen = join(base, "chosen");
  mkdirSync(chosen);
  const target = join(chosen, "report.pdf");
  // A target that cannot be replaced fails the commit rename (EPERM) and nothing before it.
  if (ending === "failed") {
    writeFileSync(target, "the user's report");
    execFileSync("chflags", ["uchg", target]);
  }
  let download!: import("../browser-download-staging.js").ObservedDownload;
  let swapped = "";
  const prepared = prepare();
  const root = atStep(acrossVolumes({ ...prepared, files: files ?? prepared.files }), "copy", "copied", ({ part }) => {
    if (swap === "absent") {
      removeEntry(join(chosen, part ?? ""));
    } else if (swap) {
      swapped = join(chosen, part ?? "");
      moveAside(swapped, join(base, "the copy's own file"));
      if (swap === "directory") mkdirSync(swapped);
      else if (swap === "symlink") symlinkSync(target, swapped);
      else if (typeof swap === "function") swap(swapped);
      else writeFileSync(swapped, "the user's file");
    }
    if (ending === "refused") mkdirSync(target);
    if (ending === "cancelled") download.cancel();
  });
  const { asked, askSavePath } = dialogs();
  const item = fakeItem();
  const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
  download = staged.download;
  const done = doneOutcome(staged.download);
  await settled();
  asked[0]?.answer(target);
  await settled();
  item.complete("page data");
  try {
    return { outcome: await done, chosen, swapped, root };
  } finally {
    if (ending === "failed") execFileSync("chflags", ["nouchg", target]);
  }
}

async function expectSwappedFileLeft(ending: Ending, base: string): Promise<void> {
  const { outcome, chosen, swapped } = await stoppedNativeCopy(ending, true, base);
  expect(readFileSync(swapped, "utf8")).toBe("the user's file");
  expect(entriesOf(chosen)).toEqual([basename(swapped), ...theTarget[ending]].sort());
  expect(outcome).toEqual({ state: "interrupted", cleanup: "part-left" });
}

async function expectOwnFileRemoved(ending: Ending, base: string): Promise<void> {
  const { outcome, chosen } = await stoppedNativeCopy(ending, false, base);
  expect(entriesOf(chosen)).toEqual(theTarget[ending]);
  expect(outcome).toEqual({ state: ending === "cancelled" ? "cancelled" : "interrupted", cleanup: "removed" });
}

describe.runIf(process.platform === "darwin")("a stopped native copy's temporary file swapped for another file", () => {
  it.each(ENDINGS)("leaves a file put at the temporary file's name when the copy is %s", (ending) => expectSwappedFileLeft(ending, home));
  it.each(ENDINGS)("removes its own temporary file when the copy is %s", (ending) => expectOwnFileRemoved(ending, home));
  it.each(ENDINGS)("reports no leftover when the temporary file is already absent and the copy is %s", async (ending) => {
    const { outcome, chosen } = await stoppedNativeCopy(ending, "absent", home);
    expect(entriesOf(chosen)).toEqual(theTarget[ending]);
    expect(outcome).toEqual({ state: ending === "cancelled" ? "cancelled" : "interrupted", cleanup: "removed" });
  });
  it("leaves a symlink at the temporary file's name", async () => {
    const { outcome, chosen, swapped } = await stoppedNativeCopy("cancelled", "symlink", home);
    expect(entriesOf(chosen)).toEqual([basename(swapped)]);
    expect(outcome).toEqual({ state: "interrupted", cleanup: "part-left" });
  });
});

const runCommand = promisify(execFile);
const DETACH_OPTIONS = { timeout: 15_000, killSignal: "SIGKILL" } as const;
const VOLUME_PROBE_OPTIONS = { timeout: 3_000, killSignal: "SIGKILL" } as const;

type VolumeCommand = (file: string, args: string[], options: { timeout: number; killSignal?: NodeJS.Signals }) =>
  Promise<{ stdout: string; stderr: string }>;
type VolumeCommandError = Error & {
  code?: number | string | null;
  signal?: NodeJS.Signals | null;
  killed?: boolean;
  stdout?: string;
  stderr?: string;
};

function parseDiskImagePlist<T>(plist: string): T {
  return JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
    ...VOLUME_PROBE_OPTIONS, input: plist, encoding: "utf8",
  })) as T;
}

async function readVolumeHolders(mountPoint: string, run: VolumeCommand): Promise<string> {
  // Query the mounted filesystem as a whole, including process working directories.
  try {
    const { stdout, stderr } = await run("/usr/sbin/lsof", ["-nP", "+f", "--", mountPoint], VOLUME_PROBE_OPTIONS);
    return [stdout, stderr].filter(Boolean).join("\n").trim() || "No visible holders";
  } catch (failure) {
    const error = failure as VolumeCommandError;
    return [error.stdout, error.stderr].filter(Boolean).join("\n").trim() || (error.code === 1 ? "No visible holders" : error.message);
  }
}

async function detachTestVolume(imageDirectory: string, mountPoint: string | null, run: VolumeCommand = runCommand): Promise<void> {
  try {
    if (mountPoint === null) return;
    const diagnostics: string[] = [];
    let timedOut = false;
    for (const retryDelay of [250, 500, null]) {
      // Force only this fixture's private mount, after two normal attempts and holder diagnostics.
      const force = retryDelay === null;
      if (force) console.warn(`Forcing detach of test volume ${mountPoint}.\n${diagnostics.join("\n")}`);
      try {
        await run("hdiutil", ["detach", mountPoint, ...(force ? ["-force"] : [])], DETACH_OPTIONS);
        return;
      } catch (failure) {
        const { code, signal, killed, stderr } = failure as VolumeCommandError;
        const timeout = code === null && killed === true && signal === DETACH_OPTIONS.killSignal;
        const busy = code === osConstants.errno.EBUSY ||
          /^hdiutil: (?:couldn't (?:eject|unmount) "[^"]+"|detach failed) - Resource busy\s*$/m.test(stderr ?? "");
        const holders = await readVolumeHolders(mountPoint, run);
        diagnostics.push(`${force ? "Forced" : "Normal"} detach: code=${code} signal=${signal} killed=${killed}\nstderr: ${stderr?.trim() || "(empty)"}\nHolders:\n${holders}`);
        timedOut ||= timeout;
        if (timedOut && !existsSync(mountPoint)) {
          // The system may finish ejecting after the command is killed. A missing mount alone only proves unmount.
          try {
            const { stdout } = await run("hdiutil", ["info", "-plist"], VOLUME_PROBE_OPTIONS);
            const { images } = parseDiskImagePlist<{ images: Array<{ "image-path": string }> }>(stdout);
            if (!images.some((image) => image["image-path"] === join(imageDirectory, "volume.dmg"))) return;
          } catch (error) {
            diagnostics.push(`Could not verify that the image was ejected: ${String(error)}`);
          }
        }
        if (force || (!timeout && !busy)) {
          throw new Error(`Could not detach test volume ${mountPoint}.\n${diagnostics.join("\n")}`, { cause: failure });
        }
        await delay(retryDelay);
      }
    }
  } finally {
    if (imageDirectory) rmSync(imageDirectory, { recursive: true, force: true });
  }
}

describe("detaching the exFAT test volume", () => {
  const success = { stdout: "", stderr: "" };
  const busy = { code: osConstants.errno.EBUSY, signal: null, killed: false, stderr: "localized busy message" };
  const timeout = { code: null, signal: "SIGKILL", killed: true, stderr: "" };
  const holders = { stdout: "worker 123 cwd", stderr: "" };
  const setup = () => {
    const imageDirectory = join(home, "image");
    mkdirSync(imageDirectory);
    writeFileSync(join(imageDirectory, "volume.dmg"), "image data");
    return { imageDirectory, mountPoint: home };
  };

  it.each([["a timeout kill", timeout], ["a busy exit", busy]] as const)("retries %s without forcing detach", async (_label, failure) => {
    const { imageDirectory, mountPoint } = setup();
    const run = vi.fn<VolumeCommand>().mockRejectedValueOnce(failure).mockResolvedValueOnce(holders).mockResolvedValueOnce(success);

    await detachTestVolume(imageDirectory, mountPoint, run);

    expect(run.mock.calls.map(([file, args]) => [file, args])).toEqual([
      ["hdiutil", ["detach", mountPoint]],
      ["/usr/sbin/lsof", ["-nP", "+f", "--", mountPoint]],
      ["hdiutil", ["detach", mountPoint]],
    ]);
    expect(existsSync(imageDirectory)).toBe(false);
  });

  it.each([
    ["an empty-stderr exit", { code: 1, signal: null, killed: false, stderr: "" }, "code=1 signal=null killed=false"],
    ["an external signal", { ...timeout, killed: false }, "code=null signal=SIGKILL killed=false"],
  ] as const)("reports %s without retrying or leaking the image directory", async (_label, failure, status) => {
    const { imageDirectory, mountPoint } = setup();
    const run = vi.fn<VolumeCommand>().mockRejectedValueOnce(failure).mockResolvedValueOnce(holders);

    await expect(detachTestVolume(imageDirectory, mountPoint, run)).rejects.toThrow(`${status}\nstderr: (empty)\nHolders:\n${holders.stdout}`);
    expect(run).toHaveBeenCalledTimes(2);
    expect(existsSync(imageDirectory)).toBe(false);
  });

  it.runIf(process.platform === "darwin")("accepts a timed-out detach when the system has finished ejecting the image", async () => {
    const { imageDirectory } = setup();
    const mountPoint = join(home, "removed-mount");
    const imageList = `<?xml version="1.0"?><plist version="1.0"><dict><key>images</key><array/></dict></plist>`;
    const run = vi.fn<VolumeCommand>().mockRejectedValueOnce(timeout).mockResolvedValueOnce(holders)
      .mockResolvedValueOnce({ stdout: imageList, stderr: "" });

    await detachTestVolume(imageDirectory, mountPoint, run);

    expect(run.mock.calls[2]?.slice(0, 2)).toEqual(["hdiutil", ["info", "-plist"]]);
    expect(run).toHaveBeenCalledTimes(3);
    expect(existsSync(imageDirectory)).toBe(false);
  });

  it("logs holders before the final force attempt and reports its failure after removing the image directory", async () => {
    const { imageDirectory, mountPoint } = setup();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const run = vi.fn<VolumeCommand>().mockRejectedValueOnce(busy).mockResolvedValueOnce(holders)
        .mockRejectedValueOnce(timeout).mockResolvedValueOnce(holders).mockImplementationOnce(async () => {
          expect(warning).toHaveBeenCalledWith(expect.stringContaining(holders.stdout));
          throw { code: 1, signal: null, killed: false, stderr: "detach failed" };
        }).mockResolvedValueOnce(holders);

      await expect(detachTestVolume(imageDirectory, mountPoint, run)).rejects.toThrow(`stderr: detach failed\nHolders:\n${holders.stdout}`);
      expect(run.mock.calls[4]?.[1]).toEqual(["detach", mountPoint, "-force"]);
      expect(run).toHaveBeenCalledTimes(6);
      expect(existsSync(imageDirectory)).toBe(false);
    } finally {
      warning.mockRestore();
    }
  });
});

// A volume without exclusive rename or persistent file ids (exFAT, FAT) cannot commit a copy, so the macOS helper refuses it by name
// before it opens anything there or writes a byte. The fixtures create and attach a disk image for these cases.
describe.runIf(process.platform === "darwin")("a chosen folder on an exFAT volume", () => {
  let image = "";
  let mounted: string | null = null;
  let unavailable = "";
  const pendingHelpers = new Set<Promise<void>>();
  let restoreSpawn: (() => void) | undefined;
  beforeAll(() => {
    image = realpathSync(mkdtempSync(join(tmpdir(), "ave-download-exfat-")));
    const imagePath = join(image, "volume.dmg");
    let attachment: string;
    try {
      execFileSync("hdiutil", ["create", "-size", "64m", "-fs", "ExFAT", "-volname", "AVETEST", "-o", imagePath], { stdio: "pipe" });
      // Let the system own the mount directory so removing the image cannot traverse a still-mounted volume.
      attachment = execFileSync("hdiutil", ["attach", "-nobrowse", "-mountrandom", "/Volumes", "-plist", imagePath], { encoding: "utf8" });
    } catch (error) {
      unavailable = `hdiutil cannot create or attach an exFAT image here: ${(error as Error).message.split("\n")[0]}`;
      return;
    }
    const entities = parseDiskImagePlist<{ "system-entities": Array<{ "mount-point"?: string }> }>(attachment)["system-entities"];
    mounted = entities.find((entity) => entity["mount-point"])?.["mount-point"] ?? null;
    if (mounted === null) throw new Error("The attached exFAT test image has no mount point.");
    const spawnHelper = managedChildren.spawnManaged;
    const spawn = vi.spyOn(managedChildren, "spawnManaged").mockImplementation((...args) => {
      const child = spawnHelper(...args);
      if (args[3]?.label === "browser-download-files") {
        const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
        pendingHelpers.add(closed);
        void closed.then(() => pendingHelpers.delete(closed));
      }
      return child;
    });
    restoreSpawn = () => spawn.mockRestore();
  }, 60_000);
  afterAll(async () => {
    try {
      // Fixture file and directory reads use scoped filesystem calls. The native helper
      // owns the remaining descriptors, so await its close before ejecting.
      while (pendingHelpers.size > 0) await Promise.all(pendingHelpers);
    } finally {
      restoreSpawn?.();
      await detachTestVolume(image, mounted);
    }
  }, 90_000);
  let cases = 0;
  const onVolume = (skip: (note?: string) => never): string => {
    if (mounted === null) skip(unavailable);
    cases += 1;
    const base = join(mounted as string, `case-${cases}`);
    mkdirSync(base);
    return base;
  };

  const savedInto = async (chosen: string, files?: Files) => {
    const prepared = prepare();
    const root = acrossVolumes({ ...prepared, files: files ?? prepared.files });
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    await settled();
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    item.complete("page data");
    return { outcome: await done, notice: staged.download.getNotice(), root };
  };

  it.for([false, true])("refuses a download saved there by name, writing nothing, with an existing target: %s", async (existing, { skip }) => {
    const chosen = onVolume(skip);
    if (existing) writeFileSync(join(chosen, "report.pdf"), "the user's report");
    const { outcome, notice, root } = await savedInto(chosen);
    expect(outcome.state).toBe("interrupted");
    expect(notice).toBe("unsupported-volume");
    expect(entriesOf(chosen)).toEqual(existing ? ["report.pdf"] : []);
    if (existing) expect(readFileSync(join(chosen, "report.pdf"), "utf8")).toBe("the user's report");
    expect(await root.files.listRecords(root)).toEqual([]);
  });

  it("answers `refused volume` before `ready`, before it opens an existing target", ({ skip }) => {
    const chosen = onVolume(skip);
    writeFileSync(join(chosen, "report.pdf"), "the user's report");
    const root = prepare();
    const source = "0123456789abcdef0123456789abcdef";
    writeFileSync(join(root.path, source), "page data");
    const folder = statSync(chosen, { bigint: true });
    let transcript = "";
    let status: number | null = 0;
    try {
      transcript = execFileSync(macHelper(), ["--dir-copy", root.path, String(root.dev), String(root.ino), source, chosen,
        String(folder.dev), String(folder.ino), "report.pdf", `.${source}.part`, HIDDEN_FOR_RECOVERY], { input: "cc", encoding: "utf8" });
    } catch (error) {
      ({ stdout: transcript, status } = error as { stdout: string; status: number | null });
    }
    expect({ transcript, status }).toEqual({ transcript: "refused volume\n", status: 3 });
    expect(entriesOf(chosen)).toEqual(["report.pdf"]);
  });
});

describe.runIf(process.platform === "darwin")("a chosen folder whose volume capabilities cannot be read", () => {
  it("ends the download interrupted with the volume-unknown notice", async () => {
    const prepared = prepare();
    const root = acrossVolumes({ ...prepared, files: _helperFileOperationsForTest(macHelper("-volume-unknown")) });
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    const done = doneOutcome(staged.download);
    await settled();
    const chosen = chosenFolder();
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    item.complete("page data");
    expect((await done).state).toBe("interrupted");
    expect(staged.download.getNotice()).toBe("volume-unknown");
    expect(readdirSync(chosen)).toEqual([]);
  });
});

describe.runIf(process.platform === "linux")("a Linux copy whose temporary file cannot be removed when it stops", () => {
  it("reports the temporary file as left", async () => {
    const prepared = acrossVolumes(prepare());
    const { asked, askSavePath } = dialogs();
    const item = fakeItem();
    let download!: Observed;
    // Stopped once the copy has written its temporary file: at `ready` the file is not created yet, so nothing would be left.
    const root = atStep(prepared, "copy", "copied", () => {
      // The copy's file is moved aside to be checked and removed; that removal fails, so the file stays under its hidden name.
      hooks.unlinkFault = /.removing$/u;
      download.cancel();
    });
    const staged = stageBrowserDownload(item, { root, askSavePath }, Promise.resolve());
    download = staged.download;
    const done = doneOutcome(staged.download);
    await settled();
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    asked[0]?.answer(join(chosen, "report.pdf"));
    await settled();
    item.complete("x".repeat(3 * 1024 * 1024));
    expect(await done).toEqual({ state: "interrupted", cleanup: "part-left" });
    const left = readdirSync(chosen);
    expect(left).toEqual([expect.stringMatching(/^\.[0-9a-f]{32}\.removing$/u)]);
  });

  // A file put at the temporary file's name once the copy has written it, as a user or another program may.
  const swapAt = (chosen: string, part: string): void => {
    moveAside(join(chosen, part), join(chosen, "elsewhere"));
    writeFileSync(join(chosen, part), "the user's file");
  };
  const copyInto = () => {
    const root = prepare();
    writeFileSync(join(root.path, "0123456789abcdef0123456789abcdef"), "staged");
    const chosen = join(home, "chosen");
    mkdirSync(chosen);
    const info = statSync(chosen, { bigint: true });
    return { root, chosen, folder: { path: chosen, dev: info.dev, ino: info.ino } };
  };
  const part = ".0123456789abcdef0123456789abcdef.part";

  it("rolls back a replacement introduced after the held commit check", async () => {
    const { root, chosen, folder } = copyInto();
    hooks.afterLstat = (path) => {
      if (!path.startsWith("/proc/self/fd/") || basename(path) !== part) return;
      hooks.afterLstat = null;
      swapAt(chosen, part);
    };
    await expect(root.files.copy(root, "0123456789abcdef0123456789abcdef", folder, "report.pdf", part, () => true, new AbortController().signal))
      .rejects.toMatchObject({ refusal: "target" });
    expect(readFileSync(join(chosen, part), "utf8")).toBe("the user's file");
    expect(readFileSync(join(chosen, "elsewhere"), "utf8")).toBe("staged");
    expect(existsSync(join(chosen, "report.pdf"))).toBe(false);
  });

  it("never removes a file put at the temporary file's name when the copy is cancelled", async () => {
    const { root, chosen, folder } = copyInto();
    const proceed = (step: Step): boolean => {
      if (step !== "copied") return true;
      swapAt(chosen, part);
      return false;
    };
    await expect(root.files.copy(root, "0123456789abcdef0123456789abcdef", folder, "report.pdf", part, proceed, new AbortController().signal))
      .rejects.toThrow(/temporary file is left/u);
    expect(readFileSync(join(chosen, part), "utf8")).toBe("the user's file");
    expect(readdirSync(chosen).sort()).toEqual([part, "elsewhere"]);
    expectOnlyHeldPathOperations();
  });

  it("never removes a file put at the temporary file's name when the copy fails", async () => {
    const { root, chosen, folder } = copyInto();
    const proceed = (step: Step): boolean => {
      if (step !== "copied") return true;
      swapAt(chosen, part);
      // The chosen name now holds a folder, which the commit refuses to replace.
      mkdirSync(join(chosen, "report.pdf"));
      return true;
    };
    await expect(root.files.copy(root, "0123456789abcdef0123456789abcdef", folder, "report.pdf", part, proceed, new AbortController().signal))
      .rejects.toMatchObject({ refusal: "target" });
    expect(readFileSync(join(chosen, part), "utf8")).toBe("the user's file");
    expect(readdirSync(chosen).sort()).toEqual([part, "elsewhere", "report.pdf"]);
    expectOnlyHeldPathOperations();
  });
});
