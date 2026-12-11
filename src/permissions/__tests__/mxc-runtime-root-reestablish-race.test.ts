/**
 * Races around a macOS runtime root, staged through the filesystem calls the module makes. A root removed while Ave
 * runs is established again only by creating it; at start-up a name another process took is skipped; a lock file
 * another start-up's sweep removed before this open locked it is not taken for this process's; and a filesystem
 * without file locks is refused with its own reason.
 */
import * as fs from "node:fs";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  AVE_APP_ID, _forgetMxcRuntimeRootForTest, createMxcRunStaging, establishMxcRuntimeRoot, MxcRuntimeRootUnsupportedFilesystemError,
  requireMxcContainerStartRoot, type MxcRuntimeHost,
} from "../mxc-runtime-root.js";

const intruder = vi.hoisted(() => ({
  /** The next creation of this path is beaten by another directory made at the same path first. */
  path: undefined as string | undefined,
  /** The next creation of an instance root is beaten the same way, whatever its random name. */
  nextRoot: false,
  /** The next lock file created is removed right after its open, as a sweep that locked it first would. */
  sweepNextLock: false,
  /** Opening a lock file fails as on a filesystem without file locks: `ENOTSUP`, or errno 102 (`EOPNOTSUPP`), which
   * Node on macOS names only "Unknown system error -102". */
  noLocks: false as false | "ENOTSUP" | "EOPNOTSUPP",
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const mkdirSync = ((path: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    const instance = intruder.nextRoot && /\/mxc-runtime\/[0-9a-f]{8}$/u.test(String(path));
    if (instance || (intruder.path !== undefined && String(path) === intruder.path)) {
      intruder.path = undefined;
      intruder.nextRoot = false;
      // Private and this account's, so only its being a different directory can refuse it.
      actual.mkdirSync(path, { mode: 0o700 });
    }
    return actual.mkdirSync(path, options);
  }) as typeof actual.mkdirSync;
  const openSync = ((path: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
    const lock = String(path).endsWith(".lock");
    if (lock && intruder.noLocks === "ENOTSUP") throw Object.assign(new Error("Operation not supported"), { code: "ENOTSUP", errno: -45 });
    if (lock && intruder.noLocks === "EOPNOTSUPP") {
      throw Object.assign(new Error("Unknown system error -102"), { code: "Unknown system error -102", errno: -102 });
    }
    const fd = actual.openSync(path, flags ?? "r", mode);
    if (lock && intruder.sweepNextLock && typeof flags === "number" && (flags & actual.constants.O_CREAT) !== 0) {
      intruder.sweepNextLock = false;
      actual.unlinkSync(path);
    }
    return fd;
  }) as typeof actual.openSync;
  return { ...actual, mkdirSync, openSync, default: { ...actual, mkdirSync, openSync } };
});

let scratch: string;
let host: MxcRuntimeHost;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "ave-rt-race-")));
  const home = join(scratch, "user", ".ave");
  fs.mkdirSync(home, { recursive: true });
  host = {
    platform: "darwin", cacheHome: join(scratch, "cache"), uid: process.getuid?.() ?? -1, pid: process.pid, aveHome: home,
    processExists: (pid) => pid === process.pid, processStart: (pid) => (pid === process.pid ? "self-start" : null),
  };
});

afterEach(() => {
  intruder.path = undefined;
  intruder.nextRoot = false;
  intruder.sweepNextLock = false;
  intruder.noLocks = false;
  _forgetMxcRuntimeRootForTest(host.cacheHome);
  rmSync(scratch, { recursive: true, force: true });
});

it.runIf(process.platform === "darwin")("refuses a directory that takes a removed root's place before it is created again", () => {
  const root = establishMxcRuntimeRoot(host);
  rmSync(join(host.cacheHome, AVE_APP_ID), { recursive: true });
  intruder.path = root;
  expect(() => createMxcRunStaging(host)).toThrow(/no longer the directory established/u);
  expect(intruder.path).toBeUndefined();
});

const darwin = process.platform === "darwin";
const LOCK = fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | 0x20;
const parentOf = (): string => join(host.cacheHome, AVE_APP_ID, "mxc-runtime");

it.runIf(darwin)("at start-up, skips a name whose root another process made first and gives up that name's lock", () => {
  intruder.nextRoot = true;
  const root = establishMxcRuntimeRoot(host);
  const names = fs.readdirSync(parentOf());
  const taken = names.filter((name) => /^[0-9a-f]{8}$/u.test(name) && join(parentOf(), name) !== root);
  expect(taken).toHaveLength(1);
  // The other directory is left as it is, and no lock of this process's stays beside it.
  expect(fs.readdirSync(join(parentOf(), taken[0] as string))).toEqual([]);
  expect(names).not.toContain(`${taken[0]}.lock`);
  expect(() => fs.openSync(`${root}.lock`, LOCK)).toThrow(expect.objectContaining({ code: "EAGAIN" }));
});

it.runIf(darwin)("does not take a lock on a file another start-up's sweep removed as its own", () => {
  intruder.sweepNextLock = true;
  const root = establishMxcRuntimeRoot(host);
  // Only the lock at the name the root has is held; the removed file's name has neither lock nor root.
  expect(fs.readdirSync(parentOf()).filter((name) => name.endsWith(".lock"))).toEqual([`${root.slice(-8)}.lock`]);
  expect(() => fs.openSync(`${root}.lock`, LOCK)).toThrow(expect.objectContaining({ code: "EAGAIN" }));
});

it.runIf(darwin).each(["ENOTSUP", "EOPNOTSUPP"] as const)("refuses a cache directory on a filesystem without file locks (%s), with that reason, for as long as Ave runs", (errno) => {
  intruder.noLocks = errno;
  expect(() => establishMxcRuntimeRoot(host)).toThrow(MxcRuntimeRootUnsupportedFilesystemError);
  intruder.noLocks = false;
  expect(() => requireMxcContainerStartRoot(host)).toThrow(MxcRuntimeRootUnsupportedFilesystemError);
  expect(() => createMxcRunStaging(host)).toThrow(/does not support file locks/u);
});
