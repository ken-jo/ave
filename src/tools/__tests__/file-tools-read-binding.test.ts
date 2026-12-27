// read_file text must come from the file its judged path names. These tests change the filesystem around the open that
// reads the text, so they hook both ways a file is opened for reading and keep the hooks out of the real-filesystem suite.
import {
  constants, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
  type ReadStream,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** `swap` runs just before the open that reads the text and `restore` once that open is done; `keep` leaves the swap in
 * place until the test ends. The open never gets the flag that refuses a link in the last name, as on Windows. */
const hook = vi.hoisted(() => ({
  target: "",
  alternate: undefined as undefined | string,
  receiptAlternate: undefined as undefined | string,
  around: undefined as { swap: () => void; restore: () => void; keep: boolean } | undefined,
}));

function takeHook(): { swap: () => void; restore: () => void; keep: boolean } | undefined {
  const around = hook.around;
  hook.around = undefined;
  return around;
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  // A text stream opened by name (an encoding and no handle) reads the text.
  const createReadStream = ((path: string, options?: { encoding?: string; fd?: unknown }) => {
    const around = typeof path === "string" && path === hook.target && options?.encoding === "utf8" && options.fd === undefined
      ? takeHook() : undefined;
    around?.swap();
    const stream = actual.createReadStream(path, options as never) as ReadStream;
    if (around && !around.keep) {
      stream.once("open", around.restore);
      stream.once("error", around.restore);
    }
    return stream;
  }) as typeof actual.createReadStream;
  return { ...actual, default: { ...actual, createReadStream }, createReadStream };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  // A handle opened on the file reads the text through it.
  const open = (async (path: string, flags?: unknown, ...rest: unknown[]) => {
    const around = path === hook.target ? takeHook() : undefined;
    around?.swap();
    try {
      const opening = typeof flags === "number" ? flags & ~(constants.O_NOFOLLOW ?? 0) : flags;
      return await (actual.open as (path: string, ...rest: unknown[]) => Promise<FileHandle>)(path, opening, ...rest);
    } finally {
      if (around && !around.keep) around.restore();
    }
  }) as typeof actual.open;
  const realpath = (async (...args: Parameters<typeof actual.realpath>) => {
    if (args[0] === hook.target && hook.receiptAlternate !== undefined) return hook.receiptAlternate;
    return actual.realpath(...args);
  }) as typeof actual.realpath;
  return { ...actual, default: { ...actual, open, realpath }, open, realpath };
});

vi.mock("../../shared/shell-filesystem-path.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/shell-filesystem-path.js")>();
  return {
    ...actual,
    resolvePhysicalFilesystemPath: (...args: Parameters<typeof actual.resolvePhysicalFilesystemPath>) =>
      args[0] === hook.target && hook.alternate !== undefined ? hook.alternate : actual.resolvePhysicalFilesystemPath(...args),
  };
});

const { ReadFileTool } = await import("../file-tools.js");
const { disposeSessionFileReads, lookupFileRead } = await import("../file-read-state.js");

let base: string;
let folder: string;
let elsewhere: string;
let file: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ave-read-binding-")));
  folder = join(base, "project", "notes");
  elsewhere = join(base, "elsewhere", "secrets");
  file = join(folder, "todo.txt");
  mkdirSync(folder, { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(file, "buy milk\n");
  writeFileSync(join(elsewhere, "todo.txt"), "API_TOKEN=PROTECTED\n");
  hook.target = file;
  hook.around = undefined;
});

afterEach(() => {
  hook.around = undefined;
  hook.alternate = undefined;
  hook.receiptAlternate = undefined;
  disposeSessionFileReads("read-binding");
  rmSync(base, { recursive: true, force: true });
});

const linkFolder = (): void => {
  renameSync(folder, `${folder}.orig`);
  symlinkSync(elsewhere, folder, "junction");
};
const restoreFolder = (): void => {
  unlinkSync(folder);
  renameSync(`${folder}.orig`, folder);
};
// A second name for the protected file stands in for a link the open follows.
const linkLastName = (): void => {
  renameSync(file, `${file}.orig`);
  linkSync(join(elsewhere, "todo.txt"), file);
};
const restoreLastName = (): void => {
  unlinkSync(file);
  renameSync(`${file}.orig`, file);
};

async function readTodo() {
  return new ReadFileTool().execute({ path: "notes/todo.txt" },
    { cwd: join(base, "project"), extraAllowedDirectories: [], metadata: {} });
}

describe("read_file binds its text to the judged path", () => {
  it("refuses a changed file even when its name and identity still match", async () => {
    const state = await import("../file-read-state.js");
    const original = state.readAndHashFileWindow;
    const read = vi.spyOn(state, "readAndHashFileWindow").mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      writeFileSync(file, "a different task\n");
      return result;
    });
    try {
      const result = await readTodo();
      expect(result.isError).toBe(true);
      expect(result.output).toContain("changed while it was read");
      expect(result.output).not.toContain("buy milk");
    } finally {
      read.mockRestore();
    }
  });

  it.each([
    ["a folder", linkFolder, restoreFolder],
    ["the last name", linkLastName, restoreLastName],
  ])("refuses text read through %s that led elsewhere only while the file was opened", async (_label, swap, restore) => {
    hook.around = { swap, restore, keep: false };
    const result = await readTodo();
    expect(hook.around).toBeUndefined();
    expect(result.isError).toBe(true);
    expect(result.output).toContain("changed while it was read");
    expect(result.output).not.toContain("PROTECTED");
  });

  it("refuses text read through a folder that still leads elsewhere after the read", async () => {
    hook.around = { swap: linkFolder, restore: () => {}, keep: true };
    try {
      const result = await readTodo();
      expect(hook.around).toBeUndefined();
      expect(result.isError).toBe(true);
      expect(result.output).not.toContain("PROTECTED");
    } finally {
      restoreFolder();
    }
  });

  it.runIf(process.platform === "win32")("opens the path from the invocation seal without adopting a later lookup", async () => {
    hook.alternate = join(folder, "other.txt");
    writeFileSync(hook.alternate, "other text\n");
    const fileTargetSeal = { verify: vi.fn(), pathFor: (path: string) => path === file ? file : undefined };
    const result = await new ReadFileTool().execute({ path: file },
      { cwd: join(base, "project"), extraAllowedDirectories: [], metadata: {}, fileTargetSeal });
    expect(result.isError, result.output).toBe(false);
    expect(result.output).toContain("buy milk");
    expect(result.output).not.toContain("other text");
  });

  it.runIf(process.platform === "win32")("publishes the read receipt for the sealed path", async () => {
    hook.receiptAlternate = join(folder, "other.txt");
    const fileTargetSeal = { verify: vi.fn(), pathFor: (path: string) => path === file ? file : undefined };
    const result = await new ReadFileTool().execute({ path: file },
      { cwd: join(base, "project"), extraAllowedDirectories: [], metadata: { sessionId: "read-binding" }, fileTargetSeal });
    expect(result.isError, result.output).toBe(false);
    expect(lookupFileRead("read-binding", file)).toBeDefined();
    expect(lookupFileRead("read-binding", hook.receiptAlternate)).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("checks the seal after each wait of a sealed read and not again before its receipt", async () => {
    const fileTargetSeal = { verify: vi.fn(), pathFor: (path: string) => path === file ? file : undefined };
    const context = { cwd: join(base, "project"), extraAllowedDirectories: [], metadata: { sessionId: "read-binding-checks" }, fileTargetSeal };
    const result = await new ReadFileTool().execute({ path: file }, context);
    expect(result.isError, result.output).toBe(false);
    // Path resolution, then after the stat lookup, in the judged decision, and after the open, stat, binary probe, window, hash and close.
    expect(fileTargetSeal.verify).toHaveBeenCalledTimes(9);
    expect(lookupFileRead("read-binding-checks", file)).toBeDefined();

    // The check after the close is the last one, and it still guards the receipt.
    let checks = 0;
    const changed = { ...fileTargetSeal, verify: vi.fn(() => { if (++checks === 9) throw new Error("Target identity changed"); }) };
    await expect(new ReadFileTool().execute({ path: file },
      { ...context, metadata: { sessionId: "read-binding-changed" }, fileTargetSeal: changed })).rejects.toThrow("Target identity changed");
    expect(lookupFileRead("read-binding-changed", file)).toBeUndefined();
  });

  it("reads the file when nothing changes, through a linked folder too", async () => {
    symlinkSync(folder, join(base, "project", "alias"), "junction");
    const direct = await readTodo();
    expect(direct.isError, direct.output).toBe(false);
    expect(direct.output).toContain("buy milk");
    const linked = await new ReadFileTool().execute({ path: "alias/todo.txt" },
      { cwd: join(base, "project"), extraAllowedDirectories: [], metadata: {} });
    expect(linked.isError, linked.output).toBe(false);
    expect(linked.output).toContain("buy milk");
  });
});
