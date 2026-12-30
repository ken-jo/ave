import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";

import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  createUtf8FileAtomicIf,
  isCommittedAtomicWriteError,
  isMissingPathError,
  replaceStagedFile,
  replaceStagedFileAsync,
  replaceUtf8FileAtomicIf,
  replaceUtf8FileAtomicSyncIf,
  setAtomicWriteGuard,
  syncExistingFileSync,
  writeFileAtomic,
  writeUtf8FileAtomic,
  writeUtf8FileAtomicSync,
  writeUtf8FileAtomicWithRetry,
} from "../atomic-file.js";
import {
  BACKGROUND_ATTEMPTS,
  BACKGROUND_BUDGET_MS,
  SYNC_UI_BLOCKING_ATTEMPTS,
  SYNC_UI_BLOCKING_BUDGET_MS,
  transientFsLockDelayMs,
} from "../transient-fs-lock-retry.js";
import { retryOnTransientFsLock } from "../transient-fs-lock-retry.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

const staging = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: string) => void) | undefined,
  beforeRename: undefined as (() => void) | undefined,
  beforeUnlink: undefined as ((path: string) => void) | undefined,
}));
const atStaging = (path: unknown) => {
  if (!String(path).endsWith(".tmp") || !staging.beforeOpen) return;
  const run = staging.beforeOpen;
  staging.beforeOpen = undefined;
  run(String(path));
};
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => { atStaging(args[0]); return actual.openSync(...args); },
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      if (String(args[0]).endsWith(".tmp")) staging.beforeUnlink?.(String(args[0]));
      return actual.unlinkSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      staging.beforeRename?.();
      return actual.renameSync(...args);
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    default: {
      ...actual,
      open: (...args: Parameters<typeof actual.open>) => { atStaging(args[0]); return actual.open(...args); },
    },
  };
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-atomic-file-"));
});

afterEach(async () => {
  staging.beforeOpen = undefined;
  staging.beforeRename = undefined;
  staging.beforeUnlink = undefined;
  await cleanupTmpDir(dir);
});

it.runIf(process.platform === "win32")("keeps a different file substituted for the published stage during cleanup", async () => {
  const target = join(dir, "created.txt");
  let stagePath = "";
  let committed: unknown;
  const ticket = { committed: vi.fn(), failed: vi.fn() };
  staging.beforeUnlink = (path) => {
    stagePath = path;
    const retained = join(dir, "retained.txt");
    renameSync(path, retained);
    writeFileSync(path, "Other writer's file");
    throw Object.assign(new Error("Transient stage lock"), { code: "EBUSY" });
  };
  setAtomicWriteGuard(() => ticket);
  try {
    await createUtf8FileAtomicIf(target, "Published bytes", () => true);
  } catch (error) {
    committed = error;
  } finally {
    setAtomicWriteGuard(undefined);
  }
  expect(ticket.committed).toHaveBeenCalledOnce();
  expect(ticket.failed).not.toHaveBeenCalled();
  expect(isCommittedAtomicWriteError(committed)).toBe(true);
  expect(committed).toMatchObject({ code: "ATOMIC_FILE_STAGE_CLEANUP_FAILED" });
  expect(readFileSync(target, "utf8")).toBe("Published bytes");
  expect(readFileSync(stagePath, "utf8")).toBe("Other writer's file");
});

describe("asynchronous write evidence", () => {
  afterEach(() => setAtomicWriteGuard(undefined));

  it.each([true, false])("settles the ticket after staged evidence and publication (%s)", async (allowed) => {
    const path = join(dir, "guarded.txt");
    writeFileSync(path, "old");
    const events: string[] = [];
    const delayed = async (name: string) => {
      await Promise.resolve();
      events.push(name);
    };
    setAtomicWriteGuard(() => { throw new Error("sync guard unexpectedly selected"); }, undefined, async () => {
      await delayed("intent");
      return { committed: () => delayed("committed"), failed: () => delayed("failed") };
    });
    const pending = replaceUtf8FileAtomicIf(path, "new", () => {
      events.push("check");
      return allowed;
    }, undefined, async (_identity, stage, beforeDiscard) => {
      expect(readFileSync(stage, "utf8")).toBe("new");
      beforeDiscard(() => delayed("discard"));
      await delayed("evidence");
    }, () => { events.push("publish"); });
    expect(events).toEqual([]);
    expect(readdirSync(dir)).toEqual(["guarded.txt"]);
    await expect(pending).resolves.toBe(allowed);
    expect(events).toEqual(["intent", "evidence", "check", ...(allowed ? ["publish", "committed"] : ["discard", "failed"])]);
    expect(readFileSync(path, "utf8")).toBe(allowed ? "new" : "old");
    expect(readdirSync(dir)).toEqual(["guarded.txt"]);
  });

  it("withdraws staged evidence without removing a substituted candidate after an asynchronous hook", async () => {
    const path = join(dir, "guarded.txt");
    writeFileSync(path, "old");
    const discard = vi.fn(async () => {});
    let staged = "";
    await expect(replaceUtf8FileAtomicIf(path, "new", () => true, undefined, async (_identity, stage, beforeDiscard) => {
      staged = stage;
      beforeDiscard(discard);
      await Promise.resolve();
      renameSync(stage, join(dir, "other.txt"));
      writeFileSync(stage, "new");
    })).rejects.toThrow("stage changed");
    expect(discard).toHaveBeenCalledOnce();
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(readFileSync(staged, "utf8")).toBe("new");
  });

  it("leaves the original and stage intact when evidence rollback fails", async () => {
    const path = join(dir, "guarded.txt");
    writeFileSync(path, "old");
    const error = Object.assign(new Error("cannot withdraw evidence"), { code: "ENOENT" });
    let staged = "";
    await expect(replaceUtf8FileAtomicIf(path, "new", () => false, undefined, (_identity, stage, beforeDiscard) => {
      staged = stage;
      beforeDiscard(() => Promise.reject(error));
    })).rejects.toBe(error);
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(readFileSync(staged, "utf8")).toBe("new");
  });
});

describe.runIf(process.platform === "win32")("cooperative guarded writes", () => {
  afterEach(() => {
    vi.useRealTimers();
    setAtomicWriteGuard(undefined);
  });

  it("keeps the original bytes and fails the ticket when authority expires during a lock delay", async () => {
    vi.useFakeTimers();
    const target = join(dir, "guarded.txt");
    writeFileSync(target, "old");
    const ticket = { committed: vi.fn(), failed: vi.fn() };
    setAtomicWriteGuard(() => ticket);
    const locked = Object.assign(new Error("sharing violation"), { code: "EBUSY" });
    staging.beforeRename = vi.fn(() => { throw locked; });
    let current = true;
    const check = vi.fn(() => current);
    const pending = replaceUtf8FileAtomicIf(target, "new", check);
    expect(check).toHaveBeenCalledOnce();
    expect(ticket.failed).not.toHaveBeenCalled();
    current = false;
    await vi.advanceTimersByTimeAsync(transientFsLockDelayMs(1));
    await expect(pending).resolves.toBe(false);
    expect(check).toHaveBeenCalledTimes(2);
    expect(staging.beforeRename).toHaveBeenCalledOnce();
    expect(ticket.failed).toHaveBeenCalledOnce();
    expect(ticket.committed).not.toHaveBeenCalled();
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["guarded.txt"]);
  });

  it.each(["new file", "new bytes"])("does not rename or delete a changed stage during retry (%s)", async (change) => {
    vi.useFakeTimers();
    const target = join(dir, "guarded.txt");
    writeFileSync(target, "old");
    const ticket = { committed: vi.fn(), failed: vi.fn() };
    setAtomicWriteGuard(() => ticket);
    staging.beforeRename = vi.fn(() => { throw Object.assign(new Error("locked"), { code: "EBUSY" }); });
    const pending = replaceUtf8FileAtomicIf(target, "new", () => true);
    const check = expect(pending).rejects.toThrow("stage changed during retry");
    const name = readdirSync(dir).find((candidate) => candidate.endsWith(".tmp"));
    if (!name) throw new Error("Expected pending stage");
    const path = join(dir, name);
    if (change === "new file") {
      const locked = staging.beforeRename;
      staging.beforeRename = undefined;
      renameSync(path, join(dir, "moved.txt"));
      staging.beforeRename = locked;
    }
    writeFileSync(path, change === "new file" ? "new" : "bad");
    await vi.advanceTimersByTimeAsync(transientFsLockDelayMs(1));
    await check;
    expect(staging.beforeRename).toHaveBeenCalledOnce();
    expect(ticket.failed).toHaveBeenCalledOnce();
    expect(ticket.committed).not.toHaveBeenCalled();
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(readFileSync(path, "utf8")).toBe(change === "new file" ? "new" : "bad");
  });

  it("keeps publication pending until the last cleanup attempt, then reports a committed failure", async () => {
    vi.useFakeTimers();
    const target = join(dir, "published.txt");
    const ticket = { committed: vi.fn(), failed: vi.fn() };
    const admission = vi.fn();
    setAtomicWriteGuard(() => ticket, admission);
    const locked = Object.assign(new Error("sharing violation"), { code: "EACCES" });
    const unlink = vi.fn(() => { throw locked; });
    staging.beforeUnlink = unlink;
    const pending = createUtf8FileAtomicIf(target, "published", () => true);
    const rejected = expect(pending).rejects.toMatchObject({ committed: true, cause: locked });
    const first = admission.mock.calls.length;
    expect(unlink).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(SYNC_UI_BLOCKING_BUDGET_MS - 1);
    expect(unlink).toHaveBeenCalledTimes(SYNC_UI_BLOCKING_ATTEMPTS - 1);
    expect(ticket.committed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(unlink).toHaveBeenCalledTimes(SYNC_UI_BLOCKING_ATTEMPTS);
    expect(admission).toHaveBeenCalledTimes(first + SYNC_UI_BLOCKING_ATTEMPTS - 1);
    expect(ticket.committed).toHaveBeenCalledOnce();
    expect(ticket.failed).not.toHaveBeenCalled();
    expect(readFileSync(target, "utf8")).toBe("published");
  });

  it("yields to an ordinary event-loop turn before retrying a locked rename", async () => {
    const target = join(dir, "ordinary.txt");
    const turns: string[] = [];
    staging.beforeRename = () => {
      staging.beforeRename = undefined;
      turns.push("locked");
      setTimeout(() => turns.push("timer"), 0);
      throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
    };
    const result = await replaceUtf8FileAtomicIf(target, "new", () => true, PRIVATE_FILE_MODE, undefined, () => turns.push("committed"));
    expect(result).toBe(true);
    expect(turns).toEqual(["locked", "timer", "committed"]);
    expect(readFileSync(target, "utf8")).toBe("new");
  });
});

it("refuses a guarded atomic write when authority expires between replacement attempts", async () => {
  const target = join(dir, "guarded.txt");
  writeFileSync(target, "old");
  let current = true;
  const attempt = vi.fn(() => undefined);
  attempt.mockImplementationOnce(() => {
    throw Object.assign(new Error("Locked"), { code: "EACCES" });
  });
  vi.doMock("node:process", async original => ({
    ...await original<typeof import("node:process")>(),
    platform: "win32",
  }));
  vi.resetModules();
  staging.beforeRename = attempt;
  try {
    const { replaceUtf8FileAtomicIf: guardedReplace } = await import("../atomic-file.js");
    const pending = guardedReplace(target, "new", () => current);
    current = false;
    await expect(pending).resolves.toBe(false);
    expect(attempt).toHaveBeenCalledOnce();
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["guarded.txt"]);
  } finally {
    vi.doUnmock("node:process");
    vi.resetModules();
  }
});

describe("syncExistingFileSync", () => {
  it("flushes an existing file without changing its bytes or modification time", () => {
    const target = join(dir, "transcript.jsonl");
    writeFileSync(target, "saved\n");
    const earlier = new Date("2020-01-01T00:00:00Z");
    utimesSync(target, earlier, earlier);
    const before = statSync(target, { bigint: true });

    syncExistingFileSync(target);

    expect(readFileSync(target, "utf8")).toBe("saved\n");
    expect(statSync(target, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
  });

  it.each(["win32", "linux"] as const)("syncs and closes the file before the supported directory on %s", (platform) => {
    const openFile = vi.fn(() => 11);
    const open = vi.fn(() => 12);
    const events: string[] = [];
    const target = join(dir, "transcript.jsonl");

    syncExistingFileSync(target, {
      platform, openFile, open,
      fsync: (fd) => { events.push(`sync:${fd}`); },
      close: (fd) => { events.push(`close:${fd}`); },
    });

    expect(openFile).toHaveBeenCalledWith(target, platform === "win32" ? "r+" : "r");
    expect(events).toEqual(platform === "win32"
      ? ["sync:11", "close:11"]
      : ["sync:11", "close:11", "sync:12", "close:12"]);
    if (platform === "win32") expect(open).not.toHaveBeenCalled();
    else expect(open).toHaveBeenCalledWith(dir);
  });

  it.each(["open", "file sync", "file close", "directory sync", "directory close"])("propagates %s failure", (step) => {
    const failure = new Error(step);
    const close = vi.fn((fd: number) => {
      if ((step === "file close" && fd === 11) || (step === "directory close" && fd === 12)) throw failure;
    });
    const run = () => syncExistingFileSync(join(dir, "transcript.jsonl"), {
      platform: "linux",
      openFile: () => { if (step === "open") throw failure; return 11; },
      open: () => 12,
      fsync: (fd) => {
        if ((step === "file sync" && fd === 11) || (step === "directory sync" && fd === 12)) throw failure;
      },
      close,
    });

    if (step.startsWith("directory")) expect(run).toThrow("parent directory sync failed");
    else expect(run).toThrow(failure);
    if (step !== "open") expect(close).toHaveBeenCalledWith(11);
    if (step.startsWith("directory")) expect(close).toHaveBeenCalledWith(12);
  });
});

describe("replaceStagedFile", () => {
  it("yields on a Windows lock and rechecks admission before publishing in the same turn", async () => {
    const events: string[] = [];
    const locked = Object.assign(new Error("Locked"), { code: "EBUSY" });
    const rename = vi.fn().mockImplementationOnce(() => { throw locked; });
    vi.useFakeTimers();
    try {
      const pending = replaceStagedFileAsync("stage", "target", {
        platform: "win32", rename,
        withRenameAdmission(write) {
          events.push("validate");
          queueMicrotask(() => events.push("tick"));
          write();
          events.push("publish");
        },
      }, () => events.push("before"), () => events.push("committed"));
      expect(rename).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(transientFsLockDelayMs(1));
      await pending;
      expect(rename).toHaveBeenCalledTimes(2);
      expect(events).toEqual(["before", "validate", "tick", "before", "validate", "committed", "publish", "tick"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never retries a failed publication after a successful rename", async () => {
    const error = Object.assign(new Error("post-rename failure"), { code: "EBUSY" });
    const rename = vi.fn();
    await expect(replaceStagedFileAsync("stage", "target", { platform: "win32", rename },
      undefined, () => { throw error; })).rejects.toBe(error);
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it("keeps the original lock budget on the asynchronous path", async () => {
    const locked = Object.assign(new Error("Locked"), { code: "EACCES" });
    const rename = vi.fn(() => { throw locked; });
    vi.useFakeTimers();
    try {
      const pending = replaceStagedFileAsync("stage", "target", { platform: "win32", rename });
      const rejected = expect(pending).rejects.toBe(locked);
      await vi.advanceTimersByTimeAsync(SYNC_UI_BLOCKING_BUDGET_MS - 1);
      expect(rename).toHaveBeenCalledTimes(SYNC_UI_BLOCKING_ATTEMPTS - 1);
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
      expect(rename).toHaveBeenCalledTimes(SYNC_UI_BLOCKING_ATTEMPTS);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the stage pending until selection rejects expired authority and then cleans up", async () => {
    const target = join(dir, "document.txt");
    writeFileSync(target, "old");
    const denied = Object.assign(new Error("Expired"), { code: "EACCES" });
    let authorized = true;
    const rename = vi.fn(() => {
      queueMicrotask(() => { authorized = false; });
      throw Object.assign(new Error("Locked"), { code: "EACCES" });
    });
    const withRenameAdmission = vi.fn((write: () => void) => {
      if (!authorized) throw denied;
      write();
    });
    const pending = writeFileAtomic(target, "new", async () => {}, () => "stage.tmp",
      (stage) => replaceStagedFileAsync(stage, target, { platform: "win32", rename, withRenameAdmission }));
    await expect(pending).rejects.toBe(denied);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(withRenameAdmission).toHaveBeenCalledTimes(2);
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["document.txt"]);
  });

  it("checks authority before using the default replacement runtime", () => {
    const source = join(dir, "staged.tmp");
    const target = join(dir, "document.txt");
    writeFileSync(source, "new");
    writeFileSync(target, "old");
    const denied = new Error("Authority expired");
    const beforeRename = vi.fn(() => { throw denied; });

    expect(() => replaceStagedFile(source, target, undefined, beforeRename)).toThrow(denied);
    expect(beforeRename).toHaveBeenCalledTimes(1);
    expect(readFileSync(source, "utf8")).toBe("new");
    expect(readFileSync(target, "utf8")).toBe("old");
  });

  it("revalidates authority before every replacement attempt after transient contention", async () => {
    const source = join(dir, "staged.tmp");
    const target = join(dir, "document.txt");
    writeFileSync(source, "new");
    writeFileSync(target, "old");
    const events: string[] = [];
    let attempts = 0;

    await replaceStagedFileAsync(source, target, {
      platform: "win32",
      rename(from, to) {
        attempts += 1;
        events.push("rename");
        if (attempts < 3) throw Object.assign(new Error("Locked"), { code: "EACCES" });
        renameSync(from, to);
      },

    }, () => { events.push("guard"); });

    expect(events).toEqual(["guard", "rename", "guard", "rename", "guard", "rename"]);
    expect(readFileSync(target, "utf8")).toBe("new");
  });

  it("aborts an authority failure after a retry delay even when its error resembles a file lock", async () => {
    const source = join(dir, "staged.tmp");
    const target = join(dir, "document.txt");
    writeFileSync(source, "new");
    writeFileSync(target, "old");
    let authorized = true;
    const denied = Object.assign(new Error("Authority expired"), { code: "EACCES" });
    const rename = vi.fn(() => { throw Object.assign(new Error("Locked"), { code: "EACCES" }); });

    const beforeRename = vi.fn(() => { if (!authorized) throw denied; });

    const pending = replaceStagedFileAsync(source, target, { platform: "win32", rename }, beforeRename);
    authorized = false;
    await expect(pending).rejects.toBe(denied);
    expect(beforeRename).toHaveBeenCalledTimes(2);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(readFileSync(source, "utf8")).toBe("new");
    expect(readFileSync(target, "utf8")).toBe("old");
  });
});

it("refuses atomic creation if an entry appears at publication", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ave-create-exclusive-"));
  const target = join(dir, "instructions.md");
  try {
    const created = await createUtf8FileAtomicIf(target, "Candidate", () => {
      writeFileSync(target, "Concurrent write", { flag: "wx" });
      return true;
    });
    expect(created).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("Concurrent write");
    expect(readdirSync(dir)).toEqual(["instructions.md"]);
  } finally {
    await cleanupTmpDir(dir);
  }
});

describe("writeUtf8FileAtomicSync", () => {

  it("creates a missing parent namespace before the atomic write", () => {
    const target = join(dir, "nested", "settings.json");

    writeUtf8FileAtomicSync(target, "created");

    expect(readFileSync(target, "utf8")).toBe("created");
    if (process.platform !== "win32") {
      expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
    }
  });

  it("atomically replaces UTF-8 content without leaving a staging file", () => {
    const target = join(dir, "settings.json");
    writeFileSync(target, "old", "utf8");

    writeUtf8FileAtomicSync(target, "새 내용\n", 0o600);

    expect(readFileSync(target, "utf8")).toBe("새 내용\n");
    expect(readdirSync(dir)).toEqual(["settings.json"]);
    if (process.platform !== "win32") {
      expect(statSync(target).mode & 0o777).toBe(0o600);
    }
  });

  for (const [kind, write] of [
    ["sync", async (path: string, content: string) => { writeUtf8FileAtomicSync(path, content); }],
    ["async", writeUtf8FileAtomic],
  ] as const) {
    it(`refuses a link planted at the staging path instead of writing through it (${kind})`, async (ctx: TestContext) => {
      const outside = join(dir, "outside.txt");
      const target = join(dir, "settings.json");
      writeFileSync(outside, "user\n");
      writeFileSync(target, "old");
      try { symlinkSync(outside, join(dir, "probe")); } catch { ctx.skip(); }
      let planted: string | undefined;
      staging.beforeOpen = (path) => {
        symlinkSync(outside, path);
        planted = path;
      };
      await expect(write(target, "staged\n")).rejects.toMatchObject({ code: "EEXIST" });
      expect(planted?.startsWith(join(dir, ".settings.json."))).toBe(true);
      expect(readFileSync(outside, "utf8")).toBe("user\n");
      expect(readFileSync(target, "utf8")).toBe("old");
    });
  }

  it("keeps the destination intact when a final replacement precondition fails", () => {
    const target = join(dir, "AGENTS.md");
    writeFileSync(target, "user edit", "utf8");

    const replaced = replaceUtf8FileAtomicSyncIf(
      target,
      "packaged update",
      () => false,
    );

    expect(replaced).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("user edit");
    expect(readdirSync(dir)).toEqual(["AGENTS.md"]);
  });

  it("residual TOCTOU window stays whole-file: an external write between check and rename is replaced atomically, never partial (#1640)", () => {
    // Precondition plus rename is not filesystem CAS; a race may only produce whole-file last-writer-wins with no staging residue.
    const target = join(dir, "AGENTS.md");
    writeFileSync(target, "packaged prior", "utf8");

    const replaced = replaceUtf8FileAtomicSyncIf(target, "migrated content", () => {
      writeFileSync(target, "racing external editor content", "utf8");
      return true;
    });

    expect(replaced).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("migrated content");
    expect(readdirSync(dir)).toEqual(["AGENTS.md"]);
  });

  it("cleans its unique temporary file when the final rename fails", () => {
    const target = join(dir, "existing-directory");
    mkdirSync(target);

    expect(() => writeUtf8FileAtomicSync(target, "not committed")).toThrow();

    expect(readdirSync(dir)).toEqual(["existing-directory"]);
    expect(readdirSync(target)).toEqual([]);
  });

  it("marks a post-rename directory sync failure as already committed", () => {
    const target = join(dir, "committed.json");
    const fakeDirectoryFd = 0x7fff_ffff;
    const writeWithDirectorySyncRuntime = writeUtf8FileAtomicSync as unknown as (
      filePath: string,
      content: string,
      mode: number | undefined,
      runtime: {
        platform: NodeJS.Platform;
        open(parentDir: string): number;
        fsync(fd: number): void;
        close(fd: number): void;
      },
    ) => void;
    let thrown: unknown;

    try {
      writeWithDirectorySyncRuntime(target, "committed", undefined, {
        platform: "linux",
        open: () => fakeDirectoryFd,
        fsync: () => {
          throw Object.assign(new Error("forced directory fsync failure"), { code: "EIO" });
        },
        close: () => undefined,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({
      code: "ATOMIC_FILE_DIRECTORY_SYNC_FAILED",
      committed: true,
    });
    expect(isCommittedAtomicWriteError(thrown)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("committed");
    expect(readdirSync(dir)).toEqual(["committed.json"]);
  });

  it("recognises only the Error this module throws as committed", () => {
    // Committed-write failures require Error instances, not arbitrary committed:true objects.
    expect(isCommittedAtomicWriteError({ committed: true })).toBe(false);
    expect(isCommittedAtomicWriteError(Object.assign(new Error("x"), { committed: true }))).toBe(true);
    expect(isCommittedAtomicWriteError(new Error("x"))).toBe(false);
  });

  it.runIf(process.platform === "win32")("retries transient Windows replacement failures and commits whole bytes", async () => {
    const target = join(dir, "windows.json");
    writeFileSync(target, "old", "utf8");
    let attempts = 0;
    staging.beforeRename = () => {
      if (++attempts < 3) throw Object.assign(new Error("transient"), { code: "EACCES" });
    };
    await writeUtf8FileAtomicWithRetry(target, "new");
    expect(attempts).toBe(3);
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(readdirSync(dir)).toEqual(["windows.json"]);
  });

  it.each(["EPERM", "EACCES"])("fails a terminal sync write immediately on %s and preserves the Windows target", (code) => {
    const target = join(dir, "windows.json");
    writeFileSync(target, "old", "utf8");
    let attempts = 0;
    const writeWithRuntime = writeUtf8FileAtomicSync as unknown as (
      path: string,
      content: string,
      mode: number | undefined,
      runtime: { platform: NodeJS.Platform; open(path: string): number; fsync(fd: number): void; close(fd: number): void; rename(from: string, to: string): void },
    ) => void;

    expect(() => writeWithRuntime(target, "new", undefined, {
      platform: "win32",
      open: () => 0,
      fsync: () => undefined,
      close: () => undefined,
      rename: () => {
        attempts += 1;
        throw Object.assign(new Error("persistent"), { code });
      },
    })).toThrow("persistent");
    expect(attempts).toBe(1);
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["windows.json"]);
  });

  it("keeps the interactive and background retry curves while yielding between attempts", async () => {
    const interactiveWaits: number[] = [];
    vi.useFakeTimers();
    try {
      let previous = Date.now();
      const pending = replaceStagedFileAsync("stage", "destination", {
        platform: "win32",
        rename: () => {
          const now = Date.now();
          if (now !== previous) interactiveWaits.push(now - previous);
          previous = now;
          throw Object.assign(new Error("locked"), { code: "EBUSY" });
        },
      });
      const failed = expect(pending).rejects.toThrow("locked");
      await vi.runAllTimersAsync();
      await failed;
    } finally {
      vi.useRealTimers();
    }
    const asyncWaits: number[] = [];
    await expect(
      retryOnTransientFsLock(
        async () => {
          throw Object.assign(new Error("locked"), { code: "EBUSY" });
        },
        { sleep: async (ms) => { asyncWaits.push(ms); } },
      ),
    ).rejects.toThrow("locked");

    const curveOver = (attempts: number) =>
      Array.from({ length: attempts - 1 }, (_, i) => transientFsLockDelayMs(i + 1));

    expect(interactiveWaits).toEqual(curveOver(SYNC_UI_BLOCKING_ATTEMPTS));
    expect(asyncWaits).toEqual(curveOver(BACKGROUND_ATTEMPTS));

    const syncTotal = interactiveWaits.reduce((sum, ms) => sum + ms, 0);
    const asyncTotal = asyncWaits.reduce((sum, ms) => sum + ms, 0);
    expect(syncTotal).toBe(SYNC_UI_BLOCKING_BUDGET_MS);
    expect(asyncTotal).toBe(BACKGROUND_BUDGET_MS);

    // Settings lock contention can outlive lock release; a failed replacement must not silently discard granted permissions.
    expect(syncTotal).toBeGreaterThanOrEqual(1000);
    // Preserve the bounded time users already wait for a locked file.
    expect(syncTotal).toBeLessThanOrEqual(1200);
    expect(syncTotal).toBeLessThan(asyncTotal);
  });
});

describe("isMissingPathError", () => {
  it("treats ENOENT and ENOTDIR as the same absence", () => {
    expect(isMissingPathError(Object.assign(new Error("gone"), { code: "ENOENT" }))).toBe(true);
    expect(isMissingPathError(Object.assign(new Error("parent is a file"), { code: "ENOTDIR" }))).toBe(true);
  });

  it("rejects every other error, including ones without a code", () => {
    expect(isMissingPathError(Object.assign(new Error("denied"), { code: "EACCES" }))).toBe(false);
    expect(isMissingPathError(Object.assign(new Error("exists"), { code: "EEXIST" }))).toBe(false);
    expect(isMissingPathError(new Error("plain"))).toBe(false);
    expect(isMissingPathError(undefined)).toBe(false);
  });
});

describe("private storage modes", () => {
  it("are the storage-namespace rule: 0o700 directories, 0o600 files", () => {
    expect(PRIVATE_DIR_MODE).toBe(0o700);
    expect(PRIVATE_FILE_MODE).toBe(0o600);
  });
});
