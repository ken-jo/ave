/** Persist each run independently and append without overwriting earlier runs; fresh readers must recover all events. */
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import * as homeTrust from "../../shared/ave-home-trust.js";
import { movedStamps, otherFiles } from "../../__tests__/support/moved-file.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import * as featureStorage from "../../main/storage/feature-namespace.js";
import { appendActivity, readActivity } from "../activity-log.js";
import { createDirStorage } from "../storage.js";
import {
  createRunTranscript,
  readRunTranscript,
  runTranscriptPath,
} from "../run-transcript.js";
import { memTranscriptStorage } from "./board-test-fixtures.js";

const NOW = Date.parse("2026-06-16T00:00:00.000Z");

describe.each(["activity", "transcript"])("on-disk %s log", kind => {
  function logAt(dir: string) {
    const storage = createDirStorage(dir);
    const run = createRunTranscript(storage, 1, "run-A", () => NOW);
    return kind === "activity" ? {
      path: join(dir, "activity.jsonl"),
      append: (title: string) => appendActivity(storage, { kind: "created", itemId: 1, title }),
      entries: async () => (await readActivity(storage)).map(row => row.title),
    } : {
      path: join(dir, runTranscriptPath(1, "run-A")),
      append: (text: string) => run.append({ phase: "done", kind: "output", text }),
      entries: async () => (await readRunTranscript(storage, 1, "run-A")).map(row => row.text),
    };
  }

  it.each(["EACCES", "EMFILE"])(
    "rejects an inaccessible history (%s) and rereads it on retry", async (code) => {
      const dir = mkdtempSync(join(tmpdir(), "ave-board-log-"));
      try {
        const log = logAt(dir);
        await log.append("first");
        const original = readFileSync(log.path);
        const denied = Object.assign(new Error("locked"), { code });
        const spy = vi.spyOn(homeTrust, "readAveHomeInputSync").mockImplementationOnce(() => { throw denied; });
        try {
          await expect.soft(log.append("blocked")).rejects.toBe(denied);
          expect(readFileSync(log.path)).toEqual(original);
        } finally {
          spy.mockRestore();
        }
        await log.append("second");
        expect(await log.entries()).toEqual(["first", "second"]);
      } finally {
        await cleanupTmpDir(dir);
      }
    },
  );

  it("preserves torn bytes once and separates later records from the partial line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-board-log-"));
    try {
      const log = logAt(dir);
      await log.append("first");
      const torn = Buffer.concat([readFileSync(log.path), Buffer.from('{"text":"partial'), Buffer.from([0xe2, 0x82])]);
      writeFileSync(log.path, torn);
      const copies = () => readdirSync(dirname(log.path)).filter(name => name.endsWith(".bak"));
      expect(await log.entries()).toEqual(["first"]);
      expect(copies()).toEqual([]);
      await log.append("second");
      await logAt(dir).append("third");
      expect(await log.entries()).toEqual(["first", "second", "third"]);
      expect(copies()).toHaveLength(1);
      expect(readFileSync(`${log.path}.damaged.bak`)).toEqual(torn);
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("refuses a failed backup and retries without dropping a complete unterminated record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-board-log-"));
    try {
      const log = logAt(dir);
      await log.append("first");
      const record = readFileSync(log.path, "utf8").trimEnd();
      const damaged = `not JSON\n${record}`;
      writeFileSync(log.path, damaged);
      const failure = Object.assign(new Error("no space"), { code: "ENOSPC" });
      const backup = vi.spyOn(featureStorage, "preserveDamagedFile").mockRejectedValueOnce(failure);
      try {
        await expect(log.append("blocked")).rejects.toBe(failure);
        expect(readFileSync(log.path, "utf8")).toBe(damaged);
      } finally {
        backup.mockRestore();
      }
      await log.append("retry");
      expect(await log.entries()).toEqual(["first", "retry"]);
      expect(readFileSync(`${log.path}.damaged.bak`, "utf8")).toBe(damaged);
    } finally {
      await cleanupTmpDir(dir);
    }
  });
});

it.each([...movedStamps.map(row => [...row, true] as const), ...otherFiles.map(row => [...row, false] as const)])(
  "adds to the log only while it is the file it read: %s", async (_name, change, appends) => {
    const dir = mkdtempSync(join(tmpdir(), "ave-board-log-"));
    try {
      const storage = createDirStorage(dir);
      await appendActivity(storage, { kind: "created", title: "가" });
      const path = join(dir, "activity.jsonl");
      let found = "";
      const append = appendActivity(storage, { kind: "updated", title: "next" }, () => {
        change(path);
        found = readFileSync(path, "utf8");
        return true;
      });
      if (appends) await append;
      else await expect(append).rejects.toThrow();
      const now = readFileSync(path, "utf8");
      expect(now.startsWith(found)).toBe(true);
      expect(now === found).toBe(!appends);
    } finally {
      await cleanupTmpDir(dir);
    }
  });

it("still adds to a log that outgrew the limit for protected files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ave-board-log-"));
  try {
    const path = join(dir, "activity.jsonl");
    const long = `${JSON.stringify({ kind: "created", title: "x".repeat(homeTrust.AVE_HOME_INPUT_MAX_BYTES) })}\n`;
    writeFileSync(path, long);
    await appendActivity(createDirStorage(dir), { kind: "updated", title: "next" });
    const now = readFileSync(path, "utf8");
    expect(now.startsWith(long)).toBe(true);
    expect(now.slice(long.length)).toContain("next");
  } finally {
    await cleanupTmpDir(dir);
  }
});

it("refuses to publish a stale activity record over a changed file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ave-board-log-"));
  try {
    const storage = createDirStorage(dir);
    await appendActivity(storage, { kind: "created", title: "first" });
    const path = join(dir, "activity.jsonl");
    const replacement = '{"kind":"updated","title":"external"}\n';
    await expect(appendActivity(storage, { kind: "updated", title: "stale" }, () => {
      writeFileSync(path, replacement);
      return true;
    })).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe(replacement);
  } finally {
    await cleanupTmpDir(dir);
  }
});

describe("run-transcript", () => {
  it("accumulates appended events into one JSONL file", async () => {
    const storage = memTranscriptStorage();
    const t = createRunTranscript(storage, 1, "run-A", () => NOW);

    await t.append({ phase: "planning", kind: "turn", turn: 1, text: "investigating" });
    await t.append({ phase: "awaiting_approval", kind: "plan", text: "the plan" });
    await t.append({ phase: "executing", kind: "turn", turn: 1, text: "doing work" });
    await t.append({ phase: "done", kind: "output", text: "the result" });

    const events = await readRunTranscript(storage, 1, "run-A");
    expect(events).toHaveLength(4);
    expect(events.map((e) => e.kind)).toEqual(["turn", "plan", "turn", "output"]);
    expect(events[1]).toMatchObject({ kind: "plan", text: "the plan" });
    expect(events[0].ts).toBe(new Date(NOW).toISOString());
  });

  it("survives a restart — a fresh reader sees all prior appends", async () => {
    const storage = memTranscriptStorage();
    await createRunTranscript(storage, 7, "run-X", () => NOW).append({
      phase: "planning",
      kind: "turn",
      turn: 1,
      text: "before restart",
    });

    const after = await readRunTranscript(storage, 7, "run-X");
    expect(after).toHaveLength(1);
    expect(after[0].text).toBe("before restart");
  });

  it("keeps re-runs in separate files (prior run never overwritten)", async () => {
    const storage = memTranscriptStorage();
    await createRunTranscript(storage, 1, "run-1", () => NOW).append({ phase: "done", kind: "output", text: "first" });
    await createRunTranscript(storage, 1, "run-2", () => NOW).append({ phase: "done", kind: "output", text: "second" });

    expect(storage.files[runTranscriptPath(1, "run-1")]).toContain("first");
    expect(storage.files[runTranscriptPath(1, "run-2")]).toContain("second");
    expect((await readRunTranscript(storage, 1, "run-1"))[0].text).toBe("first");
    expect((await readRunTranscript(storage, 1, "run-2"))[0].text).toBe("second");
  });

  it("rejects a traversal-bearing runId (path-escape guard)", async () => {
    const storage = memTranscriptStorage();
    storage.files["../secret.jsonl"] = JSON.stringify({ ts: "x", phase: "done", kind: "output", text: "leak" }) + "\n";
    expect(await readRunTranscript(storage, 1, "../../secret")).toEqual([]);
    expect(await readRunTranscript(storage, 1, "..")).toEqual([]);
  });

  it("returns [] for a missing transcript and skips a torn final line", async () => {
    const storage = memTranscriptStorage();
    expect(await readRunTranscript(storage, 99, "nope")).toEqual([]);

    storage.files[runTranscriptPath(1, "torn")] =
      JSON.stringify({ ts: "x", phase: "done", kind: "output", text: "ok" }) + "\n{ partial";
    const events = await readRunTranscript(storage, 1, "torn");
    expect(events).toHaveLength(1);
    expect(events[0].text).toBe("ok");
  });
});
