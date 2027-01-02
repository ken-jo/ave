import { randomUUID } from "node:crypto";
import { mkdtemp, open, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { noteOwnedWrite, terminalFileEvidence, writtenFileIdentity } from "../../main/terminal/changed-file-evidence.js";
import { checkpointFileMutation, markCodeCheckpointUnavailable, withCodeCheckpoint } from "../code-checkpoints.js";
import { copyPath } from "../../tools/guarded-file-transfer.js";
import { MoveFileTool, WriteFileTool } from "../../tools/file-tools.js";
import type { ToolExecutionContext } from "../../tools/types.js";
import { reviewChange as change } from "../../__tests__/support/terminal-session-fixtures.js";

let directory: string;
let sessionId: string;
let context: ToolExecutionContext;
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "ave-write-provenance-")));
  sessionId = randomUUID();
  context = { cwd: directory, extraAllowedDirectories: [], metadata: { sessionId } };
  vi.stubEnv("AVE_HOME", join(directory, "state"));
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });
const turn = <T>(run: () => Promise<T>) => withCodeCheckpoint({ sessionId, messageId: randomUUID() }, run);
/** A native writer: writes through its own descriptor and reports that descriptor's identity. */
async function ownedWrite(path: string, content: string): Promise<void> {
  const handle = await open(path, "w");
  try { await handle.writeFile(content); noteOwnedWrite(path, writtenFileIdentity(await handle.stat({ bigint: true }))); }
  finally { await handle.close(); }
}
let lastBlockId = 0;
/**
 * The files this terminal used, after one new command that runs every script these tests write. Like a real shell,
 * each command has its own block id: what a block ran is decided once, when it is first seen, and then kept.
 */
const snapshot = () => terminalFileEvidence.snapshot(directory, [{ id: ++lastBlockId, command: "./run.sh; ./user.sh; ./new.sh; ./copied.sh; ./unreported.sh",
  cwd: directory, startedAt: Date.now() + 1_000, endedAt: null, exitCode: null, status: "running", source: "osc133", outputChars: 0, truncated: false }]);

describe("successful native mutation provenance", () => {
  it("records a successful native file write with real original bytes", async () => {
    const path = join(directory, "run.sh");
    await writeFile(path, "before\n");
    await turn(() => checkpointFileMutation([{ path, content: "after\n" }], () => ownedWrite(path, "after\n")));
    const entry = (await snapshot()).files.find(file => file.path === path);
    expect(entry?.sessionIds).toEqual([sessionId]);
    expect(change(entry)).toEqual({ operation: "modify", hunks: [["before\n", "after\n"]] });
  });

  it("records a write whose writer reported no descriptor, without a diff", async () => {
    const path = join(directory, "run.sh");
    await writeFile(path, "before\n");
    await turn(() => checkpointFileMutation([{ path, content: "after\n" }], () => writeFile(path, "after\n")));
    const entry = (await snapshot()).files.find(file => file.path === path);
    expect(entry?.sessionIds).toEqual([sessionId]);
    expect(entry?.review).toBeUndefined();
  });

  it("records the written file, not whatever the path names when the write is recorded", async () => {
    const path = join(directory, "run.sh");
    await writeFile(path, "before\n");
    // The file is replaced after its writer reported it and before the checkpoint records it.
    await turn(() => checkpointFileMutation([{ path, content: "after\n" }], async () => {
      await ownedWrite(path, "after\n");
      await writeFile(join(directory, "foreign"), "host secret\n");
      await rename(join(directory, "foreign"), path);
    }));
    const entry = (await snapshot()).files.find(file => file.path === path);
    expect(entry?.review).toBeUndefined();
    expect(JSON.stringify(await snapshot())).not.toContain("host secret");
  });

  it("does not attribute failed mutations", async () => {
    const path = join(directory, "run.sh");
    await writeFile(path, "before\n");
    await expect(turn(() => checkpointFileMutation([{ path, content: "after\n" }], async () => { throw new Error("write refused"); }))).rejects.toThrow("write refused");
    expect((await snapshot()).files).toEqual([]);
  });

  it("does not attribute an explicit refused result", async () => {
    const path = join(directory, "run.sh");
    await writeFile(path, "before\n");
    await turn(() => checkpointFileMutation([{ path, content: "after\n" }], async () => ({ isError: true })));
    expect((await snapshot()).files).toEqual([]);
  });

  it("records mutations even when restore checkpoints are unavailable", async () => {
    const path = join(directory, "run.sh");
    await turn(async () => {
      await markCodeCheckpointUnavailable();
      await checkpointFileMutation([{ path, content: "created\n" }], () => ownedWrite(path, "created\n"));
    });
    expect(change((await snapshot()).files.find(file => file.path === path))).toEqual({ operation: "create", hunks: [["", "created\n"]] });
  });

  it("records real tool writes outside a restore turn and ignores rejected overwrites", async () => {
    const path = join(directory, "run.sh");
    expect((await new WriteFileTool().execute({ path, content: "created\n" }, context)).isError).toBe(false);
    expect(change((await snapshot()).files.find(file => file.path === path))).toEqual({ operation: "create", hunks: [["", "created\n"]] });
    const unknown = join(directory, "user.sh");
    await writeFile(unknown, "user\n");
    expect((await new WriteFileTool().execute({ path: unknown, content: "refused\n" }, context)).isError).toBe(true);
    expect((await snapshot()).files.some(file => file.path === unknown)).toBe(false);
  });

  it("records successful rename destinations at the native move chokepoint", async () => {
    const sourcePath = join(directory, "old.sh");
    const destinationPath = join(directory, "new.sh");
    await writeFile(sourcePath, "source\n");
    expect((await new MoveFileTool().execute({ sourcePath, destinationPath }, context)).isError).toBe(false);
    expect((await snapshot()).files.find(file => file.path === destinationPath)?.sessionIds).toEqual([sessionId]);
  });

  it("retains changed-file history across deletion and restoration", async () => {
    // Every command below starts in the same millisecond, as on a fast machine: the clock cannot tell them apart.
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const path = join(directory, "run.sh");
    await turn(async () => {
      await checkpointFileMutation([{ path, content: "agent\n" }], () => ownedWrite(path, "agent\n"));
      await checkpointFileMutation([{ path, content: null }], () => unlink(path));
    });
    // Nothing can run a deleted file.
    expect((await snapshot()).files.find(file => file.path === path)).toBeUndefined();
    // A file recreated outside the agent keeps the path's history but is not the file its write left: never reviewed.
    await writeFile(path, "restored\n");
    const restored = (await snapshot()).files.find(file => file.path === path);
    expect(restored?.sessionIds).toHaveLength(1);
    expect(restored?.review).toBeUndefined();
    await turn(() => checkpointFileMutation([{ path, content: "agent again\n" }], () => ownedWrite(path, "agent again\n")));
    expect(change((await snapshot()).files.find(file => file.path === path))).toEqual({ operation: "create", hunks: [["", "agent again\n"]] });
  });

  it("attributes each successful owned transfer file without inferring directory descendants", async () => {
    const sourcePath = join(directory, "source.sh");
    const destinationPath = join(directory, "copied.sh");
    await writeFile(sourcePath, "copied bytes\n");
    expect((await copyPath({ sourcePath, destinationPath }, context)).ok).toBe(true);
    const entry = (await snapshot()).files.find(file => file.path === destinationPath);
    expect(entry?.sessionIds).toEqual([sessionId]);
    expect(change(entry)).toEqual({ operation: "create", hunks: [["", "copied bytes\n"]] });
  });

  it("does not manufacture concrete evidence for unreported subprocess effects", async () => {
    const path = join(directory, "unreported.sh");
    await turn(() => writeFile(path, "unreported\n"));
    expect((await snapshot()).files).toEqual([]);
  });
});
