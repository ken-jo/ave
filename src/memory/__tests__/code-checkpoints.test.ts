import { writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import * as heldFiles from "../../main/browser/browser-download-files.js";
import fsPromises, { type FileHandle, mkdtemp, open, readFile, writeFile, rm, symlink, link, stat, mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { checkpointFileMutation, getTurnChangeReview, isCodeCheckpointAvailable, markCodeCheckpointUnavailable, restoreCodeCheckpoint as restoreWithPolicy, saveFinishedCheckpointSteps, saveUserFileEdit, withCodeCheckpoint, withRequiredCodeCheckpoint } from "../code-checkpoints.js";
import { CODE_CHECKPOINT_POLICY } from "../../shared/code-rewind.js";
import { ApplyPatchTool, DeleteFileTool, EditFileTool, MoveFileTool, MultiEditTool, ReadFileTool, WriteFileTool } from "../../tools/file-tools.js";
import type { ToolExecutionContext } from "../../tools/types.js";
import { createCodeCheckpointTurn } from "../../__tests__/support/code-checkpoint-turn.js";

let root: string;
let file: string;
let sessionId: string;
let ctx: ToolExecutionContext;
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ave-code-rewind-")));
  file = join(root, "source.txt");
  sessionId = randomUUID();
  ctx = { cwd: root, extraAllowedDirectories: [], metadata: { sessionId } };
  vi.stubEnv("AVE_HOME", join(root, "state"));
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
const turn = createCodeCheckpointTurn(() => sessionId);
const restoreCodeCheckpoint = (session: string, message: string) => restoreWithPolicy(session, message, ctx);
async function read(path = file) { expect((await new ReadFileTool().execute({ path }, ctx)).isError).toBe(false); }
async function write(content: string, path = file) {
  expect((await new WriteFileTool().execute({ path, content }, ctx)).isError).toBe(false);
}

describe("native file-tool code checkpoints", () => {
  it.skipIf(process.platform === "win32")("checks every prepared POSIX move target after a failed mutation", async () => {
    const destination = join(root, "destination.txt");
    await writeFile(file, "before");
    const previous = join(root, "previous.txt");
    const files = heldFiles.heldFileOperations(resolve("resources"));
    const held = vi.spyOn(heldFiles, "heldFileOperations").mockReturnValueOnce({
      ...files,
      move: async (...args) => {
        await fsPromises.rename(file, previous);
        await writeFile(file, "changed by another writer");
        return files.move(...args);
      },
    });
    try {
      await turn("failed-posix-move", async () => {
        const result = await new MoveFileTool().execute({ sourcePath: file, destinationPath: destination }, ctx);
        expect(result.isError).toBe(true);
      });
      expect(await readFile(previous, "utf8")).toBe("before");
      expect(await readFile(file, "utf8")).toBe("changed by another writer");
      await expect(stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await restoreCodeCheckpoint(sessionId, "failed-posix-move")).toMatchObject({ ok: false, conflictingFiles: [file] });
    } finally {
      held.mockRestore();
    }
  });

  it("admits automatic writes only in an active healthy checkpoint turn", async () => {
    expect(await isCodeCheckpointAvailable([file])).toBe(false);
    await writeFile(file, "before");
    await turn("automatic", async () => {
      expect(await isCodeCheckpointAvailable([file, join(root, "new.txt")])).toBe(true);
      expect(await isCodeCheckpointAvailable([])).toBe(false);
      await withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "after" }], () => writeFile(file, "after")));
      await markCodeCheckpointUnavailable();
      expect(await isCodeCheckpointAvailable([file])).toBe(false);
    });
    expect(await isCodeCheckpointAvailable([file])).toBe(false);
  });

  it("estimates admission without opening targets or hydrating existing images", async () => {
    await writeFile(file, "before");
    await turn("cheap-admission", async () => {
      await checkpointFileMutation([{ path: file, content: "after" }], () => writeFile(file, "after"));
      const openSpy = vi.spyOn(fsPromises, "open");
      syncBuiltinESMExports();
      try {
        expect(await isCodeCheckpointAvailable([file, join(root, "new.txt")])).toBe(true);
        expect(await isCodeCheckpointAvailable([file])).toBe(true);
        expect(openSpy.mock.calls.map(([path]) => path)).toEqual([
          join(root, "state/code-checkpoints/turns.json"),
          join(root, "state/code-checkpoints/turns.json"),
        ]);
      } finally { openSpy.mockRestore(); syncBuiltinESMExports(); }
    });
    expect(await restoreCodeCheckpoint(sessionId, "cheap-admission")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("before");
  });

  it.each(["corrupt", "delete"] as const)("refuses a later automatic mutation when an earlier image is %s", async (damage) => {
    const other = join(root, "other.txt");
    await writeFile(file, "first original");
    await writeFile(other, "second original");
    await turn("damaged-image", async () => {
      await withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "first edit" }], () => writeFile(file, "first edit")));
      const ledgerPath = join(root, "state/code-checkpoints/turns.json");
      const ledger = await readFile(ledgerPath, "utf8");
      const imageName = JSON.parse(ledger).turns[0].changes[0].before as string;
      const imagePath = join(root, "state/code-checkpoints", imageName);
      if (damage === "corrupt") await writeFile(imagePath, JSON.stringify(Buffer.from("wrong original").toString("base64")));
      else await rm(imagePath);
      expect(await isCodeCheckpointAvailable([other])).toBe(true);
      const mutate = vi.fn(() => writeFile(other, "second edit"));
      await expect(withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: other, content: "second edit" }], mutate)))
        .rejects.toThrow("retry with explicit approval");
      expect(mutate).not.toHaveBeenCalled();
      expect(await readFile(other, "utf8")).toBe("second original");
      expect(await readFile(file, "utf8")).toBe("first edit");
      expect(await readFile(ledgerPath, "utf8")).toBe(ledger);
      expect(await isCodeCheckpointAvailable([other])).toBe(false);
    });
  });

  it("refuses automatic mutations when the turn loses checkpoint authority", async () => {
    const mutate = vi.fn(async () => {});
    await expect(withRequiredCodeCheckpoint(mutate)).rejects.toThrow("retry with explicit approval");
    await turn("revoked", async () => {
      expect(await isCodeCheckpointAvailable([file])).toBe(true);
      await withRequiredCodeCheckpoint(async () => {
        await expect(markCodeCheckpointUnavailable()).rejects.toThrow("retry with explicit approval");
        await expect(checkpointFileMutation([{ path: file, content: "after" }], mutate)).rejects.toThrow("retry with explicit approval");
      });
      expect(await isCodeCheckpointAvailable([file])).toBe(false);
    });
    expect(mutate).not.toHaveBeenCalled();
  });

  it("refuses automatic writes with uncapturable originals", async () => {
    await writeFile(file, "before");
    const alias = join(root, "hard-link.txt");
    await link(file, alias);
    await turn("linked-original", async () => {
      expect(await isCodeCheckpointAvailable([file])).toBe(false);
      const mutate = vi.fn(() => writeFile(file, "after"));
      await expect(withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "after" }], mutate))).rejects.toThrow("retry with explicit approval");
      expect(mutate).not.toHaveBeenCalled();
    });
    expect(await readFile(file, "utf8")).toBe("before");
  });

  it("does not allow a capture failure after automatic admission to mutate", async () => {
    await writeFile(file, "before");
    const mutate = vi.fn(() => writeFile(file, "after"));
    await turn("oversized-result", async () => {
      expect(await isCodeCheckpointAvailable([file])).toBe(true);
      await expect(withRequiredCodeCheckpoint(() => checkpointFileMutation([
        { path: file, content: Buffer.alloc(CODE_CHECKPOINT_POLICY.maxFileBytes + 1) },
      ], mutate))).rejects.toThrow("retry with explicit approval");
    });
    expect(mutate).not.toHaveBeenCalled();
    expect(await readFile(file, "utf8")).toBe("before");
  });

  it.each([false, true])("preserves earlier automatic edits when capture fails with preceding effect %s", async (precedingEffect) => {
    await writeFile(file, "original");
    const other = join(root, "other.txt");
    await writeFile(other, "other original");
    const mutate = vi.fn(async () => {});
    await turn("failed-followup", async () => {
      await withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "first" }], () => writeFile(file, "first")));
      const ledger = join(root, "state/code-checkpoints/turns.json");
      const originalLedger = await readFile(ledger, "utf8");
      expect(await isCodeCheckpointAvailable([file, other])).toBe(true);
      await expect(withRequiredCodeCheckpoint(() => checkpointFileMutation([
        ...(precedingEffect ? [{ path: other, content: "second" }] : []),
        { path: file, content: Buffer.alloc(CODE_CHECKPOINT_POLICY.maxFileBytes + 1) },
      ], mutate))).rejects.toThrow("retry with explicit approval");
      expect(mutate).not.toHaveBeenCalled();
      expect(await readFile(ledger, "utf8")).toBe(originalLedger);
      expect(await isCodeCheckpointAvailable([file])).toBe(false);
      await expect(withRequiredCodeCheckpoint(mutate)).rejects.toThrow("retry with explicit approval");
      // Explicitly approved supported edits still retain their before-images.
      await checkpointFileMutation([{ path: file, content: "approved" }], () => writeFile(file, "approved"));
      expect(await isCodeCheckpointAvailable([file])).toBe(false);
    });
    expect(await restoreCodeCheckpoint(sessionId, "failed-followup")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("original");
    expect(await readFile(other, "utf8")).toBe("other original");
  });

  it("rechecks queued automatic admission before recording any new capture", async () => {
    await writeFile(file, "original");
    const mutate = vi.fn(async () => {});
    await turn("queued-refusal", async () => {
      await withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "first" }], () => writeFile(file, "first")));
      const ledger = join(root, "state/code-checkpoints/turns.json");
      const originalLedger = await readFile(ledger, "utf8");
      let entered!: () => void;
      const firstCheckpointEntered = new Promise<void>(resolve => { entered = resolve; });
      let release!: () => void;
      const firstCheckpointReleased = new Promise<void>(resolve => { release = resolve; });
      const open = fsPromises.open;
      let held = false;
      const openSpy = vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[0] === ledger && !held) {
          held = true;
          entered();
          await firstCheckpointReleased;
        }
        return handle;
      });
      syncBuiltinESMExports();
      try {
        const first = withRequiredCodeCheckpoint(() => checkpointFileMutation([
          { path: file, content: Buffer.alloc(CODE_CHECKPOINT_POLICY.maxFileBytes + 1) },
        ], mutate));
        await firstCheckpointEntered;
        const queued = withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "queued" }], mutate));
        release();
        const results = await Promise.allSettled([first, queued]);
        for (const result of results) {
          expect(result.status).toBe("rejected");
          if (result.status === "rejected") expect(result.reason.message).toContain("retry with explicit approval");
        }
        expect(await readFile(ledger, "utf8")).toBe(originalLedger);
      } finally {
        release();
        openSpy.mockRestore();
        syncBuiltinESMExports();
      }
    });
    expect(mutate).not.toHaveBeenCalled();
    expect(await restoreCodeCheckpoint(sessionId, "queued-refusal")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("original");
  });

  it("preserves earlier automatic edits when a new capture exceeds the ledger cap", async () => {
    const original = Buffer.alloc(CODE_CHECKPOINT_POLICY.maxFileBytes, 65);
    await writeFile(file, original);
    const mutate = vi.fn(async () => {});
    await turn("automatic-cap", async () => {
      for (let index = 0; index < 5; index++) {
        const next = Buffer.from(original); next[0] = index;
        await withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: next }], () => writeFile(file, next)));
      }
      const ledger = join(root, "state/code-checkpoints/turns.json");
      const originalLedger = await readFile(ledger, "utf8");
      await expect(withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "overflow" }], mutate))).rejects.toThrow("retry with explicit approval");
      expect(await readFile(ledger, "utf8")).toBe(originalLedger);
      expect(await isCodeCheckpointAvailable([file])).toBe(false);
    });
    expect(mutate).not.toHaveBeenCalled();
    expect(await restoreCodeCheckpoint(sessionId, "automatic-cap")).toEqual({ ok: true });
    expect(await readFile(file)).toEqual(original);
  });

  it("blocks further automatic writes after a ledger storage failure without hiding the error", async () => {
    await writeFile(file, "original");
    const mutate = vi.fn(async () => {});
    await turn("storage-refusal", async () => {
      await withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "first" }], () => writeFile(file, "first")));
      const ledger = join(root, "state/code-checkpoints/turns.json");
      const originalLedger = JSON.parse(await readFile(ledger, "utf8"));
      // That the first edit is finished, and its line counts, wait for the next ledger write, which here is the rollback.
      Object.assign(originalLedger.turns[0].changes[0], { addedLines: 1, removedLines: 1 });
      delete originalLedger.turns[0].changes[0].from;
      const rename = fsPromises.rename;
      const failure = new Error("ledger write failed");
      let failed = false;
      const renameSpy = vi.spyOn(fsPromises, "rename").mockImplementation(async (source, destination) => {
        if (destination === ledger && !failed) { failed = true; throw failure; }
        return rename(source, destination);
      });
      try {
        await expect(withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "second" }], mutate))).rejects.toBe(failure);
      } finally { renameSpy.mockRestore(); }
      expect(await isCodeCheckpointAvailable([file])).toBe(false);
      expect(JSON.parse(await readFile(ledger, "utf8"))).toEqual(originalLedger);
    });
    expect(mutate).not.toHaveBeenCalled();
    expect(await restoreCodeCheckpoint(sessionId, "storage-refusal")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("original");
  });

  it("reconciles an unexecuted capture after a post-rename ledger durability error", async () => {
    await writeFile(file, "original");
    const mutate = vi.fn(async () => {});
    await turn("durability-refusal", async () => {
      await withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "first" }], () => writeFile(file, "first")));
      const ledger = join(root, "state/code-checkpoints/turns.json");
      const originalLedger = JSON.parse(await readFile(ledger, "utf8"));
      // That the first edit is finished, and its line counts, wait for the next ledger write, which here is the rollback.
      Object.assign(originalLedger.turns[0].changes[0], { addedLines: 1, removedLines: 1 });
      delete originalLedger.turns[0].changes[0].from;
      const rename = fsPromises.rename;
      const failure = new Error("ledger directory sync failed");
      let failed = false;
      const renameSpy = vi.spyOn(fsPromises, "rename").mockImplementation(async (source, destination) => {
        await rename(source, destination);
        // Inject the durability error after the ledger replacement has actually landed.
        if (destination === ledger && !failed) { failed = true; throw failure; }
      });
      try {
        await expect(withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "second" }], mutate))).rejects.toBe(failure);
      } finally { renameSpy.mockRestore(); }
      expect(failed).toBe(true);
      expect(await isCodeCheckpointAvailable([file])).toBe(false);
      expect(JSON.parse(await readFile(ledger, "utf8"))).toEqual(originalLedger);
    });
    expect(mutate).not.toHaveBeenCalled();
    expect(await restoreCodeCheckpoint(sessionId, "durability-refusal")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("original");
  });

  it("reports both the required admission and rollback storage errors", async () => {
    await writeFile(file, "original");
    const mutate = vi.fn(async () => {});
    await turn("rollback-refusal", async () => {
      const ledger = join(root, "state/code-checkpoints/turns.json");
      const rename = fsPromises.rename;
      const originalError = new Error("ledger admission failed");
      const rollbackError = new Error("ledger rollback failed");
      let attempts = 0;
      const renameSpy = vi.spyOn(fsPromises, "rename").mockImplementation(async (source, destination) => {
        if (destination === ledger) throw ++attempts === 1 ? originalError : rollbackError;
        return rename(source, destination);
      });
      try {
        const failure = await withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "second" }], mutate))
          .then(() => undefined, (error: unknown) => error);
        expect(failure).toBeInstanceOf(AggregateError);
        expect((failure as AggregateError).errors).toEqual([originalError, rollbackError]);
        expect((failure as AggregateError).cause).toBe(originalError);
      } finally { renameSpy.mockRestore(); }
      expect(await isCodeCheckpointAvailable([file])).toBe(false);
    });
    expect(mutate).not.toHaveBeenCalled();
    expect(await readFile(file, "utf8")).toBe("original");
  });

  it("does not admit oversized originals or directories for automatic writes", async () => {
    await writeFile(file, Buffer.alloc(CODE_CHECKPOINT_POLICY.maxFileBytes + 1));
    await turn("unsupported-original", async () => {
      expect(await isCodeCheckpointAvailable([file])).toBe(false);
      expect(await isCodeCheckpointAvailable([root])).toBe(false);
    });
  });

  it("requires fresh authority after checkpoint ledger corruption", async () => {
    const mutate = vi.fn(async () => {});
    await turn("corrupt-admission", async () => {
      expect(await isCodeCheckpointAvailable([file])).toBe(true);
      await writeFile(join(root, "state/code-checkpoints/turns.json"), "invalid JSON");
      expect(await isCodeCheckpointAvailable([file])).toBe(false);
      await expect(withRequiredCodeCheckpoint(() => checkpointFileMutation([{ path: file, content: "after" }], mutate))).rejects.toThrow("retry with explicit approval");
    });
    expect(mutate).not.toHaveBeenCalled();
  });

  it("preserves the before-image hash race gate for automatic writes", async () => {
    await writeFile(file, "before");
    const mutate = vi.fn(() => writeFile(file, "agent"));
    await expect(turn("automatic-race", () => withRequiredCodeCheckpoint(() => checkpointFileMutation([{
      path: file,
      get content() { writeFileSync(file, "external"); return "agent"; },
    }], mutate)))).rejects.toThrow("File changed before checkpointed mutation");
    expect(mutate).not.toHaveBeenCalled();
    expect(await readFile(file, "utf8")).toBe("external");
  });

  it("restores exact original bytes after edits across turns and reload", async () => {
    const original = Buffer.from("before\r\n한글\r\n");
    await writeFile(file, original);
    await turn("first", async () => {
      await read();
      expect((await new EditFileTool().execute({ path: file, oldText: "before", newText: "after" }, ctx)).isError).toBe(false);
    });
    await turn("second", async () => { await read(); await write("latest\n"); });
    expect(await restoreCodeCheckpoint(sessionId, "first")).toEqual({ ok: true });
    expect((await readFile(file)).equals(original)).toBe(true);
    expect(await restoreCodeCheckpoint(sessionId, "first")).toEqual({ ok: true });
  });

  const at = (name: string) => join(root, name);

  it.runIf(process.platform !== "win32")("forces the original, the ledger and then their folder once before a change, and nothing after it", async () => {
    await writeFile(at("a"), "old\n");
    const probe = await open(at("a"));
    const handles = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const forced: string[] = [];
    let folder = await stat(root);
    const sync = handles.sync;
    const spy = vi.spyOn(handles, "sync").mockImplementation(async function (this: FileHandle) {
      const info = await this.stat();
      forced.push(!info.isDirectory() ? "file" : info.ino === folder.ino ? "their folder" : "another folder");
      return sync.call(this);
    });
    try {
      await turn("first", async () => {
        await read(at("a"));
        folder = await stat(join(root, "state/code-checkpoints"));
        forced.length = 0;
        await checkpointFileMutation([{ path: at("a"), content: "new\n" }], async () => {
          expect(forced).toEqual(["file", "file", "their folder"]);
          await writeFile(at("a"), "new\n");
        });
        expect(forced).toHaveLength(3);
      });
    } finally {
      spy.mockRestore();
    }
    expect(await restoreCodeCheckpoint(sessionId, "first")).toEqual({ ok: true });
    expect(await readFile(at("a"), "utf8")).toBe("old\n");
  });

  describe("after the app was killed during a change", () => {
    type Move = readonly [from: string, to: string];
    type KillPoint = "original saved" | "ledger written" | "file moved";
    const contents = () => Promise.all(["a", "b", "c", "y", "z"].map(async (name) => [name, await readFile(at(name), "utf8").catch(() => null)]))
      .then((entries) => Object.fromEntries(entries.filter(([, content]) => content !== null)) as Record<string, string>);

    /** Runs the script in a process of its own, which must call `end(point)` and so kill itself there. */
    function killedAt(point: string, script: string) {
      const checkpoints = new URL("../code-checkpoints.ts", import.meta.url).href;
      const resources = new URL("../../main/host-resources.ts", import.meta.url).href;
      const child = spawnSync(process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import fsPromises from "node:fs/promises";
        import { readFileSync, renameSync, writeSync } from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        const { checkpointFileMutation, decideTurnChange, restoreCodeCheckpoint, saveUserFileEdit, withCodeCheckpoint } = await import(${JSON.stringify(checkpoints)});
        const { configureHostResources } = await import(${JSON.stringify(resources)});
        configureHostResources({ resourcePath: ${JSON.stringify(resolve("resources"))}, isPackaged: false });
        const end = (point) => {
          if (point !== ${JSON.stringify(point)}) return;
          writeSync(1, point);
          process.kill(process.pid, "SIGKILL");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        };
        ${script}
      `], { cwd: resolve("."), env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8", timeout: 30_000 });
      expect(child.stdout, child.stderr).toBe(point);
      expect(child.status).not.toBe(0);
    }

    /** The moves of one message; the process ends within the last one. */
    function killedWithin(messageId: string, moves: readonly Move[], point: KillPoint) {
      killedAt(point, `
        const moves = ${JSON.stringify(moves.map(([from, to]) => [at(from), at(to)]))};
        await withCodeCheckpoint(${JSON.stringify({ sessionId, messageId })}, async () => {
          for (const [index, [from, to]] of moves.entries()) {
            const last = index === moves.length - 1;
            // The original of the first path is stored before the content of the second one is asked for.
            const target = { path: to, get content() { if (last) end("original saved"); return readFileSync(from, "utf8"); } };
            await checkpointFileMutation([{ path: from, content: null }, target], async () => {
              if (last) end("ledger written");
              renameSync(from, to);
              if (last) end("file moved");
            });
          }
        });
      `);
    }

    /** A message that wrote `a` twice and moved `z` to `y`; its undo ends after `a` and `z` are back and before `y` is removed. */
    async function killedWithinUndo(messageId: string) {
      await turn(messageId, async () => {
        await read(at("a")); await write("A2", at("a")); await write("A3", at("a"));
        await checkpointFileMutation([{ path: at("z"), content: null }, { path: at("y"), copyFrom: at("z") }], () => fsPromises.rename(at("z"), at("y")));
      });
      killedAt("between two files", `
        const unlink = fsPromises.unlink;
        fsPromises.unlink = async (path) => { if (path === ${JSON.stringify(at("y"))}) end("between two files"); return unlink(path); };
        syncBuiltinESMExports();
        console.error(await restoreCodeCheckpoint(${JSON.stringify(sessionId)}, ${JSON.stringify(messageId)}, ${JSON.stringify(ctx)}));
      `);
      expect(await contents()).toEqual({ a: "A", y: "Z", z: "Z" });
    }

    /** The next use of the ledger, by any conversation. */
    const nextUse = () => withCodeCheckpoint({ sessionId: randomUUID(), messageId: "other" }, async () => {});
    const staged = async () => (await fsPromises.readdir(root)).filter((name) => name.startsWith(".ave-restore-"));
    const endBeforeReplacing = (name: string) => `
      const rename = fsPromises.rename;
      fsPromises.rename = async (from, to) => { if (to === ${JSON.stringify(at(name))}) end("before replacing"); return rename(from, to); };
      syncBuiltinESMExports();
    `;

    beforeEach(async () => { await writeFile(at("a"), "A"); await writeFile(at("z"), "Z"); });

    it.each<KillPoint>(["original saved", "ledger written", "file moved"])("undoes every move of the message: %s", async (point) => {
      killedWithin("cut", [["z", "y"], ["a", "b"]], point);
      expect(await contents()).toEqual(point === "file moved" ? { b: "A", y: "Z" } : { a: "A", y: "Z" });
      expect(await restoreCodeCheckpoint(sessionId, "cut")).toEqual({ ok: true });
      expect(await contents()).toEqual({ a: "A", z: "Z" });
      expect(await restoreCodeCheckpoint(sessionId, "cut")).toEqual({ ok: true });
    });

    it("changed nothing and forgets the original when killed before the ledger names it", async () => {
      const images = async () => (await fsPromises.readdir(join(root, "state/code-checkpoints"))).filter((name) => name.startsWith("image-"));
      killedWithin("cut", [["a", "b"]], "original saved");
      expect(await contents()).toEqual({ a: "A", z: "Z" });
      expect(await images()).toHaveLength(1);
      expect(JSON.parse(await readFile(join(root, "state/code-checkpoints/turns.json"), "utf8")).turns).toMatchObject([{ messageId: "cut", changes: [] }]);
      await turn("next", async () => { await read(at("a")); await write("A2", at("a")); });
      expect(await images()).toHaveLength(1);
      expect(await restoreCodeCheckpoint(sessionId, "cut")).toEqual({ ok: true });
      expect(await contents()).toEqual({ a: "A", z: "Z" });
    });

    it("undoes a file that had already moved once in the message", async () => {
      killedWithin("cut", [["a", "b"], ["b", "c"]], "ledger written");
      expect(await contents()).toEqual({ b: "A", z: "Z" });
      expect(await restoreCodeCheckpoint(sessionId, "cut")).toEqual({ ok: true });
      expect(await contents()).toEqual({ a: "A", z: "Z" });
    });

    it("undoes an earlier message, also when the move was tried again", async () => {
      await turn("earlier", async () => { await read(at("a")); await write("A2", at("a")); });
      killedWithin("cut", [["a", "b"]], "ledger written");
      await turn("again", () => checkpointFileMutation([{ path: at("a"), content: null }, { path: at("c"), copyFrom: at("a") }],
        () => fsPromises.rename(at("a"), at("c"))));
      expect(await contents()).toEqual({ c: "A2", z: "Z" });
      expect(await restoreCodeCheckpoint(sessionId, "earlier")).toEqual({ ok: true });
      expect(await contents()).toEqual({ a: "A", z: "Z" });
    });

    it.each(["a", "b", "y"])("still refuses, and changes nothing, when someone wrote %s since", async (name) => {
      killedWithin("cut", [["z", "y"], ["a", "b"]], "ledger written");
      await writeFile(at(name), "someone else's");
      const before = await contents();
      expect(await restoreCodeCheckpoint(sessionId, "cut")).toEqual({ ok: false, error: "code-restore-conflict", conflictingFiles: [at(name)] });
      expect(await contents()).toEqual(before);
    });

    it("finishes an undo that was cut off between two files", async () => {
      await killedWithinUndo("message");
      expect(await restoreCodeCheckpoint(sessionId, "message")).toEqual({ ok: true });
      expect(await contents()).toEqual({ a: "A", z: "Z" });
    });

    it.each(["a", "y"])("does not finish it when someone wrote %s in between", async (name) => {
      await killedWithinUndo("message");
      await writeFile(at(name), "someone else's");
      const before = await contents();
      expect(await restoreCodeCheckpoint(sessionId, "message")).toEqual({ ok: false, error: "code-restore-conflict", conflictingFiles: [at(name)] });
      expect(await contents()).toEqual(before);
    });

    it("removes what a cut-off undo had staged, and nothing else, and then finishes the undo", async () => {
      await turn("message", async () => { await read(at("a")); await write("A2", at("a")); await read(at("z")); await write("Z2", at("z")); });
      killedAt("before replacing", `${endBeforeReplacing("a")}
        console.error(await restoreCodeCheckpoint(${JSON.stringify(sessionId)}, "message", ${JSON.stringify(ctx)}));
      `);
      expect(await staged()).toHaveLength(2);
      const unlisted = `.ave-restore-${randomUUID()}`;
      await writeFile(at(unlisted), "not listed");
      await nextUse();
      expect(await staged()).toEqual([unlisted]);
      expect(await contents()).toEqual({ a: "A2", z: "Z2" });
      expect(await restoreCodeCheckpoint(sessionId, "message")).toEqual({ ok: true });
      expect(await contents()).toEqual({ a: "A", z: "Z" });
      expect(await staged()).toEqual([unlisted]);
    });

    it("undoes an earlier message after a cut-off undo and a new message", async () => {
      await killedWithinUndo("message");
      await turn("next", async () => { await read(at("a")); await write("A4", at("a")); });
      expect(await restoreCodeCheckpoint(sessionId, "message")).toEqual({ ok: true });
      expect(await contents()).toEqual({ a: "A", z: "Z" });
    });

    it.each([
      ["the person's own edit", (path: string, before: string) => `await saveUserFileEdit(${JSON.stringify(path)}, ${JSON.stringify(createHash("sha256").update(before).digest("hex"))}, Buffer.from("mine"), () => false)`],
      ["an undo in the change review", () => `await decideTurnChange(${JSON.stringify(sessionId)}, "message", () => (${JSON.stringify(ctx)}), { action: "undo", scope: "turn" })`],
    ])("reviews and undoes the message after %s was cut off", async (_name, action) => {
      await turn("message", async () => { await read(at("a")); await write("A2", at("a")); });
      killedAt("before replacing", `${endBeforeReplacing("a")} console.error(${action(at("a"), "A2")});`);
      expect(await staged()).toHaveLength(1);
      expect(await getTurnChangeReview(sessionId, "message", () => ctx)).toMatchObject({ ok: true, review: { files: [{ added: 1, removed: 1 }] } });
      expect(await restoreCodeCheckpoint(sessionId, "message")).toEqual({ ok: true });
      expect(await contents()).toEqual({ a: "A", z: "Z" });
      expect(await staged()).toEqual([]);
    });

    it("decides once what became of a cut-off change", async () => {
      await turn("earlier", async () => { await read(at("a")); await write("A2", at("a")); });
      killedWithin("cut", [["a", "b"]], "file moved");
      await nextUse();
      await fsPromises.rename(at("b"), at("a"));
      expect(await restoreCodeCheckpoint(sessionId, "earlier")).toEqual({ ok: false, error: "code-restore-conflict", conflictingFiles: [at("a"), at("b")] });
      expect(await contents()).toEqual({ a: "A2", z: "Z" });
    });

    it("still refuses when someone changed the file before the next message did", async () => {
      killedWithin("cut", [["a", "b"]], "ledger written");
      await writeFile(at("a"), "someone else's");
      await turn("next", async () => { await read(at("a")); await write("A3", at("a")); });
      expect(await restoreCodeCheckpoint(sessionId, "cut")).toEqual({ ok: false, error: "code-restore-conflict", conflictingFiles: [at("a")] });
      expect(await contents()).toEqual({ a: "A3", z: "Z" });
    });
  });

  const openSteps = async () => (JSON.parse(await readFile(join(root, "state/code-checkpoints/turns.json"), "utf8")) as { turns: { changes: object[] }[] })
    .turns.flatMap((entry) => entry.changes).filter((change) => "from" in change).length;

  it("records its steps as finished when the turn ends, also an aborted one", async () => {
    await writeFile(file, "A");
    await turn("ended", async () => { await read(); await write("B"); expect(await openSteps()).toBe(1); });
    expect(await openSteps()).toBe(0);
    await expect(turn("aborted", async () => { await read(); await write("C"); throw new Error("stopped"); })).rejects.toThrow("stopped");
    expect(await openSteps()).toBe(0);
  });

  it("records a person's edit as finished at an ordinary quit", async () => {
    await writeFile(file, "A");
    await turn("message", async () => { await read(); await write("B"); });
    expect(await saveUserFileEdit(file, createHash("sha256").update("B").digest("hex"), Buffer.from("mine"), () => false)).toMatchObject({ ok: true });
    expect(await openSteps()).toBe(1);
    await saveFinishedCheckpointSteps();
    expect(await openSteps()).toBe(0);
  });

  it("does not hold up a quit behind a change that is stuck", async () => {
    await writeFile(file, "A");
    await turn("message", async () => { await read(); await write("B"); });
    let release = () => {};
    const stuck = new Promise<void>((done) => { release = done; });
    const stuckPath = join(root, "stuck.txt");

    // Nothing is waiting to be saved: the quit does not join the queue at all.
    let entered = () => {};
    const running = new Promise<void>((done) => { entered = done; });
    const change = turn("running", () => checkpointFileMutation([{ path: stuckPath, content: "new" }], async () => { entered(); await stuck; await writeFile(stuckPath, "new"); }));
    await running;
    await saveFinishedCheckpointSteps(60_000);
    release();
    await change;

    // A finished edit waits behind a change whose file cannot be looked at: the quit goes on after its limit.
    expect(await saveUserFileEdit(file, createHash("sha256").update("B").digest("hex"), Buffer.from("mine"), () => false)).toMatchObject({ ok: true });
    let releaseLook = () => {};
    const look = new Promise<void>((done) => { releaseLook = done; });
    const lstat = fsPromises.lstat;
    const spy = vi.spyOn(fsPromises, "lstat").mockImplementation((async (...args: Parameters<typeof lstat>) => {
      if (args[0] === stuckPath) await look;
      return lstat(...args);
    }) as typeof lstat);
    syncBuiltinESMExports();
    try {
      const waiting = saveUserFileEdit(stuckPath, createHash("sha256").update("new").digest("hex"), Buffer.from("later"), () => false);
      await saveFinishedCheckpointSteps(50);
      expect(await openSteps()).toBe(1);
      releaseLook();
      expect(await waiting).toMatchObject({ ok: true });
    } finally { releaseLook(); spy.mockRestore(); syncBuiltinESMExports(); }
  });

  it("refuses when someone put back the content from before a finished change", async () => {
    await writeFile(file, "A");
    await turn("first", async () => { await read(); await write("B"); });
    await turn("second", async () => { await read(); await write("C"); });
    await writeFile(file, "B");
    expect(await restoreCodeCheckpoint(sessionId, "first")).toEqual({ ok: false, error: "code-restore-conflict", conflictingFiles: [file] });
    expect(await readFile(file, "utf8")).toBe("B");
  });

  it("refuses a mutation when an external write lands during checkpoint admission", async () => {
    await writeFile(file, "original");
    const mutate = vi.fn(() => writeFile(file, "agent"));
    await expect(turn("admission-race", () => checkpointFileMutation([{
      path: file,
      get content() { writeFileSync(file, "external"); return "agent"; },
    }], mutate))).rejects.toThrow("File changed before checkpointed mutation");
    expect(mutate).not.toHaveBeenCalled();
    expect(await readFile(file, "utf8")).toBe("external");
  });

  it("keeps restored baselines guarded against later external edits", async () => {
    await writeFile(file, "original");
    await turn("restored", async () => { await read(); await write("agent"); });
    expect(await restoreCodeCheckpoint(sessionId, "restored")).toEqual({ ok: true });
    await writeFile(file, "external after restore");
    expect(await restoreCodeCheckpoint(sessionId, "restored")).toEqual({ ok: false, error: "code-restore-conflict", conflictingFiles: [file] });
    expect(await readFile(file, "utf8")).toBe("external after restore");
  });

  it("refuses consumed later checkpoints while earlier and new turns remain usable", async () => {
    await writeFile(file, "original");
    await turn("one", async () => { await read(); await write("first"); });
    await turn("two", async () => { await read(); await write("second"); });
    await turn("three", async () => { await read(); await write("third"); });
    expect(await restoreCodeCheckpoint(sessionId, "two")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("first");
    expect(await restoreCodeCheckpoint(sessionId, "three")).toEqual({ ok: false, error: "code-checkpoint-unavailable" });
    await turn("four", async () => { await read(); await write("new work"); });
    expect(await restoreCodeCheckpoint(sessionId, "four")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("first");
    expect(await restoreCodeCheckpoint(sessionId, "one")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("original");
    expect(await restoreCodeCheckpoint(sessionId, "two")).toEqual({ ok: false, error: "code-checkpoint-unavailable" });
  });

  it("deletes created files without deleting unrelated shell-created files", async () => {
    const shellFile = join(root, "shell-created.txt");
    await turn("create", async () => { await write("created"); await writeFile(shellFile, "untracked bash effect"); });
    expect(await restoreCodeCheckpoint(sessionId, "create")).toEqual({ ok: true });
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(shellFile, "utf8")).toBe("untracked bash effect");
  });

  it("refuses all files before mutation when an external writer changes any target", async () => {
    const second = join(root, "second.txt");
    await writeFile(file, "original");
    await turn("edit", async () => { await read(); await write("agent"); await write("new", second); });
    await writeFile(file, "external");
    expect(await restoreCodeCheckpoint(sessionId, "edit")).toEqual({ ok: false, error: "code-restore-conflict", conflictingFiles: [file] });
    expect(await readFile(file, "utf8")).toBe("external");
    expect(await readFile(second, "utf8")).toBe("new");
  });

  it("detects an external change between two native edits even when the last hash matches", async () => {
    await writeFile(file, "initial");
    await turn("one", async () => { await read(); await write("first edit"); });
    await writeFile(file, "external intermediate");
    await turn("two", async () => { await read(); await write("last edit"); });
    expect(await restoreCodeCheckpoint(sessionId, "one")).toMatchObject({ ok: false, conflictingFiles: [file] });
    expect(await restoreCodeCheckpoint(sessionId, "two")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("external intermediate");
  });

  it("does not claim bash-only edits as tracked file edits", async () => {
    await writeFile(file, "before shell");
    await turn("bash", async () => {
      if (process.platform === "win32") {
        execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", 'Set-Content -LiteralPath $env:AVE_REWIND_TEST_FILE -Value "after shell" -NoNewline'], { env: { ...process.env, AVE_REWIND_TEST_FILE: file } });
      } else {
        execFileSync("/bin/bash", ["-c", 'printf %s "after shell" > "$1"', "shell", file]);
      }
    });
    expect(await restoreCodeCheckpoint(sessionId, "bash")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("after shell");
    const ledger = JSON.parse(await readFile(join(root, "state/code-checkpoints/turns.json"), "utf8"));
    expect(ledger.turns[0].changes).toEqual([]);
  });

  it("restores multi-edit, patch add/delete/move and deleted binary bytes", async () => {
    await writeFile(file, "alpha beta\n");
    const binary = join(root, "binary.bin");
    const bytes = Buffer.from([0, 255, 13, 10, 128]);
    await writeFile(binary, bytes);
    await turn("patch", async () => {
      await read();
      expect((await new MultiEditTool().execute({ path: file, replacements: [{ oldText: "alpha", newText: "updated" }] }, ctx)).isError).toBe(false);
      expect((await new ApplyPatchTool().execute({ patch: "*** Begin Patch\n*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-updated beta\n+patched beta\n*** Add File: added.txt\n+new\n*** End Patch" }, ctx)).isError).toBe(false);
      expect((await new DeleteFileTool().execute({ path: binary }, ctx)).isError).toBe(false);
    });
    expect(await restoreCodeCheckpoint(sessionId, "patch")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("alpha beta\n");
    expect(await readFile(binary)).toEqual(bytes);
    await expect(readFile(join(root, "moved.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(root, "added.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("restores move source and overwritten destination", async () => {
    const destination = join(root, "destination.txt");
    await writeFile(file, "source"); await writeFile(destination, "destination");
    await turn("move", async () => {
      expect((await new MoveFileTool().execute({ sourcePath: file, destinationPath: destination, overwrite: true }, ctx)).isError).toBe(false);
    });
    expect(await restoreCodeCheckpoint(sessionId, "move")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("source");
    expect(await readFile(destination, "utf8")).toBe("destination");
  });

  it("refuses externally deleted or replaced files, including links", async () => {
    const outside = join(root, "outside.txt");
    await writeFile(outside, "outside");
    await turn("create", () => write("agent"));
    // Windows file symlinks need Developer Mode or elevation (EPERM); hard links do not.
    if (process.platform !== "win32") {
      await rm(file); await symlink(outside, file);
      expect(await restoreCodeCheckpoint(sessionId, "create")).toMatchObject({ ok: false, conflictingFiles: [file] });
      expect(await readFile(outside, "utf8")).toBe("outside");
    }
    await rm(file); await link(outside, file);
    expect(await restoreCodeCheckpoint(sessionId, "create")).toMatchObject({ ok: false, conflictingFiles: [file] });
  });

  it("refuses a changed ancestor and leaves its new target untouched", async () => {
    const parent = join(root, "parent"); const elsewhere = join(root, "elsewhere");
    await mkdir(parent); await mkdir(elsewhere);
    const target = join(parent, "file.txt");
    await turn("create", () => write("agent", target));
    await rm(parent, { recursive: true }); await writeFile(join(elsewhere, "file.txt"), "agent");
    // Junctions need no privilege on Windows; POSIX ignores the type.
    await symlink(elsewhere, parent, "junction");
    expect(await restoreCodeCheckpoint(sessionId, "create")).toMatchObject({ ok: false, conflictingFiles: [target] });
    expect(await readFile(join(elsewhere, "file.txt"), "utf8")).toBe("agent");
  });

  it("prunes oldest whole turns at the session cap and refuses a pruned boundary", async () => {
    for (let i = 0; i <= CODE_CHECKPOINT_POLICY.maxSessionTurns; i++) await turn(`turn-${i}`, async () => {});
    expect(await restoreCodeCheckpoint(sessionId, "turn-0")).toEqual({ ok: false, error: "code-checkpoint-unavailable" });
    expect(await restoreCodeCheckpoint(sessionId, "turn-1")).toEqual({ ok: true });
    const path = join(root, "state/code-checkpoints/turns.json");
    expect((await stat(path)).size).toBeLessThanOrEqual(CODE_CHECKPOINT_POLICY.maxStorageBytes);
    expect(JSON.parse(await readFile(path, "utf8")).turns).toHaveLength(CODE_CHECKPOINT_POLICY.maxSessionTurns);
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("does not evict another conversation when only a session turn limit is exceeded", async () => {
    await turn("quiet-conversation", async () => {});
    const busySessionId = randomUUID();
    for (let i = 0; i <= CODE_CHECKPOINT_POLICY.maxSessionTurns; i++) {
      await withCodeCheckpoint({ sessionId: busySessionId, messageId: "busy-" + i }, async () => {});
    }
    expect(await restoreCodeCheckpoint(sessionId, "quiet-conversation")).toEqual({ ok: true });
    expect(await restoreCodeCheckpoint(busySessionId, "busy-0")).toEqual({ ok: false, error: "code-checkpoint-unavailable" });
    expect(await restoreCodeCheckpoint(busySessionId, "busy-1")).toEqual({ ok: true });
  });

  it("continues oversized effects with code restore unavailable", async () => {
    const mutate = vi.fn(async () => {});
    await turn("large", () => checkpointFileMutation([{ path: file, content: Buffer.alloc(CODE_CHECKPOINT_POLICY.maxFileBytes + 1) }], mutate));
    expect(mutate).toHaveBeenCalledOnce();
    expect(await restoreCodeCheckpoint(sessionId, "large")).toEqual({ ok: false, error: "code-checkpoint-unavailable" });
  });

  it("reloads retained full-size before-images within the serialized byte cap", async () => {
    const original = Buffer.alloc(CODE_CHECKPOINT_POLICY.maxFileBytes, 65);
    await writeFile(file, original);
    await turn("byte-cap", async () => {
      for (let i = 0; i < 5; i++) {
        const next = Buffer.from(original); next[0] = i;
        await checkpointFileMutation([{ path: file, content: next }], () => writeFile(file, next));
      }
    });
    expect((await readFile(file))[0]).toBe(4);
    expect((await stat(join(root, "state/code-checkpoints/turns.json"))).size).toBeLessThanOrEqual(CODE_CHECKPOINT_POLICY.maxStorageBytes);
    expect(await restoreCodeCheckpoint(sessionId, "byte-cap")).toEqual({ ok: true });
    expect((await readFile(file)).equals(original)).toBe(true);
  }, 60_000);

  it("deletes an oversized original with code restore unavailable", async () => {
    const bytes = Buffer.alloc(CODE_CHECKPOINT_POLICY.maxFileBytes + 1, 65);
    await writeFile(file, bytes);
    await turn("large-before", () => new DeleteFileTool().execute({ path: file }, ctx));
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await restoreCodeCheckpoint(sessionId, "large-before")).toEqual({ ok: false, error: "code-checkpoint-unavailable" });
  });

  it("does not retain a failed no-op move as a file change", async () => {
    const destination = join(root, "existing.txt");
    await writeFile(file, "source"); await writeFile(destination, "destination");
    await turn("failed-move", async () => {
      expect((await new MoveFileTool().execute({ sourcePath: file, destinationPath: destination }, ctx)).isError).toBe(true);
    });
    expect(await restoreCodeCheckpoint(sessionId, "failed-move")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("source");
    expect(await readFile(destination, "utf8")).toBe("destination");
  });

  it("does not overwrite another session's edits or claim unsupported routes", async () => {
    await turn("one", () => write("first"));
    const otherSession = randomUUID();
    await withCodeCheckpoint({ sessionId: otherSession, messageId: "other" }, async () => { await read(); await write("other"); });
    expect(await restoreCodeCheckpoint(sessionId, "one")).toMatchObject({ ok: false, conflictingFiles: [file] });
    await turn("remote", markCodeCheckpointUnavailable);
    expect(await restoreCodeCheckpoint(sessionId, "remote")).toEqual({ ok: false, error: "code-checkpoint-unavailable" });
  });
});
