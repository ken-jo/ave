import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as disk, appendFileSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getUsageRange, getUsageSummary } from "../../engine/usage-stats.js";
import { estimateMessagesTokens } from "../../engine/auto-compact.js";
import type { GenericMessage } from "../../engine/llm/types.js";
import { scheduleRunKey } from "../../shared/routines-types.js";
import { normalizeSessionMetadata, SessionRepository } from "../session-repository.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { createCodeCheckpointEdit, createCodeCheckpointTurn } from "../../__tests__/support/code-checkpoint-turn.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import * as undo from "../code-checkpoints.js";
import { syncExistingFile, writeFileAtomic, type syncExistingFileSync, writeUtf8FileAtomic, writeUtf8FileAtomicSync } from "../../lib/atomic-file.js";
import { preserveRecoveryCopy } from "../../lib/recovery-copy.js";
import { turnInflightPath, writeTurnInflightRecord } from "../session-turn-journal.js";
import { metadataIfReadable } from "../session-metadata-read.js";

const appendFault = vi.hoisted(() => ({ datasync: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (appendFault.datasync && args[1] === "a+") {
        appendFault.datasync = false;
        vi.spyOn(handle, "datasync").mockRejectedValueOnce(new Error("append sync failed"));
      }
      return handle;
    },
  };
});
vi.mock("../../lib/atomic-file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/atomic-file.js")>();
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic), syncExistingFile: vi.fn(actual.syncExistingFile), writeUtf8FileAtomic: vi.fn(actual.writeUtf8FileAtomic) };
});

const transcriptReads = vi.hoisted(() => [] as string[]);
const recoveryProbe = vi.hoisted(() => ({} as {
  afterStat?: (path: unknown) => void;
  beforeRead?: (path: unknown) => void;
  beforeOpen?: (path: unknown) => (() => void) | undefined;
}));
const journalFault = vi.hoisted(() => ({
  path: "",
  error: Object.assign(new Error("Cannot read journal"), { code: "EACCES" }),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const paths = new Map<number, string>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const restore = recoveryProbe.beforeOpen?.(args[0]);
      try {
        const fd = actual.openSync(...args);
        if (typeof args[0] === "string") paths.set(fd, args[0]);
        return fd;
      } finally {
        restore?.();
      }
    },
    closeSync: (fd: number) => {
      paths.delete(fd);
      actual.closeSync(fd);
    },
    statSync: (...args: Parameters<typeof actual.statSync>) => {
      const stat = actual.statSync(...args);
      recoveryProbe.afterStat?.(args[0]);
      return stat;
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const path = typeof args[0] === "number" ? paths.get(args[0]) : args[0];
      recoveryProbe.beforeRead?.(path);
      if (journalFault.path && path === journalFault.path) throw journalFault.error;
      if (typeof path === "string" && path.endsWith(".jsonl")) transcriptReads.push(path);
      const restore = typeof args[0] === "string" ? recoveryProbe.beforeOpen?.(path) : undefined;
      try {
        return actual.readFileSync(...args);
      } finally {
        restore?.();
      }
    },
  };
});

describe("SessionRepository", () => {
  let dir: string;
  let repository: SessionRepository;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ave-session-repository-"));
    repository = new SessionRepository({ aveDir: dir });
  });

  afterEach(async () => {
    delete recoveryProbe.afterStat;
    delete recoveryProbe.beforeRead;
    delete recoveryProbe.beforeOpen;
    transcriptReads.length = 0;
    appendFault.datasync = false;
    vi.mocked(syncExistingFile).mockReset();
    vi.mocked(writeUtf8FileAtomic).mockReset();
    const actual = await vi.importActual<typeof import("../../lib/atomic-file.js")>("../../lib/atomic-file.js");
    vi.mocked(syncExistingFile).mockImplementation(actual.syncExistingFile);
    vi.mocked(writeUtf8FileAtomic).mockImplementation(actual.writeUtf8FileAtomic);
    repository.closeSearchIndex();
    await cleanupTmpDir(dir);
  });

  describe("input publication before opening a journal", () => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const row = { role: "user", content: "hello", meta: { messageId: "first" } };
    const save = () => repository.saveSession(id, [row], "before-journal");

    it("does not reread or resync an acknowledged publication", async () => {
      await save();
      expect(writeUtf8FileAtomic).toHaveBeenCalledTimes(1);
      expect(syncExistingFile).not.toHaveBeenCalled();
    });

    it.each(["ENOSPC", "EACCES"])("retains a definite %s failure", async code => {
      const error = Object.assign(new Error("staging failed"), { code });
      vi.mocked(writeUtf8FileAtomic).mockRejectedValueOnce(error);
      await expect(save()).rejects.toBe(error);
      expect(syncExistingFile).not.toHaveBeenCalled();
    });

    it.each(["empty", "existing", "changed"])("retries a transient refusal only with an intact original (%s)", async state => {
      const path = join(dir, "sessions", `${id}.jsonl`);
      const previous = { role: "user", content: "old", meta: { messageId: "prior" } };
      const rows = state === "empty" ? [row] : [previous, row];
      const body = `${JSON.stringify(previous)}\n`;
      if (state !== "empty") writeFileSync(path, body);
      vi.mocked(writeUtf8FileAtomic).mockImplementationOnce(async () => {
        if (state === "changed") writeFileSync(path, body.replace("old", "new"));
        throw Object.assign(new Error("interrupted before publication"), { code: "EINTR" });
      });
      const pending = repository.saveSession(id, rows, "before-journal");
      if (state === "changed") {
        await expect(pending).rejects.toThrow("Unable to save session input");
        expect(readFileSync(path, "utf8")).toBe(body.replace("old", "new"));
      } else {
        await pending;
        expect(repository.loadSession(id)).toEqual(rows);
      }
      expect(repository.claimUnsavedNotice(id)).toBe(state === "changed");
    });

    it("warns once per failed stretch, including across unchanged progress", async () => {
      await save();
      const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
      const fail = async () => {
        vi.mocked(writeUtf8FileAtomic).mockRejectedValueOnce(full);
        await expect(repository.saveSession(id, [row, { role: "assistant", content: "reply" }])).rejects.toBe(full);
      };
      await fail();
      expect(repository.claimUnsavedNotice(id)).toBe(true);
      expect(repository.claimUnsavedNotice(id)).toBe(false);
      expect(await repository.appendSessionProgress(id, [row])).toBe("unchanged");
      await fail();
      expect(repository.claimUnsavedNotice(id)).toBe(false);
      await repository.saveSession(id, [row]);
      await fail();
      expect(repository.claimUnsavedNotice(id)).toBe(true);
    });

    it.each(["confirmed", "different bytes", "sync failed", "missing"] as const)(
      "requires a durable byte-for-byte match after a lost receipt (%s)", async outcome => {
        vi.mocked(writeUtf8FileAtomic).mockImplementationOnce(async (path, body) => {
          if (outcome !== "missing") writeFileSync(path, outcome === "different bytes" ? body.replace("hello", "other") : body);
          throw Object.assign(new Error("unconfirmed grant"), { code: "AVE_RENAME_UNCONFIRMED" });
        });
        if (outcome === "sync failed") vi.mocked(syncExistingFile).mockRejectedValueOnce(new Error("not durable"));
        if (outcome === "confirmed") {
          await save();
          expect(repository.loadSession(id)).toEqual([row]);
        } else await expect(save()).rejects.toThrow("Unable to save session input");
        expect(repository.claimUnsavedNotice(id)).toBe(outcome !== "confirmed");
        expect(writeUtf8FileAtomic).toHaveBeenCalledTimes(1);
      },
    );

    it("never republishes an identical input when its durability cannot be confirmed", async () => {
      const path = join(dir, "sessions", `${id}.jsonl`);
      const body = `${JSON.stringify(row)}\n`;
      writeFileSync(path, body);
      vi.mocked(syncExistingFile).mockRejectedValue(new Error("not durable"));
      await expect(save()).rejects.toThrow("Unable to save session input");
      expect(writeUtf8FileAtomic).not.toHaveBeenCalled();
      expect(readFileSync(path, "utf8")).toBe(body);
    });

    it("requires a fresh sync after a committed rename with a failed directory sync", async () => {
      vi.mocked(writeUtf8FileAtomic).mockImplementationOnce(async (path, body) => {
        writeFileSync(path, body);
        throw Object.assign(new Error("directory sync failed"), { committed: true });
      });
      await save();
      expect(syncExistingFile).toHaveBeenCalledTimes(1);
      expect(repository.loadSession(id)).toEqual([row]);
    });
  });

  it.each([
    "{}", "bad JSON\n{}", 'null\n{"role":"user"}\n{"role":"unexpected","content":"unknown"}',
    '{"role":"assistant","content":"","toolCalls":[null]}\n{"role":"tool_result","content":"orphan"}',
    '{"kind":"schedule-run"}',
  ])(
    "continues a main session past non-message rows and preserves their exact bytes (%s)", async (invalid) => {
      const id = "aaaaaaaa-1111-2222-3333-444444444444";
      const path = join(dir, "sessions", `${id}.jsonl`);
      const copy = join(dir, "sessions", id, "original.damaged-jsonl");
      const question = { role: "user", content: [{ type: "text", text: "saved" }] };
      const answer = { role: "assistant", content: "reply" };
      const original = Buffer.from(`${JSON.stringify(question)}\r\n${invalid}\r\n${JSON.stringify(answer)}\r\n`);
      writeFileSync(path, original);
      const rows = repository.loadSession(id) as GenericMessage[];
      const next: GenericMessage = { role: "user", content: "continue" };
      expect(estimateMessagesTokens([...rows, next])).toBeGreaterThan(0);
      expect(rows).toMatchObject([question, answer]);
      expect(existsSync(copy)).toBe(false);
      await repository.appendSessionProgress(id, [...rows, next]);
      expect(readFileSync(copy)).toEqual(original);
      expect(repository.loadSession(id)).toMatchObject([question, answer, next]);
    },
  );

  it("keeps legacy tool pairs, compact boundaries, and valid schedule rows without a damage copy", async () => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const path = join(dir, "sessions", `${id}.jsonl`);
    const run = { routineId: "daily", firedAt: "2026-01-01T00:00:00Z", status: "done" };
    const schedule = { kind: "schedule-run", id: scheduleRunKey(run.routineId, run.firedAt), title: "Daily", recordedAt: 1234, run };
    const messages = [
      { role: "user", content: "summary", meta: { compactBoundary: true } },
      { role: "assistant", content: "", toolCalls: [{ id: "call" }] },
      { role: "tool_result", toolUseId: "call", content: "done" },
    ];
    writeFileSync(path, [...messages, schedule].map((row) => JSON.stringify(row)).join("\n"));
    const rows = repository.loadSession(id) ?? [];
    expect(rows).toMatchObject(messages);
    await repository.saveSession(id, [...rows, { role: "user", content: "next" }]);
    expect(existsSync(join(dir, "sessions", id, "original.damaged-jsonl"))).toBe(false);
    expect(readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))).toContainEqual(schedule);
  });

  it.each([1, 2])("saves and reopens after a Korean character is cut after %i bytes", async count => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const path = join(dir, "sessions", `${id}.jsonl`);
    const prefix = Buffer.from('{"role":"user","content":"기존 질문"}\n{"role":"assistant","content":"');
    const original = Buffer.concat([prefix, Buffer.from("한").subarray(0, count)]);
    writeFileSync(path, original);
    const rows = repository.loadSession(id) ?? [];
    expect(rows).toHaveLength(1);
    await repository.saveSession(id, [...rows, { role: "assistant", content: "이어서 작성" }]);
    expect(repository.loadSession(id)).toMatchObject([{ content: "기존 질문" }, { content: "이어서 작성" }]);
    expect(readFileSync(join(dir, "sessions", id, "original.damaged-jsonl"))).toEqual(original);
  });

  it("preserves the exact damaged original through repair and removes it on deletion", async () => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const path = join(dir, "sessions", `${id}.jsonl`);
    const copy = join(dir, "sessions", id, "original.damaged-jsonl");
    const first = { role: "user", content: "surviving row" };
    const damaged = Buffer.concat([Buffer.from(`${JSON.stringify(first)}\n{"content":"`), Buffer.from([0xff])]);
    writeFileSync(path, damaged);
    const rows = repository.loadSession(id) ?? [];
    expect(rows).toHaveLength(1);
    expect(existsSync(copy)).toBe(false);
    await repository.saveSession(id, rows);
    expect(readFileSync(copy)).toEqual(damaged);
    await repository.saveSession(id, [...rows, { role: "assistant", content: "continued" }]);
    expect(repository.loadSession(id)).toHaveLength(2);
    expect(readFileSync(copy)).toEqual(damaged);
    writeFileSync(path, "another damaged source");
    writeFileSync(`${copy}.pending`, "incomplete");
    await repository.saveSession(id, rows);
    expect(existsSync(`${copy}.pending`)).toBe(false);
    expect(readFileSync(`${copy}.2`, "utf8")).toBe("another damaged source");
    for (const damagedText of ["third", "fourth", "fourth"]) {
      writeFileSync(path, damagedText);
      await repository.saveSession(id, rows);
    }
    expect(readFileSync(`${copy}.3`, "utf8")).toBe("fourth");
    expect(existsSync(`${copy}.4`)).toBe(false);
    expect(readFileSync(copy)).toEqual(damaged);
    await repository.deleteSession(id);
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(`${copy}.3`)).toBe(false);
  });

  it.each(["identical", "different tail", "changed prefix", "changed tail"])(
    "compares large recovery copies through one bounded buffer and rejects concurrent writes (%s)", async mode => {
      const copy = join(dir, "original.damaged-jsonl");
      const original = Buffer.alloc(3 * 64 * 1024 + 19, 0xff);
      const existing = Buffer.from(original);
      if (mode === "different tail") existing[existing.length - 1] = 0;
      writeFileSync(copy, existing);
      const open = disk.open;
      let buffer: unknown;
      let total = 0;
      const observed = vi.spyOn(disk, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[0] !== copy) return handle;
        const read = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementation((async (...params: Parameters<FileHandle["read"]>) => {
          const result = await read(...params);
          buffer ??= result.buffer;
          expect(result.buffer).toBe(buffer);
          expect(result.buffer.byteLength).toBeLessThanOrEqual(64 * 1024);
          if (!total && mode.startsWith("changed")) {
            // Change a byte either already compared or still ahead of the cursor.
            existing[mode === "changed prefix" ? 0 : existing.length - 1] = 0;
            writeFileSync(copy, existing);
            utimesSync(copy, 946684800, 946684800);
          }
          total += result.bytesRead;
          return result;
        }) as FileHandle["read"]);
        return handle;
      });
      try {
        const save = preserveRecoveryCopy(copy, original, async () => {});
        if (mode.startsWith("changed")) await expect(save).rejects.toThrow("Recovery slot changed");
        else expect(await save).toBe(mode === "identical" ? undefined : `${copy}.2`);
        expect(total).toBe(original.length);
        expect(readFileSync(copy).equals(existing)).toBe(true);
        if (mode === "different tail") expect(readFileSync(`${copy}.2`).equals(original)).toBe(true);
        else expect(existsSync(`${copy}.2`)).toBe(false);
      } finally {
        observed.mockRestore();
      }
    });

  it("skips occupied recovery and staging names without modifying other files", async () => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const path = join(dir, "sessions", `${id}.jsonl`);
    const copy = join(dir, "sessions", id, "original.damaged-jsonl");
    const other = join(dir, "other");
    const damaged = '{"role":"user","content":"saved"}\n{"role":';
    writeFileSync(path, damaged);
    writeFileSync(other, "untouched");
    mkdirSync(copy, { recursive: true });
    linkSync(other, `${copy}.pending`);
    linkSync(other, `${copy}.2`);
    await repository.saveSession(id, repository.loadSession(id) ?? []);
    expect(readFileSync(`${copy}.3`, "utf8")).toBe(damaged);
    expect(statSync(copy).isDirectory()).toBe(true);
    expect(readFileSync(other, "utf8")).toBe("untouched");
    expect(statSync(other).nlink).toBe(3);
    expect(repository.loadSession(id)).toHaveLength(1);
  });

  it("retries recovery after disk exhaustion without truncating the original", async () => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const path = join(dir, "sessions", `${id}.jsonl`);
    const copy = join(dir, "sessions", id, "original.damaged-jsonl");
    const damaged = '{"role":"user","content":"first"}\n{"role":';
    writeFileSync(path, damaged);
    const rows = repository.loadSession(id) ?? [];
    vi.mocked(writeFileAtomic).mockImplementationOnce(async () => {
      writeFileSync(`${copy}.pending`, damaged.slice(0, 10));
      throw Object.assign(new Error("No space"), { code: "ENOSPC" });
    });
    await expect(repository.saveSession(id, rows)).rejects.toMatchObject({ code: "ENOSPC" });
    expect(readFileSync(path, "utf8")).toBe(damaged);
    expect(existsSync(copy)).toBe(false);
    await repository.saveSession(id, rows);
    expect(readFileSync(copy, "utf8")).toBe(damaged);
    expect(existsSync(`${copy}.pending`)).toBe(false);
    expect(repository.loadSession(id)).toHaveLength(1);
  });

  it.each(["routine", "subagent", undefined] as const)("excludes result reads from %s metadata", async (sessionKind) => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    for (const toolHelp of ["compact-result-read", "compact-reference-catalog", "compact-file-batches"] as const) {
      const metadata = { sessionKind, toolHelp };
      expect(normalizeSessionMetadata(metadata).toolHelp).toBeUndefined();
      await repository.saveSessionMetadata(id, metadata);
      const saved = JSON.parse(readFileSync(join(dir, "sessions", `${id}.meta.json`), "utf8"));
      expect(saved).not.toHaveProperty("toolHelp");
    }
  });

  it("edits only known fields and refuses an unreadable sidecar without overwriting it", async () => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const path = join(dir, "sessions", `${id}.meta.json`);
    const newer = { title: "old", sessionKind: "main", futureSetting: { enabled: true, tags: ["a"] } };
    writeFileSync(path, JSON.stringify(newer));
    await repository.updateSessionRowFields(id, { title: "new" });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...newer, title: "new" });
    for (const broken of ["{", "null", "[]"]) {
      writeFileSync(path, broken);
      await expect(repository.updateSessionRowFields(id, { title: "replacement" })).rejects.toThrow();
      await expect(repository.saveSessionMetadata(id, { title: "replacement" })).rejects.toThrow();
      expect(readFileSync(path, "utf8")).toBe(broken);
    }
  });

  it.each(["set", "clear"])("preserves unrelated metadata when row, task and goal updates overlap (%s)", async mode => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const time = "2026-12-20T00:00:00.000Z";
    const kept = { sessionKind: "main" as const, toolHelp: "compact-file-batches" as const, projectRoot: dir };
    const tasks = [{ id: "a", content: "Review", status: "pending" as const }];
    const goal = { text: "Finish review", status: "running" as const, round: 1, ceiling: 5, createdAt: time, updatedAt: time };
    const removable = { archivedAt: time, unreadSince: time, tasks, goal };
    const clear = mode === "clear";
    await repository.saveSessionMetadata(id, { ...kept, title: "Old", ...(clear ? removable : {}) });

    await Promise.all([
      repository.updateSessionRowFields(id, { title: "Renamed", archivedAt: clear ? null : time, unreadSince: clear ? null : time }),
      repository.saveSessionTasks(id, clear ? [] : tasks),
      repository.saveSessionGoal(id, clear ? null : goal),
    ]);

    const saved = JSON.parse(readFileSync(join(dir, "sessions", `${id}.meta.json`), "utf8"));
    expect(saved).toEqual({ ...kept, title: "Renamed", ...(clear ? {} : removable) });
  });

  it("keeps the first request as the title when an untitled conversation gains tasks during compaction", async () => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const tasks = [{ id: "a", content: "Review", status: "pending" as const }];
    await Promise.all([
      repository.keepTranscriptTitle(id, [{ role: "user", content: "First request" }]),
      repository.saveSessionTasks(id, tasks),
    ]);
    await repository.keepTranscriptTitle(id, [{ role: "user", content: "Later request" }]);
    expect(metadataIfReadable(repository.readSessionMetadataStrict(id))).toMatchObject({ title: "First request", tasks });
  });

  it("validates the final tool choice and session kind when metadata keys repeat", () => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const file = join(dir, "sessions", `${id}.meta.json`);
    const prefix = '{"sessionKind":"main","toolHelp":"compact-reference-catalog",';
    writeFileSync(file, `${prefix}"toolHelp":"compact-result-read"}`);
    expect(metadataIfReadable(repository.readSessionMetadataStrict(id))?.toolHelp).toBe("compact-result-read");
    writeFileSync(file, `${prefix}"sessionKind":"routine"}`);
    expect(metadataIfReadable(repository.readSessionMetadataStrict(id))).toMatchObject({ sessionKind: "routine" });
    expect(metadataIfReadable(repository.readSessionMetadataStrict(id))).not.toHaveProperty("toolHelp");
  });

  it("discards unrecognized tool help when loading a main conversation", () => {
    expect(normalizeSessionMetadata({ sessionKind: "main", toolHelp: "unknown" }).toolHelp).toBeUndefined();
  });

  it.each(["compact", "standard"] as const)("keeps the implicit main kind when saving %s help", async (toolHelp) => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    await repository.saveSessionMetadata(id, { toolHelp });
    expect(metadataIfReadable(repository.readSessionMetadataStrict(id))).toMatchObject({ sessionKind: "main", toolHelp });
  });

  it("verifies read access before resolving metadata for a ranked candidate", () => {
    for (const prefix of ["aaaaaaaa", "bbbbbbbb", "cccccccc"]) {
      writeFileSync(join(dir, "sessions", `${prefix}-1111-4222-8333-444444444444.jsonl`), "");
    }
    const load = vi.spyOn(repository, "readSessionMetadataStrict");
    const denied = Object.assign(new Error("access denied"), { code: "EACCES" });
    recoveryProbe.beforeOpen = path => {
      if (typeof path === "string" && path.endsWith(".jsonl")) throw denied;
      return undefined;
    };
    expect(() => repository.listSessionsPage({ limit: 1 })).toThrow(denied);
    expect(load).not.toHaveBeenCalled();
  });

  it("shares one transcript read across ranges and refreshes only changed sessions", async () => {
    const now = new Date(2026, 5, 16, 0, 1);
    const first = "aaaaaaaa-1111-2222-3333-444444444444";
    const second = "bbbbbbbb-1111-2222-3333-444444444444";
    const path = (id: string) => join(dir, "sessions", `${id}.jsonl`);
    const turn = (messageId: string, createdAt: Date, tokensOut: number) => `${JSON.stringify({
      role: "assistant", content: "answer", meta: {
        messageId, createdAt: createdAt.getTime(), turnSummary: {
          freshInputTokens: 100, tokensOut, vendorProvider: "openai", vendorModel: "model",
          modelSettings: { pricing: { source: "user", rates: { inputPer1M: 10, outputPer1M: 20 } } },
        },
      },
    })}\n`;
    const question = `${JSON.stringify({ role: "user", content: "question" })}\n`;
    writeFileSync(path(first), question + turn("shared", new Date(2026, 5, 15, 23, 59), 10)
      + turn("early", new Date(2026, 0, 1), 20));
    writeFileSync(path(second), question + turn("shared", now, 30));
    const stamp = new Date(2026, 5, 1);
    utimesSync(path(first), now, now);
    utimesSync(path(second), stamp, stamp);
    const listed = repository.listSessionIds({ kind: "all" });
    const list = vi.spyOn(repository, "listSessionIds").mockReturnValue(listed);
    const ranges = [
      { dateFrom: "2026-06-16", dateTo: "2026-06-16" },
      { dateFrom: "2026-06-01", dateTo: "2026-06-30" },
      { dateFrom: "2026-01-01", dateTo: "2026-12-31" },
    ];
    const query = async () => {
      transcriptReads.length = 0;
      return Promise.all(ranges.map(range => getUsageRange(repository, range, now)));
    };
    const initial = await query();
    expect(initial.map(reply => reply.perModel[0].outputTokens)).toEqual([30, 10, 30]);
    expect(initial[0].today.cost).toBeCloseTo(0.0016, 10);
    expect(transcriptReads).toEqual([path(first), path(second)]);
    expect(await query()).toStrictEqual(initial);
    expect(transcriptReads).toEqual([]);

    appendFileSync(path(first), turn("new", now, 40));
    const updated = await query();
    expect(transcriptReads).toEqual([path(first)]);
    expect(updated.map(reply => reply.perModel[0].outputTokens)).toEqual([70, 50, 70]);
    const uncached = { listSessionIds: list, loadSession: repository.loadSession.bind(repository) };
    expect(updated).toStrictEqual(await Promise.all(ranges.map(range => getUsageRange(uncached, range, now))));

    list.mockReturnValue(listed.toReversed());
    expect((await query()).map(reply => reply.perModel[0].outputTokens)).toEqual([70, 70, 90]);
    expect(transcriptReads).toEqual([]);
    unlinkSync(path(first));
    list.mockReturnValue(listed.filter(id => id !== first));
    expect((await query()).map(reply => reply.perModel[0].outputTokens)).toEqual([30, 30, 30]);
    expect(transcriptReads).toEqual([]);
  });

  describe("usage during external session changes", () => {
    const now = new Date(2026, 5, 16, 12);
    const first = "aaaaaaaa-1111-2222-3333-444444444444";
    const second = "bbbbbbbb-1111-2222-3333-444444444444";
    const user = { role: "user", content: "question" };
    const assistant = (tokensOut: number, messageId?: string) => ({
      role: "assistant", content: "answer", meta: {
        messageId, createdAt: now.getTime(), turnSummary: { freshInputTokens: 100, tokensOut },
      },
    });
    const writeRows = (path: string, ...rows: unknown[]) =>
      writeFileSync(path, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
    const transcript = (id: string) => join(dir, "sessions", `${id}.jsonl`);
    const query = () => getUsageSummary(repository, 1, now);

    it.skipIf(process.platform === "win32")("does not retain usage from a temporary symlink target", async () => {
      const original = join(dir, "original");
      const temporary = join(dir, "temporary");
      writeRows(original, user, assistant(10));
      writeRows(temporary, user, assistant(99));
      const link = transcript(first);
      symlinkSync(original, link);
      vi.spyOn(repository, "listSessionIds").mockReturnValue(repository.listSessionIds({ kind: "all" }));
      const pointTo = (target: string) => {
        unlinkSync(link);
        symlinkSync(target, link);
      };
      recoveryProbe.beforeOpen = path => {
        if (path !== link) return undefined;
        delete recoveryProbe.beforeOpen;
        pointTo(temporary);
        return () => pointTo(original);
      };
      expect((await query()).today.outputTokens).toBe(99);
      expect((await query()).today.outputTokens).toBe(10);
      expect((await query()).today.outputTokens).toBe(10);
    });

    it("keeps readable usage when another transcript exceeds the read limit", async () => {
      writeRows(transcript(first), user, assistant(10));
      writeRows(transcript(second), user, assistant(99));
      vi.spyOn(repository, "listSessionIds").mockReturnValue(repository.listSessionIds({ kind: "all" }));
      recoveryProbe.beforeRead = path => {
        if (path === transcript(second)) throw Object.assign(new Error("Read limit"), { code: "ERR_FS_FILE_TOO_LARGE" });
      };
      expect(await query()).toMatchObject({ auditIncomplete: true, today: { outputTokens: 10 } });
      delete recoveryProbe.beforeRead;
      expect((await query()).today.outputTokens).toBe(109);
    });

    it("reads the transcript before applying an orphaned journal on a warm query", async () => {
      writeRows(transcript(first), user, assistant(10));
      vi.spyOn(repository, "listSessionIds").mockReturnValue(repository.listSessionIds({ kind: "all" }));
      expect((await query()).today.outputTokens).toBe(10);
      const journal = turnInflightPath(join(dir, "sessions"), first);
      await writeTurnInflightRecord(journal, { v: 1, startedAt: now.getTime() });
      recoveryProbe.beforeRead = path => {
        if (path !== journal) return;
        delete recoveryProbe.beforeRead;
        writeRows(transcript(first), user, assistant(99));
      };
      expect((await query()).today.outputTokens).toBe(10);
      expect((await query()).today.outputTokens).toBe(99);
    });

    it("keeps warm usage when a file occupies the journal directory", async () => {
      writeRows(transcript(first), user, assistant(10));
      vi.spyOn(repository, "listSessionIds").mockReturnValue(repository.listSessionIds({ kind: "all" }));
      const warm = await query();
      expect(warm.today.outputTokens).toBe(10);
      writeFileSync(join(dir, "sessions", first), "");
      expect(await query()).toStrictEqual(warm);
    });

    it.each([1, 2])("deduplicates with recovered legacy IDs when a checkpoint appears after probe %i", async (probe) => {
      writeRows(transcript(first), assistant(10));
      const [row] = repository.loadSession(first) as { meta: { messageId: string } }[];
      const legacyId = row.meta.messageId;
      writeRows(transcript(second), user, assistant(30, legacyId));
      const older = new Date(2026, 5, 15);
      utimesSync(transcript(second), older, older);
      expect((await query()).today.outputTokens).toBe(10);

      const checkpointDir = join(dir, "sessions", ".checkpoints", first);
      const insert = vi.fn(() => {
        delete recoveryProbe.afterStat;
        delete recoveryProbe.beforeRead;
        mkdirSync(checkpointDir, { recursive: true });
        writeRows(join(checkpointDir, "1.jsonl"), { role: "user", content: "recovered", meta: { messageId: legacyId } });
        writeFileSync(join(dir, "sessions", `${first}.meta.json`), JSON.stringify({ checkpoints: [{
          id: "checkpoint", triggeredAt: now.toISOString(), trigger: "manual", ctxUsageAtTrigger: 0.8,
          summary: null, messageCountAtTrigger: 1, compactNum: 1,
        }] }));
      });
      // Interleave after the directory probe, or at transcript read for an uncached reader.
      let probes = 0;
      recoveryProbe.afterStat = path => { if (path === checkpointDir && ++probes === probe) insert(); };
      recoveryProbe.beforeRead = path => { if (path === transcript(first)) insert(); };
      const during = await query();
      expect(insert).toHaveBeenCalledOnce();
      expect(during.today.outputTokens).toBe(40);
      expect(await query()).toStrictEqual(during);
    });

    it.skipIf(process.platform === "win32")("counts a readable user transcript behind a looping checkpoint path", async () => {
      writeRows(transcript(first), user, assistant(10));
      const warm = await query();
      expect(warm.today.outputTokens).toBe(10);
      symlinkSync(".checkpoints", join(dir, "sessions", ".checkpoints"));
      expect(await query()).toStrictEqual(warm);
    });

    it("returns an empty incomplete summary for an invalid external transcript filename", async () => {
      writeRows(transcript(first), user, assistant(10));
      const warm = await query();
      expect(warm.today.outputTokens).toBe(10);
      writeRows(transcript("!invalid"));
      expect(await query()).toMatchObject({ auditIncomplete: true, today: { totalTokens: 0 }, trend: [] });
      unlinkSync(transcript("!invalid"));
      expect(await query()).toStrictEqual(warm);
    });
  });

  it("rereads usage during a live turn, orphan recovery and checkpoint recovery", async () => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const path = join(dir, "sessions", `${id}.jsonl`);
    const now = new Date(2026, 5, 16, 12);
    const answer = JSON.stringify({ role: "assistant", content: "answer", meta: {
      createdAt: now.getTime(), turnSummary: { freshInputTokens: 100, tokensOut: 10 },
    } });
    writeFileSync(path, `${JSON.stringify({ role: "user", content: "question" })}\n${answer}`);
    const listed = repository.listSessionIds({ kind: "all" });
    vi.spyOn(repository, "listSessionIds").mockReturnValue(listed);
    const query = async () => {
      transcriptReads.length = 0;
      expect((await getUsageSummary(repository, 1, now)).today.outputTokens).toBe(10);
      return transcriptReads.filter(file => file === path).length;
    };
    expect(await query()).toBe(1);
    expect(await query()).toBe(0);
    await repository.beginTurnJournal(id, now.getTime());
    try {
      expect(await query()).toBe(1);
    } finally {
      repository.endTurnJournal(id);
    }
    expect(await query()).toBe(1);
    repository.clearTurnJournal(id);
    expect(await query()).toBe(1);
    expect(await query()).toBe(0);
    writeFileSync(path, answer);
    expect(await query()).toBe(1);
    expect(await query()).toBe(1);
    await repository.saveCheckpointSnapshot(id, 1, [{ role: "user", content: "recovered" }]);
    writeFileSync(join(dir, "sessions", `${id}.meta.json`), JSON.stringify({ checkpoints: [{
      id: "checkpoint", triggeredAt: now.toISOString(), trigger: "manual", ctxUsageAtTrigger: 0.8,
      summary: null, messageCountAtTrigger: 1, compactNum: 1,
    }] }));
    expect(await query()).toBe(1);
    expect(await query()).toBe(1);
    expect(transcriptReads).toContain(join(dir, "sessions", ".checkpoints", id, "1.jsonl"));
  });

  it("refreshes titles, previews and usage on an equal-size rewrite at the same mtime", async () => {
    const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
    const path = join(dir, "sessions", `${sessionId}.jsonl`);
    const now = new Date(2026, 5, 16, 12);
    const stamp = new Date("2026-06-01T12:00:00Z");
    const write = (title: string, reply: string, tokensOut: number) => {
      const rows = [
        { role: "user", content: title },
        { role: "assistant", content: reply, meta: { createdAt: now.getTime(),
          turnSummary: { freshInputTokens: 10, tokensOut } } },
      ];
      writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
      utimesSync(path, stamp, stamp);
    };
    write("First title", "First reply", 40);
    const before = statSync(path, { bigint: true });
    expect(repository.getSessionListEntry(sessionId)).toMatchObject({ title: "First title", preview: "First reply" });
    expect((await getUsageSummary(repository, 1, now)).today.outputTokens).toBe(40);

    // Only the change time tells the two files apart, and Windows can give two quick writes the same one.
    do write("Other title", "Other reply", 90);
    while (statSync(path, { bigint: true }).ctimeNs === before.ctimeNs);
    expect(statSync(path, { bigint: true })).toMatchObject({ mtimeNs: before.mtimeNs, size: before.size });
    const listEntry = repository.getSessionListEntry(sessionId);
    const usage = await getUsageSummary(repository, 1, now);
    expect.soft(listEntry).toMatchObject({ title: "Other title", preview: "Other reply" });
    expect(usage.today.outputTokens).toBe(90);
  });

  it("propagates an unreadable orphaned journal error and leaves the journal intact", async () => {
    const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
    const sessions = join(dir, "sessions");
    writeFileSync(join(sessions, `${sessionId}.jsonl`), JSON.stringify({ role: "user", content: "Saved title" }));
    await repository.beginTurnJournal(sessionId, Date.now());
    repository.endTurnJournal(sessionId);
    const path = turnInflightPath(sessions, sessionId);
    const savedJournal = readFileSync(path, "utf8");
    journalFault.path = path;
    try {
      let thrown: unknown;
      try {
        repository.loadSession(sessionId);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBe(journalFault.error);
    } finally {
      journalFault.path = "";
    }
    expect(readFileSync(path, "utf8")).toBe(savedJournal);
  });

  it.each([
    { outcome: "success", writeFails: false },
    { outcome: "file", writeFails: false },
    { outcome: "directory", writeFails: false },
    { outcome: "file", writeFails: true },
    { outcome: "directory", writeFails: true },
  ] as const)("confirms durability after a failed append with $outcome sync outcome and write failure $writeFails", async ({ outcome, writeFails }) => {
    const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
    const first = { role: "user", content: "Save", meta: { messageId: "row-first" } };
    const second = { role: "assistant", content: "Saved", meta: { messageId: "row-second" } };
    const path = join(dir, "sessions", `${sessionId}.jsonl`);
    const sidecar = turnInflightPath(join(dir, "sessions"), sessionId);
    await repository.saveSession(sessionId, [first]);
    await writeTurnInflightRecord(sidecar, { v: 1, startedAt: 1_000 });
    appendFault.datasync = true;

    await expect(repository.appendSessionProgress(sessionId, [first, second])).rejects.toThrow("append sync failed");
    expect(readFileSync(path, "utf8")).toBe(`${[first, second].map((row) => JSON.stringify(row)).join("\n")}\n`);
    expect(existsSync(sidecar)).toBe(true);
    vi.mocked(syncExistingFile).mockClear();
    if (outcome !== "success") {
      const actual = await vi.importActual<typeof import("../../lib/atomic-file.js")>("../../lib/atomic-file.js");
      vi.mocked(syncExistingFile).mockImplementationOnce(async (filePath) => actual.syncExistingFileSync(filePath, {
        platform: "linux",
        openFile: (filePath) => openSync(filePath, "r+"),
        open: () => -1,
        fsync: (fd) => {
          if (outcome === "file" || fd === -1) throw new Error("durability sync failed");
          fsyncSync(fd);
        },
        close: (fd) => { if (fd !== -1) closeSync(fd); },
      }));
    }

    const content = readFileSync(path, "utf8");
    vi.mocked(writeUtf8FileAtomic).mockClear();
    if (writeFails) {
      vi.mocked(writeUtf8FileAtomic).mockRejectedValueOnce(new Error("atomic write failed"));
    }
    const save = repository.saveSession(sessionId, [first, second]);
    if (writeFails) {
      await expect(save).rejects.toThrow("atomic write failed");
      expect(existsSync(sidecar)).toBe(true);
    } else {
      await expect(save).resolves.toBeUndefined();
      expect(existsSync(sidecar)).toBe(false);
    }
    expect(syncExistingFile).toHaveBeenCalledExactlyOnceWith(path);
    if (outcome === "success") expect(writeUtf8FileAtomic).not.toHaveBeenCalled();
    else expect(writeUtf8FileAtomic).toHaveBeenCalledExactlyOnceWith(path, content, undefined, 7);
    expect(readFileSync(path, "utf8")).toBe(content);
  });

  it("keeps a stripped tool-result stub unchanged across repeated saves and loads", async () => {
    const sessionId = "bbbbbbbb-1111-2222-3333-444444444444";
    // A result stubbed by the in-turn pass sessions used to run: compactedAt, full text still in memory.
    const live = { role: "tool_result", toolUseId: "t1", toolName: "read_file", content: "y".repeat(2_583),
      meta: { compactedAt: "2026-01-01T00:00:00.000Z" } };
    await repository.saveSession(sessionId, [{ role: "user", content: "read it" }, live] as never);
    const first = repository.loadSession(sessionId)?.[1] as { content?: string } | undefined;
    expect(first?.content).toContain("origLen=2583");
    // The stub names the result and how to read it back; the text stays recoverable after the reload.
    expect(first?.content).toContain('toolUseId="t1"');
    expect(first?.content).toContain("read_tool_result_chunk");
    expect(repository.loadToolResultArtifact(sessionId, "t1")?.content).toBe(live.content);
    // Resume, then save again: the stub must not be rebuilt from its own length.
    await repository.saveSession(sessionId, repository.loadSession(sessionId) ?? []);
    expect(repository.loadSession(sessionId)?.[1]).toEqual(first);
    await repository.saveSession(sessionId, repository.loadSession(sessionId) ?? []);
    expect(repository.loadSession(sessionId)?.[1]).toEqual(first);
    expect(repository.loadToolResultArtifact(sessionId, "t1")?.content).toBe(live.content);
  });

  it("keeps a stub saved before stubs named their result byte-for-byte", async () => {
    const sessionId = "bbbbbbbb-1111-2222-3333-555555555555";
    const legacy = { role: "tool_result", toolUseId: "t1", toolName: "read_file",
      content: "[tool_result stripped: tool=read_file, origLen=2583]", meta: { compactedAt: "2026-01-01T00:00:00.000Z", serializedStub: true } };
    await repository.saveSession(sessionId, [{ role: "user", content: "read it" }, legacy] as never);
    const first = repository.loadSession(sessionId)?.[1] as { content?: string } | undefined;
    expect(first?.content).toBe(legacy.content);
    await repository.saveSession(sessionId, repository.loadSession(sessionId) ?? []);
    expect(repository.loadSession(sessionId)?.[1]).toEqual(first);
  });

  it("retries directory durability after a rename committed but its directory sync failed", async () => {
    const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
    const messages = [{ role: "user", content: "Save" }];
    const path = join(dir, "sessions", `${sessionId}.jsonl`);
    const sidecar = turnInflightPath(join(dir, "sessions"), sessionId);
    await writeTurnInflightRecord(sidecar, { v: 1, startedAt: 1_000 });
    const writeWithDirectorySyncRuntime = writeUtf8FileAtomicSync as unknown as (
      filePath: string, content: string, mode: number | undefined,
      runtime: NonNullable<Parameters<typeof syncExistingFileSync>[1]>,
    ) => void;
    expect(() => writeWithDirectorySyncRuntime(path, `${JSON.stringify(messages[0])}\n`, undefined, {
      platform: "linux", open: () => -1,
      fsync: () => { throw new Error("directory sync failed"); },
      close: () => undefined,
    })).toThrow("parent directory sync failed");
    const before = statSync(path, { bigint: true });
    const directorySync = vi.fn();
    const actual = await vi.importActual<typeof import("../../lib/atomic-file.js")>("../../lib/atomic-file.js");
    vi.mocked(syncExistingFile).mockImplementationOnce(async (filePath) => actual.syncExistingFileSync(filePath, {
      platform: "linux", openFile: (filePath) => openSync(filePath, "r+"),
      open: () => -1,
      fsync: (fd) => { if (fd === -1) directorySync(); else fsyncSync(fd); },
      close: (fd) => { if (fd !== -1) closeSync(fd); },
    }));

    await repository.saveSession(sessionId, messages);

    expect(directorySync).toHaveBeenCalledTimes(1);
    expect(existsSync(sidecar)).toBe(false);
    expect(statSync(path, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
  });

  it("preserves transcript mtime for identical saves and refreshes the append prefix", async () => {
    const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
    const first = { role: "user", content: "안녕하세요", meta: { messageId: "row-first" } };
    const second = { role: "assistant", content: "Saved", meta: { messageId: "row-second" } };
    const path = join(dir, "sessions", `${sessionId}.jsonl`);
    await repository.saveSession(sessionId, [first]);
    const earlier = new Date("2020-01-01T00:00:00Z");
    utimesSync(path, earlier, earlier);
    const before = statSync(path);

    await repository.saveSession(sessionId, [first]);

    expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
    expect(await repository.appendSessionProgress(sessionId, [first, second])).toBe("appended");
    expect(repository.loadSession(sessionId)).toEqual([first, second]);
  });

  it("rewrites changed bytes even when the transcript size is unchanged", async () => {
    const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
    const first = { role: "user", content: "before" };
    const changed = { ...first, content: "after!" };
    const path = join(dir, "sessions", `${sessionId}.jsonl`);
    await repository.saveSession(sessionId, [first]);
    const earlier = new Date("2020-01-01T00:00:00Z");
    utimesSync(path, earlier, earlier);
    const before = statSync(path);

    await repository.saveSession(sessionId, [changed]);

    expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify(changed)}\n`);
    expect(statSync(path).size).toBe(before.size);
    expect(statSync(path).mtimeMs).toBeGreaterThan(before.mtimeMs);
  });

  it("replaces invalid on-disk bytes rather than comparing decoded text", async () => {
    const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
    const messages = [{ role: "user", content: "\uFFFD" }];
    const path = join(dir, "sessions", `${sessionId}.jsonl`);
    await repository.saveSession(sessionId, messages);
    const expected = readFileSync(path);
    writeFileSync(path, Buffer.concat([
      Buffer.from('{"role":"user","content":"'), Buffer.from([0xff]), Buffer.from('"}\n'),
    ]));

    await repository.saveSession(sessionId, messages);

    expect(readFileSync(path)).toEqual(expected);
  });

  describe("conversation deletion with undo history", () => {
    withSourceHostResources();
    beforeEach(() => { vi.stubEnv("AVE_HOME", dir); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it.each(["metadata removal", "marker sync", "ledger cleanup"])("retains originals when %s fails and finishes on retry", async phase => {
      const id = "aaaaaaaa-1111-2222-3333-444444444444";
      const source = join(dir, "edited.txt");
      writeFileSync(source, "original");
      await createCodeCheckpointTurn(() => id)("turn", createCodeCheckpointEdit(() => source));
      const ledger = join(dir, "code-checkpoints", "turns.json");
      const before = readFileSync(ledger, "utf8");
      const image = join(dir, "code-checkpoints", JSON.parse(before).turns[0].changes[0].before);
      const original = readFileSync(image);
      const transcript = join(dir, "sessions", `${id}.jsonl`);
      const marker = join(dir, "sessions", `.${id}.deleted`);
      const metadata = join(dir, "sessions", `${id}.meta.json`);
      const body = `${JSON.stringify({ role: "user", content: "preserve" })}\n`;
      writeFileSync(transcript, body);
      const cleanup = vi.spyOn(undo, "deleteCodeCheckpoints");
      try {
        if (phase === "metadata removal") mkdirSync(metadata);
        if (phase === "marker sync") {
          recoveryProbe.beforeOpen = path => {
            if (path === marker && !existsSync(transcript)) {
              delete recoveryProbe.beforeOpen;
              throw new Error("marker sync");
            }
            return undefined;
          };
        }
        if (phase === "ledger cleanup") cleanup.mockRejectedValueOnce(new Error("ledger cleanup"));
        await expect(repository.deleteSession(id)).rejects.toThrow(phase === "metadata removal" ? undefined : phase);
        expect.soft(readFileSync(ledger, "utf8")).toBe(before);
        expect(readFileSync(image)).toEqual(original);
        expect(cleanup).toHaveBeenCalledTimes(phase === "ledger cleanup" ? 1 : 0);
        if (phase === "metadata removal") {
          expect(readFileSync(transcript, "utf8")).toBe(body);
          expect(existsSync(marker)).toBe(false);
          await cleanupTmpDir(metadata);
          await repository.deleteSession(id);
        } else {
          expect(repository.wasSessionDeleted(id)).toBe(true);
          const restarted = new SessionRepository({ aveDir: dir });
          try { await expect(restarted.recoverSessionDeletion(id)).resolves.toBe(true); }
          finally { restarted.closeSearchIndex(); }
        }
        expect(existsSync(transcript)).toBe(false);
        expect(existsSync(image)).toBe(false);
        expect(JSON.parse(readFileSync(ledger, "utf8")).turns).toEqual([]);
      } finally { cleanup.mockRestore(); }
    });
  });

  it("round trips transcript progress and metadata through disk, lists and deletes the session", async () => {
    const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
    const first = { role: "user", content: "Remember this conversation", meta: { messageId: "row-first" } };
    const second = { role: "assistant", content: "Conversation saved", meta: { messageId: "row-second" } };
    await repository.saveSession(sessionId, [first]);
    await repository.appendSessionProgress(sessionId, [first, second]);
    await repository.saveSessionMetadata(sessionId, { sessionKind: "main", title: "Saved conversation" });

    expect(readFileSync(join(dir, "sessions", `${sessionId}.jsonl`), "utf-8"))
      .toBe(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
    const reopened = new SessionRepository({ aveDir: dir });
    expect(reopened.loadSession(sessionId)).toEqual([first, second]);
    expect(metadataIfReadable(reopened.readSessionMetadataStrict(sessionId))).toMatchObject({ sessionKind: "main", title: "Saved conversation" });
    expect(reopened.listSessions()).toMatchObject([{ id: sessionId, title: "Saved conversation" }]);

    await reopened.deleteSession(sessionId);
    expect(repository.loadSession(sessionId)).toBeNull();
    expect(metadataIfReadable(repository.readSessionMetadataStrict(sessionId))).toBeNull();
    expect(repository.listSessions()).toEqual([]);
    reopened.closeSearchIndex();
  });
});
