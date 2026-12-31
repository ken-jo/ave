import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import fsPromises from "node:fs/promises";
import { createHash } from "node:crypto";
import * as windows from "../../main/windows-paths/query-core.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { bindWindowsSessionWrite, setAveHomeConfigurationOwner } from "../../shared/ave-home-configuration-access.js";
import { _resetAveHomePrivacyForTest, ensureAveHomePrivate, requireAveHomeEffectSeal, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { sleep } from "../../shared/abortable-deadline.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRepository } from "../session-repository.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";
import { stageArchiveLink } from "../session-archive-recovery.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { assertBoundAtomicWrite, syncExistingFile, type syncExistingFileSync, writeUtf8FileAtomic, writeUtf8FileAtomicSync } from "../../lib/atomic-file.js";
import { windowsHandleMetadata } from "../../shared/verified-file-identity.js";
import { appendObservers, turnInflightPath, writeTurnInflightRecord } from "../session-turn-journal.js";

withSourceHostResources();

const appendFault = vi.hoisted(() => ({ datasync: false }));
vi.mock("../../shared/abortable-deadline.js", async (original) => {
  const actual = await original<typeof import("../../shared/abortable-deadline.js")>();
  return { ...actual, sleep: vi.fn(actual.sleep) };
});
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
  return { ...actual, syncExistingFile: vi.fn(actual.syncExistingFile), writeUtf8FileAtomic: vi.fn(actual.writeUtf8FileAtomic) };
});

describe("SessionRepository", () => {
  let temp: string;
  let dir: string;
  let repository: SessionRepository;

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), "ave-session-repository-"));
    dir = temp;
    repository = new WindowsSessionRepository({ aveDir: dir });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(sleep).mockReset();
    appendFault.datasync = false;
    vi.mocked(syncExistingFile).mockReset();
    vi.mocked(writeUtf8FileAtomic).mockReset();
    const actual = await vi.importActual<typeof import("../../lib/atomic-file.js")>("../../lib/atomic-file.js");
    vi.mocked(syncExistingFile).mockImplementation(actual.syncExistingFile);
    vi.mocked(writeUtf8FileAtomic).mockImplementation(actual.writeUtf8FileAtomic);
    repository.closeSearchIndex();
    await cleanupTmpDir(temp);
  });

  describe("profile-owned transcripts", () => {
    const id = "sub-agent-aaaaaaaa-1111-2222-3333-444444444444";
    const first = { role: "user", content: "안녕\n🙂", meta: { messageId: "first" } };
    const second = { role: "assistant", content: "reply", meta: { messageId: "second" } };
    let target: string;
    let core: windows.WindowsQueryCore;

    beforeEach(() => {
      repository.closeSearchIndex();
      setFixtureOwner(temp);
      dir = join(temp, ".ave");
      vi.stubEnv("AVE_HOME", dir);
      const privacy = ensureAveHomePrivate(dir);
      expect(privacy.enforcement).toBe("win32-dacl");
      setAveHomePrivacyAtBoot(privacy);
      requireAveHomeEffectSeal();
      setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
      repository = new WindowsSessionRepository({ aveDir: dir });
      target = join(dir, "sessions", `${id}.jsonl`);
      core = new windows.WindowsQueryCore("unused", "", dir);
      vi.spyOn(core, "ownsProfile", "get").mockReturnValue(true);
      vi.spyOn(windows, "windowsQueryCore").mockReturnValue(core);
    });

    afterEach(() => {
      setAveHomeConfigurationOwner(undefined);
      _resetAveHomePrivacyForTest();
      vi.unstubAllEnvs();
    });

    it.runIf(process.platform === "win32")("passes only search text and scope to the active owner and preserves UTF-16 excerpt boundaries", async () => {
      const read = vi.spyOn(core, "searchSessions").mockResolvedValue(JSON.stringify({
        hits: [{ sessionId: id, timestamp: "2026-12-30", title: "", sessionKind: "subagent", matchedMessage: [0xdc00, 37, 95] }],
        gaps: [],
      }));
      const hits = await repository.searchSessionsIncludingHistory(" %_ ", { kind: "subagent", projectRoot: "P", includeUnscoped: true });
      expect(read).toHaveBeenCalledTimes(1);
      expect(JSON.parse(read.mock.calls[0]?.[0] ?? "null")).toEqual({ query: "%_", kind: "subagent", projectRoot: "P", includeUnscoped: true });
      expect(hits).toEqual([{ sessionId: id, sessionKind: "subagent", timestamp: "2026-12-30", matchedMessage: "\udc00%_" }]);
      expect(existsSync(join(dir, "search", "index.db"))).toBe(false);
    });

    it.runIf(process.platform === "win32")("refuses malformed or declined reads without opening another index or treating a refusal as zero hits", async () => {
      const hit = { sessionId: id, timestamp: "2026-12-30", title: "", sessionKind: "main", matchedMessage: "abc" };
      const read = vi.spyOn(core, "searchSessions");
      const cases = [
        "null", '{"hits":[],"gaps":[],"gaps":[]}', JSON.stringify({ hits: [], gaps: ["../outside"] }),
        JSON.stringify({ hits: Array(51).fill(hit), gaps: [] }),
        JSON.stringify({ hits: [{ ...hit, sessionKind: "routine" }], gaps: [] }),
        JSON.stringify({ hits: [{ ...hit, matchedMessage: [1] }], gaps: [] }),
      ];
      for (const reply of cases) {
        read.mockResolvedValueOnce(reply);
        expect(await repository.searchSessionsIncludingHistory("abc")).toEqual({ unanswered: "unavailable" });
      }
      expect(await repository.searchSessionsIncludingHistory("x".repeat(65536))).toEqual({ unanswered: "unavailable" });
      expect(read).toHaveBeenCalledTimes(cases.length);
      expect(repository.searchSessions("abc")).toEqual([]);
      expect(existsSync(join(dir, "search", "index.db"))).toBe(false);
    });

    it.runIf(process.platform === "win32")("discards a result on abort or profile loss and refuses subsequent reads", async () => {
      const abort = new AbortController();
      const read = vi.spyOn(core, "searchSessions").mockResolvedValue('{"hits":[],"gaps":[]}');
      const pending = repository.searchSessionsIncludingHistory("abc", {}, abort.signal);
      abort.abort();
      expect(await pending).toEqual({ unanswered: "busy" });
      const stale = repository.searchSessionsIncludingHistory("abc");
      setAveHomeConfigurationOwner(undefined);
      expect(await stale).toEqual({ unanswered: "busy" });
      expect(await repository.searchSessionsIncludingHistory("abc")).toEqual({ unanswered: "unavailable" });
      expect(read).toHaveBeenCalledTimes(2);
      expect(existsSync(join(dir, "search", "index.db"))).toBe(false);
    });

    it.runIf(process.platform === "win32")("pins a newly created journal folder on retry and never adopts another journal", async () => {
      writeFileSync(target, `${JSON.stringify(first)}\n`);
      const folder = join(dir, "sessions", id);
      const path = turnInflightPath(join(dir, "sessions"), id);
      const partial = { messageId: "p", content: "진행", updatedAt: 22 };
      let attempts = 0;
      const replace = vi.spyOn(core, "replaceConfiguration").mockImplementation(async (message, grant, _signal, _deadline, check) => {
        check?.();
        const [kind, , , , session, folderId, fileId, size, hash, body] = message.split("\n");
        expect(kind).toBe("journal-v1");
        expect(session).toBe(id);
        expect(size).toBe(String(Buffer.byteLength(body)));
        expect(hash).toBe(createHash("sha256").update(body).digest("base64"));
        attempts++;
        if (attempts === 1) {
          expect(folderId).toBe("");
          mkdirSync(folder);
          grant();
          return "B";
        }
        expect(folderId).toBeTruthy();
        if (attempts === 2) expect(fileId).toBe("");
        else expect(fileId).toBeTruthy();
        grant();
        writeFileSync(path, body);
        return "C";
      });
      await repository.beginTurnJournal(id, 10);
      await repository.writeTurnPartial(id, 10, partial);
      const saved = readFileSync(path, "utf8");
      expect(JSON.parse(saved)).toEqual({ v: 1, startedAt: 10, partial });
      const settle = vi.spyOn(core, "settleJournal").mockResolvedValue("retained");
      await repository.clearTurnJournal(id);
      expect(settle).not.toHaveBeenCalled();
      repository.endTurnJournal(id);
      await repository.clearTurnJournal(id);
      expect(settle.mock.calls[0]?.[0].split("\n")).toHaveLength(8);
      await expect(repository.beginTurnJournal(id, 11)).rejects.toThrow("needs recovery");
      expect(replace).toHaveBeenCalledTimes(3);
      expect(readFileSync(path, "utf8")).toBe(saved);
    });

    it.runIf(process.platform === "win32").each(["absent", "replaced", "lost"])("keeps a journal after %s retirement evidence", async mode => {
      const path = turnInflightPath(join(dir, "sessions"), id);
      writeFileSync(target, `${JSON.stringify(first)}\n`);
      if (mode !== "absent") await writeTurnInflightRecord(path, { v: 1, startedAt: 11 });
      const settle = vi.spyOn(core, "settleJournal").mockImplementation(async (_message, check) => {
        check();
        if (mode === "lost") throw new Error("lost");
        return "retained";
      });
      const replace = vi.spyOn(core, "replaceConfiguration");
      vi.mocked(syncExistingFile).mockImplementationOnce(async () => {
        if (mode !== "lost") await writeTurnInflightRecord(path, { v: 1, startedAt: 12 });
      });
      await repository.saveSession(id, [first]);
      expect(settle).toHaveBeenCalledTimes(mode === "absent" ? 0 : 1);
      expect(replace).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(path, "utf8")).startedAt).toBe(mode === "lost" ? 11 : 12);
    });

    it.runIf(process.platform === "win32")("keeps JSONL bytes, avoids identical rewrites and preserves the durable append prefix", async () => {
      let writes = 0;
      const replace = vi.spyOn(core, "replaceConfiguration").mockImplementation(async (message, grant, signal, deadline, beforePrepare, _stream, receipt) => {
        expect(signal.aborted).toBe(false);
        expect(deadline).toBeGreaterThan(performance.now());
        if (!beforePrepare) throw new Error("Missing preflight");
        beforePrepare();
        if (message.startsWith("append-v1\n")) {
          const [, , , , session, , size, count, hash, ...rows] = message.split("\n");
          const body = rows.join("\n");
          expect(session).toBe(id);
          expect(size).toBe(String(statSync(target).size));
          expect(count).toBe(String(Buffer.byteLength(body)));
          expect(hash).toBe(createHash("sha256").update(body).digest("base64"));
          grant();
          appendFileSync(target, body);
          const stamp = windowsHandleMetadata(target, true);
          if (!stamp || !receipt) throw new Error("Missing append receipt");
          receipt(`${stamp.volumeSerial}:${stamp.fileId}:${stamp.changeTime}\n${stamp.size}\n0`);
          return "C";
        }
        const [kind, sid, root, directory, leaf, previous, length, hash, ...rows] = message.split("\n");
        const body = rows.join("\n");
        expect(kind).toBe("session-v1");
        expect(sid).toMatch(/^S-1-/u);
        const key = /^0x[\da-f]{16}:0x[\da-f]{32}$/u;
        expect(root).toMatch(key);
        expect(directory).toMatch(key);
        expect(leaf).toBe(id);
        if (writes > 0) expect(previous).toMatch(/^0x[\da-f]{16}:0x[\da-f]{32}:0x[\da-f]{16}$/u);
        else expect(previous).toBe("");
        expect(length).toBe(String(Buffer.byteLength(body)));
        expect(hash).toBe(createHash("sha256").update(body).digest("base64"));
        grant();
        writes++;
        writeFileSync(target, body);
        return "C";
      });
      await repository.saveSession(id, [first]);
      await repository.saveSession(id, [first]);
      expect(replace).toHaveBeenCalledOnce();
      vi.stubEnv("AVE_TRANSCRIPT_INDEX", "1");
      const observe = vi.fn();
      appendObservers().set(target, observe);
      try {
        expect(await repository.appendSessionProgress(id, [first, second])).toBe("appended");
        expect(observe).toHaveBeenCalledOnce();
        const receipt = observe.mock.calls[0][0];
        expect(receipt.hash).toBe(createHash("sha256").update(`${JSON.stringify(second)}\n`).digest("hex"));
        expect(receipt.before.ino).toBe(receipt.after.ino);
        expect(receipt.after.size).toBe(statSync(target, { bigint: true }).size);
      } finally { appendObservers().delete(target); }
      expect(readFileSync(target, "utf8")).toBe(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
      expect(await repository.appendSessionProgress(id, [second])).toBe("rewritten");
      expect(repository.loadSession(id)).toEqual([second]);
      expect(replace).toHaveBeenCalledTimes(3);
      expect(replace.mock.calls[1]?.[1]).toThrow();
      expect(replace.mock.calls[1]?.[4]).toThrow();
    });

    it.runIf(process.platform === "win32").each(["missing", "invalid", "receipt before grant", "lost", "revoked", "busy"])(
      "never replays an append with a %s receipt", async phase => {
        vi.spyOn(windows, "windowsQueryCore").mockReturnValue(undefined);
        await repository.saveSession(id, [first]);
        vi.mocked(windows.windowsQueryCore).mockReturnValue(core);
        const replace = vi.spyOn(core, "replaceConfiguration").mockImplementation(async (message, grant, _signal, _deadline, check, _stream, receipt) => {
          if (!message.startsWith("append-v1\n") || !receipt) throw new Error("Unexpected replacement");
          check?.();
          if (phase === "receipt before grant") receipt("x");
          if (phase === "revoked") setAveHomeConfigurationOwner(undefined);
          grant();
          if (phase === "lost") throw Object.assign(new Error("lost reply"), { code: "EBUSY" });
          if (phase === "busy") return "B";
          if (phase === "invalid") receipt("bad");
          return "C";
        });
        const save = repository.appendSessionProgress(id, [first, second]);
        if (phase === "revoked" || phase === "receipt before grant") await expect(save).rejects.toThrow();
        else await expect(save).rejects.toMatchObject({ code: "AVE_RENAME_UNCONFIRMED" });
        expect(replace).toHaveBeenCalledOnce();
        expect(readFileSync(target, "utf8")).toBe(`${JSON.stringify(first)}\n`);
      },
    );

    it.runIf(process.platform === "win32")("binds only the verified checkpoint pair during resume and preserves the archived bytes", async () => {
      const archive = join(dir, "sessions", ".checkpoints", id, "3.jsonl");
      const original = `${[first, second, { ...first, content: "recent", meta: { messageId: "recent" } }]
        .map(row => JSON.stringify(row)).join("\n")}\n`;
      writeFileSync(target, original);
      vi.spyOn(repository, "isLargeSession").mockImplementation(() => statSync(target).size === Buffer.byteLength(original));
      const replace = vi.spyOn(core, "replaceConfiguration").mockImplementation(async (message, grant, _signal, _deadline, beforePrepare) => {
        beforePrepare?.();
        const [, , , , leaf, previous, , , ...rows] = message.split("\n");
        expect(leaf).toBe(id);
        expect(previous).toMatch(/^0x[\da-f]{16}:0x[\da-f]{32}:0x[\da-f]{16}@3$/u);
        expect(statSync(target).nlink).toBe(2);
        expect(statSync(archive, { bigint: true }).ino).toBe(statSync(target, { bigint: true }).ino);
        const stage = `${target}.stage`;
        writeFileSync(stage, rows.join("\n"));
        grant();
        renameSync(stage, target);
        return "C";
      });
      const source = repository.largeResumeSource(id);
      if (!source) throw new Error("Expected a paged source");
      const { replay, count, commit } = await source(new AbortController().signal);
      const rows: unknown[] = [];
      await replay(row => rows.push(row));
      const summary = { role: "user", content: "summary", meta: { messageId: "summary", compactBoundary: true, compactNum: 3 } };
      await commit([summary, ...rows.slice(2)], {
        id: "test", compactNum: 3, trigger: "auto-compact", triggeredAt: new Date().toISOString(),
        messageCountAtTrigger: count, ctxUsageAtTrigger: 0.9, summary: "summary",
      });
      expect(replace).toHaveBeenCalledOnce();
      expect(readFileSync(archive, "utf8")).toBe(original);
      expect(statSync(archive).nlink).toBe(1);
      expect(readFileSync(target, "utf8")).toContain("summary");
    });

    it.runIf(process.platform === "win32")("rejects ungranted links and rechecks the pair before an oversized replacement", async () => {
      const folder = join(dir, "sessions", ".checkpoints", id);
      mkdirSync(folder, { recursive: true });
      const archive = join(folder, "3.jsonl");
      writeFileSync(target, `${JSON.stringify(first)}\n`);
      linkSync(target, archive);
      const replace = vi.spyOn(core, "replaceConfiguration");
      await expect(repository.saveSession(id, [second])).rejects.toThrow("Unverified session transcript");
      const bind = () => bindWindowsSessionWrite(dir, id, target, () => {}, 3);
      const bound = bind();
      if (!bound) throw new Error("Expected a bound transcript");
      renameSync(archive, join(folder, "4.jsonl"));
      writeFileSync(archive, readFileSync(target));
      expect(bind).toThrow("Unverified archive pair");
      expect(() => bound.replace(`${"x".repeat(1024 * 1024)}\n`)).toThrow();
      expect(replace).not.toHaveBeenCalled();
    });

    it.runIf(process.platform === "win32").each(["lost lock", "changed file", "same size"])("preserves the journal after %s during sync", async change => {
      const replace = vi.spyOn(core, "replaceConfiguration");
      const previous = `${JSON.stringify(first)}\n`;
      const concurrent = change === "same size" ? previous.replace("first", "other") : `${JSON.stringify(second)}\n`;
      writeFileSync(target, previous);
      const journal = turnInflightPath(join(dir, "sessions"), id);
      await writeTurnInflightRecord(journal, { v: 1, startedAt: 1 });
      vi.mocked(syncExistingFile).mockImplementationOnce(async () => {
        if (change === "lost lock") setAveHomeConfigurationOwner(undefined);
        else writeFileSync(target, concurrent);
      });
      await expect(repository.saveSession(id, [first])).rejects.toThrow();
      expect(replace).not.toHaveBeenCalled();
      expect(readFileSync(target, "utf8")).toBe(change === "lost lock" ? previous : concurrent);
      expect(existsSync(journal)).toBe(true);
    });

    it.runIf(process.platform === "win32").each(["queued", "prepared", "missing owner", "lost", "ungranted"])("never replays a %s operation", async phase => {
      if (phase === "missing owner") vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
      const replace = vi.spyOn(core, "replaceConfiguration").mockImplementation(async (_message, grant, _signal, _deadline, beforePrepare) => {
        if (phase === "queued") setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
        beforePrepare?.();
        if (phase === "prepared") setAveHomeConfigurationOwner(undefined);
        if (phase === "ungranted") return "C";
        grant();
        throw Object.assign(new Error("lost"), { code: "EBUSY" });
      });
      const previous = `${JSON.stringify(first)}\n`;
      writeFileSync(target, previous);
      const journal = turnInflightPath(join(dir, "sessions"), id);
      await writeTurnInflightRecord(journal, { v: 1, startedAt: 1 });
      const pending = repository.saveSession(id, [second]);
      if (phase === "lost") await expect(pending).rejects.toMatchObject({ code: "AVE_RENAME_UNCONFIRMED" });
      else await expect(pending).rejects.toThrow();
      expect(replace).toHaveBeenCalledTimes(phase === "missing owner" ? 0 : 1);
      expect(readFileSync(target, "utf8")).toBe(previous);
      expect(existsSync(journal)).toBe(true);
    });
  });

  it.runIf(process.platform === "win32").each([6, 7])("bounds transcript publication after %i transient rename failures", async (failures) => {
    const id = "aaaaaaaa-1111-2222-3333-444444444444";
    const previous = [{ role: "user", content: "previous" }];
    const next = [{ role: "user", content: "next" }];
    await repository.saveSession(id, previous);
    const rename = vi.spyOn(fsPromises, "rename");
    vi.mocked(sleep).mockClear().mockResolvedValue(undefined);
    const locked = Object.assign(new Error("busy"), { code: "EBUSY" });
    for (let i = 0; i < failures; i++) rename.mockRejectedValueOnce(locked);
    const publication = repository.saveSession(id, next);
    if (failures === 7) await expect(publication).rejects.toBe(locked);
    else await publication;
    expect(rename).toHaveBeenCalledTimes(7);
    expect(vi.mocked(sleep).mock.calls.map(([delay]) => delay)).toEqual([50, 100, 150, 200, 250, 250]);
    expect(repository.loadSession(id)).toMatchObject(failures === 7 ? previous : next);
  });

  it.runIf(process.platform === "win32").each([6, 7])("yields during bounded archive link publication with %i transient failures", async (failures) => {
    const pending = join(dir, "history-pending.json");
    writeFileSync(pending, "previous");
    vi.mocked(sleep).mockClear().mockResolvedValue(undefined);
    const locked = Object.assign(new Error("busy"), { code: "EBUSY" });
    const replace = fsPromises.rename;
    let attempts = 0;
    const rename = vi.spyOn(fsPromises, "rename").mockImplementation(async (from, to) => {
      assertBoundAtomicWrite(pending);
      if (++attempts <= failures) throw locked;
      return replace(from, to);
    });
    const archive = { source: "a".repeat(64), copy: "b".repeat(64), end: 12 };
    const publication = stageArchiveLink(pending, 2, archive, { role: "user", content: "summary" }, []);
    expect(readFileSync(pending, "utf8")).toBe("previous");
    if (failures === 7) {
      await expect(publication).rejects.toBe(locked);
      expect(readFileSync(pending, "utf8")).toBe("previous");
    } else {
      await publication;
      expect(JSON.parse(readFileSync(pending, "utf8"))).toMatchObject({ compactNum: 2, archive });
    }
    expect(rename).toHaveBeenCalledTimes(7);
    expect(vi.mocked(sleep).mock.calls.map(([delay]) => delay)).toEqual([50, 100, 150, 200, 250, 250]);
  });

  it("pauses session indexing, keeps transcripts, and rebuilds the projection on re-enable", async () => {
    let enabled = true;
    repository = new WindowsSessionRepository({ aveDir: dir, getSearchIndexPolicy: () => enabled ? "enabled" : "paused" });
    const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
    const laterId = "bbbbbbbb-1111-2222-3333-444444444444";
    await repository.saveSession(sessionId, [{ role: "user", content: "before pause" }]);
    expect(repository.searchSessions("before pause")).toHaveLength(1);
    const index = join(dir, "search", "index.db");

    enabled = false;
    await repository.verifyOrRebuildSearchIndex();
    await repository.saveSession(laterId, [{ role: "user", content: "during pause" }]);
    await repository.deleteSession(sessionId);
    await expect(repository.saveSession(sessionId, [])).rejects.toThrow("Conversation was deleted");
    await expect(repository.appendSessionProgress(sessionId, [])).rejects.toThrow("Conversation was deleted");
    await expect(repository.saveSessionMetadata(sessionId, { sessionKind: "main" })).rejects.toThrow("Conversation was deleted");
    expect(repository.hasSessionTranscript(sessionId)).toBe(false);
    expect(repository.hasSessionMetadataFile(sessionId)).toBe(false);
    expect(repository.searchSessions("during pause")).toEqual([]);
    expect(existsSync(index)).toBe(false);
    expect(repository.loadSession(laterId)).toHaveLength(1);

    enabled = true;
    expect(repository.searchSessions("before pause")).toEqual([]);
    expect(repository.searchSessions("during pause")).toHaveLength(1);
  });

  it.each(["main", "side-chat", "subagent"] as const)("recovers paused transcripts before the first write after restart in %s", async namespace => {
    const aveDir = namespace === "main" ? dir : join(dir, namespace);
    const search = { kind: namespace === "subagent" ? "subagent" : "main" } as const;
    let enabled = true;
    const getSearchIndexPolicy = () => enabled ? "enabled-with-recovery" as const : "paused" as const;
    repository = new WindowsSessionRepository({ aveDir, getSearchIndexPolicy });
    const beforeId = "aaaaaaaa-1111-2222-3333-444444444444";
    const duringId = "bbbbbbbb-1111-2222-3333-444444444444";
    const afterId = "cccccccc-1111-2222-3333-444444444444";
    const save = async (sessionId: string, content: string) => {
      await repository.saveSessionMetadata(sessionId, { sessionKind: search.kind, title: "Example" });
      await repository.saveSession(sessionId, [{ role: "user", content }]);
    };
    await save(beforeId, "before pause");
    expect(repository.searchSessions("before pause", search).map(row => row.sessionId)).toEqual([beforeId]);

    enabled = false;
    await repository.verifyOrRebuildSearchIndex();
    await save(duringId, "during pause");
    expect(repository.loadSession(duringId)).toHaveLength(1);
    expect(existsSync(join(aveDir, "search", "index.db"))).toBe(false);
    repository.closeSearchIndex();

    enabled = true;
    repository = new WindowsSessionRepository({ aveDir, getSearchIndexPolicy });
    await save(afterId, "after restart");
    expect(repository.searchSessions("before pause", search).map(row => row.sessionId)).toEqual([beforeId]);
    expect(repository.searchSessions("during pause", search).map(row => row.sessionId)).toEqual([duringId]);
    expect(repository.searchSessions("after restart", search).map(row => row.sessionId)).toEqual([afterId]);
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

  it("round trips transcript progress and metadata through disk, lists and deletes the session", async () => {
    const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
    const first = { role: "user", content: "Remember this conversation", meta: { messageId: "row-first" } };
    const second = { role: "assistant", content: "Conversation saved", meta: { messageId: "row-second" } };
    await repository.saveSession(sessionId, [first]);
    await repository.appendSessionProgress(sessionId, [first, second]);
    await repository.saveSessionMetadata(sessionId, { sessionKind: "main", title: "Saved conversation" });

    expect(readFileSync(join(dir, "sessions", `${sessionId}.jsonl`), "utf-8"))
      .toBe(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
    const reopened = new WindowsSessionRepository({ aveDir: dir });
    expect(reopened.loadSession(sessionId)).toEqual([first, second]);
    expect(reopened.loadSessionMetadata(sessionId)).toMatchObject({ sessionKind: "main", title: "Saved conversation" });
    expect(reopened.listSessions()).toMatchObject([{ id: sessionId, title: "Saved conversation" }]);

    await reopened.deleteSession(sessionId);
    expect(repository.loadSession(sessionId)).toBeNull();
    expect(repository.loadSessionMetadata(sessionId)).toBeNull();
    expect(repository.listSessions()).toEqual([]);
    reopened.closeSearchIndex();
  });
});
