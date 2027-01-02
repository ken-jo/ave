import { runIndexTransaction, activeIndexPublication } from "../session-index-queue.js";
import { publishWindowsIndex, type SearchOwner } from "../session-search-core-win32.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import * as home from "../../shared/ave-home.js";
import { readWindowsDacls } from "../../shared/windows-path-facts.js";
import { ensureSessionDirectory } from "../session-directory.js";
import fsPromises from "node:fs/promises";
import { createHash } from "node:crypto";
import * as windows from "../../main/windows-paths/query-core.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { createCodeCheckpointEdit, createCodeCheckpointTurn } from "../../__tests__/support/code-checkpoint-turn.js";
import * as undo from "../code-checkpoints.js";
import { bindWindowsCheckpointRetirement, bindWindowsMetadataWrite, bindWindowsSessionDeletion, bindWindowsSessionWrite, restoreSessionInputOwner, sessionTurnOwnerPaused, setAveHomeConfigurationOwner } from "../../shared/ave-home-configuration-access.js";
import { _resetAveHomePrivacyForTest, ensureAveHomePrivate, getWindowsConfigurationWriteSeal, requireAveHomeEffectSeal, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { sleep } from "../../shared/abortable-deadline.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRepository } from "../session-repository.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { archiveAndPublish, recoverArchiveTransfer } from "../session-archive-transfer.js";
import { stageArchiveLink } from "../session-archive-recovery.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { assertBoundAtomicWrite, syncExistingFile, type syncExistingFileSync, writeUtf8FileAtomic, writeUtf8FileAtomicSync } from "../../lib/atomic-file.js";
import { windowsHandleMetadata } from "../../shared/verified-file-identity.js";
import { turnInflightPath, writeTurnInflightRecord } from "../session-turn-journal.js";
import { metadataIfReadable } from "../session-metadata-read.js";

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

it.each(["row", "rebuild", "inventory", "revoked"])("only joins an incremental commit and its marker on quit (%s)", async kind => {
  const events: string[] = [];
  const owner: SearchOwner = {
    current: () => {},
    read: async () => "null",
    repairStamp: () => null,
    update: async raw => {
      const { op } = JSON.parse(raw);
      if (activeIndexPublication()) events.push(op);
      return kind === "revoked" && op === "seal" ? "refused" : "ok";
    },
  };
  const work = runIndexTransaction(async () => {
    await publishWindowsIndex(owner, owner.current, kind === "rebuild", [{ remove: "a" }], kind === "inventory" ? "v" : undefined);
    if (activeIndexPublication()) events.push("retire");
  });
  const next = runIndexTransaction(async () => { expect(activeIndexPublication()).toBeUndefined(); });
  if (kind === "revoked") await expect(work).rejects.toThrow();
  else await work;
  await next;
  expect(events).toEqual(kind === "row" ? ["begin", "rows", "seal", "commit", "retire"] : kind === "revoked" ? ["begin", "rows", "seal", "abort"] : []);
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
    _resetAveHomePrivacyForTest();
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

  describe.runIf(process.platform === "win32")("new directories under the verified home", () => {
    const boot = (defaultOwnerIsUser?: boolean) => {
      setAveHomePrivacyAtBoot({ home: dir, enforcement: "win32-dacl", rootIdentity: "1:2", sid: "S-1-5-21-1", defaultOwnerIsUser });
      return vi.spyOn(home, "createWindowsSessionChild");
    };

    it.each([true, undefined])("keeps ordinary mkdir when the default is the account or unknown (%s)", async value => {
      const create = boot(value);
      const path = join(dir, "search");
      ensureSessionDirectory(path, { recursive: true });
      expect(statSync(path).isDirectory()).toBe(true);
      const junction = join(dir, "sessions", "old-link");
      await fsPromises.symlink(path, junction, "junction");
      try {
        ensureSessionDirectory(junction, { recursive: true });
        expect(statSync(junction).ino).toBe(statSync(path).ino);
      } finally {
        await fsPromises.unlink(junction);
      }
      expect(create).not.toHaveBeenCalled();
    });

    it("keeps an existing directory link and accepts a concurrent folder without changing its ACL", async () => {
      const create = boot(false);
      const junction = join(dir, "legacy-link");
      await fsPromises.symlink(join(dir, "sessions"), junction, "junction");
      try {
        ensureSessionDirectory(junction, { recursive: true });
      } finally {
        await fsPromises.unlink(junction);
      }
      expect(create).not.toHaveBeenCalled();
      const destination = join(dir, "search");
      create.mockImplementationOnce(path => {
        mkdirSync(path);
        writeFileSync(join(path, "survivor"), "old");
        return "already-exists";
      });
      ensureSessionDirectory(destination, { recursive: true });
      expect(create).toHaveBeenCalledExactlyOnceWith(destination, "1:2");
      expect(readFileSync(join(destination, "survivor"), "utf8")).toBe("old");
    });

    it.each(["sessions", "sessions/tool-results", "sessions/.checkpoints", "search"])(
      "preserves an existing directory junction above a missing %s child", async subpath => {
        const create = boot(false);
        const target = join(dir, "legacy");
        mkdirSync(target);
        const junction = join(dir, subpath);
        if (subpath === "sessions") await fsPromises.rmdir(junction);
        await fsPromises.symlink(target, junction, "junction");
        try {
          const child = join(junction, "new", "child");
          ensureSessionDirectory(child, { recursive: true });
          expect(statSync(join(target, "new", "child")).isDirectory()).toBe(true);
          expect(statSync(junction).ino).toBe(statSync(target).ino);
          expect(create).not.toHaveBeenCalled();
        } finally {
          await fsPromises.unlink(junction);
        }
      },
    );

    it("uses the native user descriptor for a group default and distinguishes an existing child", () => {
      setFixtureOwner(temp);
      const root = join(temp, ".ave");
      const privacy = ensureAveHomePrivate(root);
      if (privacy.enforcement !== "win32-dacl" || !privacy.rootIdentity) throw new Error("Expected protected root");
      expect(typeof privacy.defaultOwnerIsUser).toBe("boolean");
      setAveHomePrivacyAtBoot({ ...privacy, defaultOwnerIsUser: false });
      const folder = join(root, "sessions");
      const child = join(folder, ".checkpoints");
      ensureSessionDirectory(child, { recursive: true });
      const facts = readWindowsDacls([folder, child]);
      for (const entry of facts) {
        expect(entry.dacl?.owner).toBe(privacy.sid);
        expect(entry.dacl?.protected).toBe(true);
      }
      const existing = statSync(folder, { bigint: true });
      expect(home.createWindowsSessionChild(folder, privacy.rootIdentity)).toBe("already-exists");
      expect(statSync(folder, { bigint: true }).ino).toBe(existing.ino);
      expect(() => home.createWindowsSessionChild(join(root, "search"), "0x0000000000000000:0x00000000000000000000000000000000")).toThrow();
      expect(existsSync(join(root, "search"))).toBe(false);
    });

    it("surfaces an unavailable helper without silently retrying mkdir", () => {
      const create = boot(false).mockImplementationOnce(() => { throw new Error("unavailable"); });
      const path = join(dir, "search");
      expect(() => ensureSessionDirectory(path, { recursive: true })).toThrow(home.WindowsSessionDirectoryError);
      expect(create).toHaveBeenCalledExactlyOnceWith(path, "1:2");
      expect(existsSync(path)).toBe(false);
      _resetAveHomePrivacyForTest();
      boot(true);
      ensureSessionDirectory(path, { recursive: true });
      expect(statSync(path).isDirectory()).toBe(true);
      expect(create).toHaveBeenCalledTimes(1);
    });
  });

  describe("profile-owned transcripts", () => {
    const id = "sub-agent-aaaaaaaa-1111-2222-3333-444444444444";
    const first = { role: "user", content: "안녕\n🙂", meta: { messageId: "first" } };
    const second = { role: "assistant", content: "reply", meta: { messageId: "second" } };
    let target: string;
    let core: windows.WindowsQueryCore;
    // Keep per-operation assertions independent of the mandatory repair marker.
    function mockSessionWrites() {
      const write = vi.fn<windows.WindowsQueryCore["replaceConfiguration"]>();
      vi.spyOn(core, "replaceConfiguration").mockImplementation(async (...args) => {
        const [message, grant, , , beforePrepare] = args;
        if (!message.startsWith("search-repair-v1\n")) return write(...args);
        beforePrepare?.();
        const [, sid, root, folder, prior, size, hash, ...lines] = message.split("\n");
        expect([sid, root, folder].every(Boolean)).toBe(true);
        const body = lines.join("\n");
        expect([prior, size, body]).toEqual(["", "5", "true\n"]);
        expect(hash).toBe(createHash("sha256").update(body).digest("base64"));
        grant();
        writeFileSync(join(dir, "sessions", ".search-repair.json"), body, { flag: "wx" });
        return "C";
      });
      return write;
    }

    const until = (limit: number | (() => number)) => typeof limit === "number" ? limit : limit();

    beforeEach(() => {
      repository.closeSearchIndex();
      setFixtureOwner(temp);
      dir = join(temp, ".ave");
      vi.stubEnv("AVE_HOME", dir);
      const privacy = ensureAveHomePrivate(dir);
      expect(privacy.enforcement).toBe("win32-dacl");
      setAveHomePrivacyAtBoot(privacy);
      requireAveHomeEffectSeal();
      setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true, hasProfileReader: () => true });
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

    it.runIf(process.platform === "win32")("offers keyboard recovery only for a paused profile with a retained reader", () => {
      vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
      const paused = vi.spyOn(core, "canResumeOnInput", "get").mockReturnValue(false);
      expect(sessionTurnOwnerPaused()).toBe(false);
      paused.mockReturnValue(true);
      expect(sessionTurnOwnerPaused()).toBe(true);
      setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => false, hasProfileReader: () => false });
      expect(sessionTurnOwnerPaused()).toBe(false);
    });

    it.runIf(process.platform === "win32")("binds a turn to the confirmed profile and the exact host that admitted it", () => {
      const firstOwner = new AbortController();
      const replacement = new AbortController();
      const signal = vi.spyOn(core, "profileSignal", "get").mockReturnValue(firstOwner.signal);
      const active = repository.turnOwnerSignal;
      expect(active?.aborted).toBe(false);
      firstOwner.abort();
      expect(active?.aborted).toBe(true);
      vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
      signal.mockReturnValue(replacement.signal);
      expect(repository.turnOwnerSignal?.aborted).toBe(true);
      vi.spyOn(core, "ownsProfile", "get").mockReturnValue(true);
      const next = repository.turnOwnerSignal;
      expect(next?.aborted).toBe(false);
      setAveHomeConfigurationOwner(undefined);
      expect(next?.aborted).toBe(true);
      expect(repository.turnOwnerSignal?.aborted).toBe(true);
      expect(replacement.signal.aborted).toBe(false);
      setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true, hasProfileReader: () => false });
      expect(repository.turnOwnerSignal?.aborted).toBe(true);
    });

    it.runIf(process.platform === "win32").each(["recovered", "replaced", "unchanged", "refused"])("binds unsent input only after the same host restores its profile (%s)", async outcome => {
      const host = { hasSingleInstanceLock: () => true, hasProfileReader: () => true };
      setAveHomeConfigurationOwner(host);
      const held = vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
      const epoch = vi.spyOn(core, "profileEpoch", "get").mockReturnValue(1);
      const next = new AbortController();
      vi.spyOn(core, "profileSignal", "get").mockReturnValue(next.signal);
      vi.spyOn(core, "recoverForInput").mockImplementation(async () => {
        if (outcome === "refused") return false;
        if (outcome === "replaced") setAveHomeConfigurationOwner({ ...host });
        if (outcome !== "unchanged") epoch.mockReturnValue(2);
        held.mockReturnValue(true);
        return true;
      });
      if (outcome !== "recovered") {
        await expect(restoreSessionInputOwner(() => {})).rejects.toThrow();
        return;
      }
      const signal = await restoreSessionInputOwner(() => {});
      expect(signal.aborted).toBe(false);
      next.abort();
      expect(signal.aborted).toBe(true);
    });

    it.runIf(process.platform === "win32")("checks the complete catalog and binds the shared ranking to its owner", async () => {
      const ids = ["a", "b", "c"].map(c => `${c.repeat(8)}-1111-2222-3333-444444444444`);
      const rows = ids.map(leaf => {
        const path = join(dir, "sessions", `${leaf}.jsonl`);
        writeFileSync(path, `${JSON.stringify(first)}\n`);
        utimesSync(path, 1_700_000_000, 1_700_000_000);
        const stat = statSync(path);
        return [leaf, stat.size, stat.mtime.getTime()];
      });
      const read = vi.spyOn(core, "searchSessions").mockResolvedValue(JSON.stringify([ids.length, rows]));
      const [one, two] = await Promise.all([repository.prepareSessionListPage(1), repository.prepareSessionListPage(1)]);
      expect(read).toHaveBeenCalledExactlyOnceWith('{"catalog":"sessions-v1"}');
      expect(one?.({ limit: 1 }).map(row => row.id)).toEqual([ids[2]]);
      expect(two?.({ before: new Date(1_700_000_000_000), beforeId: ids[2], limit: 1 }).map(row => row.id)).toEqual([ids[1]]);
      for (const invalid of [rows.slice(1), [rows[0], rows[0], rows[2]], [...rows.slice(1), [ids[0], -1, 0]]]) {
        read.mockResolvedValueOnce(JSON.stringify([ids.length, invalid]));
        const fallback = await repository.prepareSessionListPage(1);
        expect(fallback?.({ limit: 1 }).map(row => row.id)).toEqual([ids[2]]);
      }
      read.mockRejectedValueOnce(new Error("channel unavailable"));
      const offline = await repository.prepareSessionListPage(1);
      expect(offline?.({ limit: 1 }).map(row => row.id)).toEqual([ids[2]]);
      read.mockResolvedValueOnce("null");
      const legacy = await repository.prepareSessionListPage(1);
      expect(legacy?.({ limit: 1 }).map(row => row.id)).toEqual([ids[2]]);
      setAveHomeConfigurationOwner(undefined);
      expect(() => one?.({ limit: 1 })).toThrow();
      expect(() => legacy?.({ limit: 1 })).toThrow();
    });

    it.runIf(process.platform === "win32")("keeps valid chats when a sync copy causes a declined catalog", async () => {
      const ids = ["a", "b", "c"].map(c => `${c.repeat(8)}-1111-2222-3333-444444444444`);
      const folder = join(dir, "sessions");
      for (const leaf of ids) writeFileSync(join(folder, `${leaf}.jsonl`), `${JSON.stringify(first)}\n`);
      writeFileSync(join(folder, `${ids[2]} (1).jsonl`), "not a transcript");
      vi.spyOn(core, "searchSessions").mockResolvedValue("false");
      const page = await repository.prepareSessionListPage(1);
      expect(page?.({ limit: 3 }).map(row => row.id).sort()).toEqual(ids);
    });

    it.runIf(process.platform === "win32")("retries a list after a new chat arrives during native ranking", async () => {
      const folder = join(dir, "sessions");
      const ids = ["a", "b", "c", "d"].map(c => `${c.repeat(8)}-1111-2222-3333-444444444444`);
      const add = (leaf: string) => writeFileSync(join(folder, `${leaf}.jsonl`), `${JSON.stringify(first)}\n`);
      ids.slice(0, 3).forEach(add);
      const read = vi.spyOn(core, "searchSessions").mockResolvedValue("false").mockImplementationOnce(async () => {
        add(ids[3]);
        return "[4,[]]";
      });
      const page = await repository.prepareSessionListPage(1);
      expect(page?.({ limit: 4 }).map(row => row.id).sort()).toEqual(ids);
      expect(read).toHaveBeenCalledTimes(2);
      read.mockImplementationOnce(async () => {
        setAveHomeConfigurationOwner(undefined);
        throw new Error("channel unavailable");
      });
      await expect(repository.prepareSessionListPage(1)).rejects.toThrow();
    });

    it.runIf(process.platform === "win32")("uses the complete listing for a cursor outside the ranked prefix", async () => {
      const rows = Array.from({ length: 130 }, (_, i) => {
        const leaf = `b0000000-1111-2222-3333-${String(1000 + i).padStart(12, "0")}`;
        const path = join(dir, "sessions", `${leaf}.jsonl`);
        writeFileSync(path, `${JSON.stringify(first)}\n`);
        utimesSync(path, 1_700_000_000, 1_700_000_000 - i);
        const stat = statSync(path);
        return [leaf, stat.size, stat.mtime.getTime()] as const;
      });
      vi.spyOn(core, "searchSessions").mockResolvedValue(JSON.stringify([rows.length, rows.slice(0, 128)]));
      const read = await repository.prepareSessionListPage(2);
      expect(read?.({ limit: 2 }).map(row => row.id)).toEqual(rows.slice(0, 2).map(row => row[0]));
      expect(read?.({ before: new Date(rows[127][2]), limit: 2 }).map(row => row.id)).toEqual(rows.slice(128).map(row => row[0]));
    });

    it.runIf(process.platform === "win32").each(["inline", "stream"])("binds %s metadata and project detach to the exact sidecar bytes", async mode => {
      const folder = join(dir, "sessions");
      const path = join(folder, `${id}.meta.json`);
      const projectRoot = join(temp, "project");
      const detached = { sessionKind: "subagent" as const, title: "작업 🙂", sourceTools: [mode === "stream" ? "가".repeat(360_000) : "read"] };
      const original = { ...detached, projectRoot, projectName: "프로젝트" };
      const transcript = `${JSON.stringify(first)}\n`;
      writeFileSync(target, transcript);
      const seal = getWindowsConfigurationWriteSeal();
      const directory = windowsHandleMetadata(folder);
      if (seal?.kind !== "sealed" || !directory) throw new Error("Missing fixture identity");
      const expected = [original, detached].map(value => JSON.stringify(value, null, 2));
      const replace = mockSessionWrites().mockImplementation(async (message, grant, _signal, _limit, prepare, upload) => {
        prepare?.();
        const previous = windowsHandleMetadata(path, true);
        const body = expected.shift();
        if (!body) throw new Error("Unexpected metadata replacement");
        const header = [mode === "stream" ? "metadata-stream-v1" : "metadata-v1", seal.sid, seal.rootIdentity,
          `${directory.volumeSerial}:${directory.fileId}`, id,
          previous ? `${previous.volumeSerial}:${previous.fileId}:${previous.changeTime}` : "",
          Buffer.byteLength(body), createHash("sha256").update(body).digest("base64")].join("\n");
        expect(message).toBe(mode === "stream" ? header : `${header}\n${body}`);
        expect(upload).toBe(mode === "stream" ? body : undefined);
        grant();
        writeFileSync(path, upload ?? message.slice(header.length + 1));
        return "C";
      });
      await repository.saveSessionMetadata(id, original);
      expect(readFileSync(path, "utf8")).toBe(JSON.stringify(original, null, 2));
      expect(await repository.detachSessionsFromProject(projectRoot)).toBe(1);
      expect(replace).toHaveBeenCalledTimes(2);
      expect(readFileSync(path, "utf8")).toBe(JSON.stringify(detached, null, 2));
      expect(readFileSync(target, "utf8")).toBe(transcript);
    });

    it.runIf(process.platform === "win32")("rejects a different session, transcript or checkpoint as a metadata destination", () => {
      const folder = join(dir, "sessions");
      for (const path of [join(folder, "other.meta.json"), target, join(folder, ".checkpoints", id, "1.jsonl")]) {
        expect(() => bindWindowsMetadataWrite(dir, id, path, () => {})).toThrow("Unverified session destination");
      }
    });

    it.runIf(process.platform === "win32").each(["save", "detach", "generation changed"])(
      "waits for an already recovering profile before repair and metadata publication (%s)", async mode => {
        const path = join(dir, "sessions", `${id}.meta.json`);
        const projectRoot = join(temp, "project");
        const detached = { sessionKind: "main" as const, title: "keep" };
        const original = { ...detached, projectRoot, projectName: "project" };
        if (mode === "detach") writeFileSync(path, JSON.stringify(original));
        // The host's healthy lock check includes the peer. Only the SQLite
        // reader stays live while the peer is reattaching.
        setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => core.ownsProfile, hasProfileReader: () => true });
        const held = vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
        const epoch = vi.spyOn(core, "profileEpoch", "get").mockReturnValue(1);
        const restored = vi.spyOn(core, "profileRestored").mockImplementation(async () => {
          await Promise.resolve();
          expect(existsSync(join(dir, "sessions", ".metadata-locks", `${id}.target.lock`))).toBe(false);
          expect(core.replaceConfiguration).not.toHaveBeenCalled();
          if (mode === "generation changed") repository.allowProjectRoot(projectRoot);
          epoch.mockReturnValue(2);
          held.mockReturnValue(true);
          return true;
        });
        mockSessionWrites().mockImplementation(async (message, grant, _signal, _limit, prepare) => {
          prepare?.();
          expect(message.split("\n")[4]).toBe(id);
          grant();
          writeFileSync(path, message.split("\n").slice(8).join("\n"));
          return "C";
        });
        if (mode === "detach") expect(await repository.detachSessionsFromProject(projectRoot)).toBe(1);
        else await repository.saveSessionMetadata(id, original, "before-journal");
        expect(restored).toHaveBeenCalledOnce();
        expect(vi.mocked(core.replaceConfiguration).mock.calls.map(([message]) => message.split("\n")[0]))
          .toEqual(["search-repair-v1", "metadata-v1"]);
        expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(mode === "save" ? original : detached);
      });

    it.runIf(process.platform === "win32")("refuses recovery when the original reader is gone", async () => {
      setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => false, hasProfileReader: () => false });
      vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
      vi.spyOn(core, "profileEpoch", "get").mockReturnValue(1);
      const restore = vi.spyOn(core, "profileRestored");
      const send = mockSessionWrites();
      await expect(repository.saveSessionMetadata(id, { title: "lost" })).rejects.toThrow();
      expect(restore).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(core.replaceConfiguration).not.toHaveBeenCalled();
    });

    it.runIf(process.platform === "win32")("keeps same-sidecar saves ordered across recovery without a disk lease", async () => {
      const path = join(dir, "sessions", `${id}.meta.json`);
      const held = vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
      const epoch = vi.spyOn(core, "profileEpoch", "get").mockReturnValue(1);
      const titles: string[] = [];
      mockSessionWrites().mockImplementation(async (message, grant, _signal, _limit, prepare) => {
        prepare?.();
        grant();
        const body = message.split("\n").slice(8).join("\n");
        titles.push(JSON.parse(body).title);
        writeFileSync(path, body);
        return "C";
      });
      let later: Promise<void> | undefined;
      const restored = vi.spyOn(core, "profileRestored").mockImplementation(async () => {
        expect(existsSync(join(dir, "sessions", ".metadata-locks", `${id}.target.lock`))).toBe(false);
        later = repository.saveSessionMetadata(id, { title: "second" });
        epoch.mockReturnValue(2);
        held.mockReturnValue(true);
        return true;
      });
      await repository.saveSessionMetadata(id, { title: "first" });
      await later;
      expect(restored).toHaveBeenCalledOnce();
      expect(titles).toEqual(["first", "second"]);
      expect(JSON.parse(readFileSync(path, "utf8")).title).toBe("second");
    });

    it.runIf(process.platform === "win32").each(["refused", "old epoch", "core changed", "owner changed", "file changed", "detach file changed"])(
      "never transfers a pending metadata save across a failed recovery (%s)", async mode => {
        const path = join(dir, "sessions", `${id}.meta.json`);
        const projectRoot = join(temp, "project");
        const original = JSON.stringify({ projectRoot, title: "old" });
        const external = JSON.stringify({ projectRoot, title: "new" });
        const changed = mode === "file changed" || mode === "detach file changed";
        writeFileSync(path, original);
        if (changed) writeFileSync(join(dir, "sessions", ".search-repair.json"), "true\n");
        const held = vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
        const epoch = vi.spyOn(core, "profileEpoch", "get").mockReturnValue(1);
        const other = new windows.WindowsQueryCore("unused", "", dir);
        vi.spyOn(other, "ownsProfile", "get").mockReturnValue(true);
        vi.spyOn(other, "profileEpoch", "get").mockReturnValue(2);
        const send = vi.fn<windows.WindowsQueryCore["replaceConfiguration"]>().mockRejectedValue(new Error("Unexpected publication"));
        vi.spyOn(core, "replaceConfiguration").mockImplementation(send);
        vi.spyOn(other, "replaceConfiguration").mockImplementation(send);
        const restored = vi.spyOn(core, "profileRestored").mockImplementation(async () => {
          if (mode === "refused") return false;
          if (mode === "core changed") vi.mocked(windows.windowsQueryCore).mockReturnValue(other);
          if (mode === "owner changed") setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
          if (changed) {
            writeFileSync(`${path}.new`, external);
            renameSync(`${path}.new`, path);
          }
          if (mode !== "old epoch") epoch.mockReturnValue(2);
          held.mockReturnValue(true);
          return true;
        });
        const save = mode === "detach file changed" ? repository.detachSessionsFromProject(projectRoot)
          : repository.saveSessionMetadata(id, { title: "replacement" });
        await expect(save).rejects.toThrow();
        expect(restored).toHaveBeenCalledOnce();
        expect(send).not.toHaveBeenCalled();
        expect(readFileSync(path, "utf8")).toBe(changed ? external : original);
      });

    it.runIf(process.platform === "win32").each(["restored", "same epoch", "changed source", "post grant"])(
      "prepares metadata once more only after verified pre-grant loss (%s)", async mode => {
        const { CoreProtocolError } = await import("../../core-protocol/errors.js");
        const path = join(dir, "sessions", `${id}.meta.json`);
        writeFileSync(path, '{"title":"old"}');
        const epoch = vi.spyOn(core, "profileEpoch", "get").mockReturnValue(1);
        const restored = vi.spyOn(core, "profileRestored").mockImplementation(async () => {
          if (mode === "changed source") writeFileSync(path, '{"title":"external"}');
          if (mode !== "same epoch") epoch.mockReturnValue(2);
          return true;
        });
        const save = mockSessionWrites().mockImplementationOnce(async (_message, grant, _signal, _limit, prepare) => {
          prepare?.();
          if (mode === "post grant") grant();
          throw new CoreProtocolError("peer-lost", "fixture");
        }).mockImplementationOnce(async (message, grant, _signal, _limit, prepare) => {
          prepare?.();
          grant();
          writeFileSync(path, message.split("\n").slice(8).join("\n"));
          return "C";
        });
        const result = repository.saveSessionMetadata(id, { title: "new" });
        if (mode === "restored") await result;
        else await expect(result).rejects.toThrow();
        expect(save).toHaveBeenCalledTimes(mode === "restored" ? 2 : 1);
        expect(restored).toHaveBeenCalledTimes(mode === "post grant" ? 0 : 1);
        expect(JSON.parse(readFileSync(path, "utf8")).title).toBe(mode === "restored" ? "new" : mode === "changed source" ? "external" : "old");
      });

    it.runIf(process.platform === "win32").each(["owner lost", "ungranted", "refused", "lost receipt", "changed source", "second link"])(
      "does not fall back or replay a metadata replacement on %s", async phase => {
        const path = join(dir, "sessions", `${id}.meta.json`);
        const original = '{"title":"old"}';
        const external = '{"title":"new"}';
        writeFileSync(path, original);
        if (phase === "second link") linkSync(path, `${path}.link`);
        let granted = false;
        const replace = mockSessionWrites().mockImplementation(async (_message, grant, _signal, _limit, prepare) => {
          prepare?.();
          if (phase === "owner lost") vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
          if (phase === "changed source") {
            writeFileSync(`${path}.new`, external);
            renameSync(`${path}.new`, path);
          }
          if (phase === "ungranted") return "C";
          grant();
          granted = true;
          if (phase === "refused") return "F";
          throw Object.assign(new Error("lost"), { code: "EBUSY" });
        });
        const save = repository.saveSessionMetadata(id, { title: "replacement" });
        if (phase === "lost receipt") await expect(save).rejects.toMatchObject({ code: "AVE_RENAME_UNCONFIRMED" });
        else if (phase === "refused") await expect(save).rejects.toMatchObject({ code: "EIO" });
        else if (phase === "owner lost") await expect(save).rejects.toThrow("Session owner changed");
        else if (phase === "changed source") await expect(save).rejects.toThrow("Session source changed during replacement");
        else await expect(save).rejects.toThrow();
        expect(granted).toBe(phase === "lost receipt" || phase === "refused");
        expect(replace).toHaveBeenCalledTimes(phase === "second link" ? 0 : 1);
        expect(readFileSync(path, "utf8")).toBe(phase === "changed source" ? external : original);
      },
    );

    it.runIf(process.platform === "win32")("does not detach a different sidecar installed after the batch was read", async () => {
      const projectRoot = join(temp, "project");
      const paths = [id, id.replace("444444444444", "555555555555")].map(name => join(dir, "sessions", `${name}.meta.json`));
      for (const path of paths) writeFileSync(path, JSON.stringify({ projectRoot, title: "old" }));
      const external = JSON.stringify({ projectRoot, title: "new" });
      const replace = mockSessionWrites().mockImplementation(async (message, grant, _signal, _limit, prepare) => {
        prepare?.();
        const [kind, , , , session, , , , ...rows] = message.split("\n");
        expect([kind, session]).toEqual(["metadata-v1", id]);
        grant();
        writeFileSync(paths[0], rows.join("\n"));
        writeFileSync(`${paths[1]}.new`, external);
        renameSync(`${paths[1]}.new`, paths[1]);
        return "C";
      });
      await expect(repository.detachSessionsFromProject(projectRoot)).rejects.toThrow("Session source changed during replacement");
      expect(replace).toHaveBeenCalledOnce();
      expect(JSON.parse(readFileSync(paths[0], "utf8"))).toEqual({ title: "old" });
      expect(readFileSync(paths[1], "utf8")).toBe(external);
    });

    it.runIf(process.platform === "win32")("restages metadata without the project when its generation changes at grant", async () => {
      const path = join(dir, "sessions", `${id}.meta.json`);
      const projectRoot = join(temp, "project");
      const sent: unknown[] = [];
      const replace = mockSessionWrites().mockImplementation(async (message, grant, _signal, _limit, prepare) => {
        prepare?.();
        const body = message.split("\n").slice(8).join("\n");
        sent.push(JSON.parse(body));
        if (sent.length === 1) {
          expect(await repository.detachSessionsFromProject(projectRoot)).toBe(0);
          repository.allowProjectRoot(projectRoot);
        }
        grant();
        writeFileSync(path, body, { flag: "wx" });
        return "C";
      });
      const detached = { title: "keep", sessionKind: "main" as const };
      const original = { ...detached, projectRoot, projectName: "removed" };
      await repository.saveSessionMetadata(id, original);
      expect(replace).toHaveBeenCalledTimes(2);
      expect(sent).toEqual([original, detached]);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(detached);
    });

    it.runIf(process.platform === "win32")("delegates active state publication without creating an empty target or retrying an uncertain write", async () => {
      const path = join(dir, "sessions", ".active-session.json");
      const state = { mainActiveMode: "resume" as const, mainActiveSessionId: id, updatedAt: "now" };
      const write = mockSessionWrites().mockImplementation(async (message, grant, _signal, _deadline, check) => {
        check?.();
        const [kind, , , directory, before, bytes, hash, ...rows] = message.split("\n");
        const body = rows.join("\n");
        expect(kind).toBe("active-v1");
        expect(directory).toBeTruthy();
        expect(Boolean(before)).toBe(existsSync(path));
        expect(Buffer.byteLength(body)).toBe(Number(bytes));
        expect(createHash("sha256").update(body).digest("base64")).toBe(hash);
        grant();
        if (before) throw new Error("lost");
        writeFileSync(path, body, { flag: "wx" });
        return "C";
      });
      await repository.saveMainActiveSessionState(state);
      expect(readFileSync(path, "utf8")).toBe(JSON.stringify(state, null, 2));
      await expect(repository.markMainActiveFresh()).rejects.toThrow("unconfirmed");
      expect(write).toHaveBeenCalledTimes(2);
      expect(repository.loadMainActiveSessionState()).toEqual(state);
    });

    it.runIf(process.platform === "win32").each(["session", "metadata"])(
      "preserves damaged %s bytes through the bound folder with no in-band file payload", async kind => {
        const session = "aaaaaaaa-1111-2222-3333-444444444444";
        const path = join(dir, "sessions", session + (kind === "session" ? ".jsonl" : ".meta.json"));
        const folder = join(dir, "sessions", session);
        const firstCopy = join(folder, kind === "session" ? "original.damaged-jsonl" : "record.damaged.bak");
        const damaged = Buffer.from(`{"content":"${"x".repeat(128 * 1024)}`);
        const existing = Buffer.from(damaged);
        existing[existing.length - 1] = 0;
        writeFileSync(path, damaged);
        mkdirSync(folder, { recursive: true });
        writeFileSync(firstCopy, existing);
        let source: string | undefined;
        const write = mockSessionWrites().mockImplementation(async (message, grant, _signal, _deadline, check) => {
          check?.();
          const [name, , , directory, id, ...fields] = message.split("\n");
          expect(directory).toBeTruthy();
          expect(id).toBe(session);
          if (name === `${kind}-copy-v1`) {
            const [child, slot, original, target, size, hash] = fields;
            expect(fields).toHaveLength(6);
            expect(child).toBeTruthy();
            expect(original).toBeTruthy();
            expect([slot, target, size, hash]).toEqual(["2", "", String(damaged.length), createHash("sha256").update(damaged).digest("base64")]);
            expect(existsSync(`${firstCopy}.2`)).toBe(false);
            source = original;
            grant();
            writeFileSync(`${firstCopy}.2`, readFileSync(path), { flag: "wx" });
          } else {
            expect(name).toBe(`${kind}-v1`);
            expect(fields[0]).toBe(source);
            expect(readFileSync(`${firstCopy}.2`).equals(damaged)).toBe(true);
            grant();
            writeFileSync(path, fields.slice(3).join("\n"));
          }
          return "C";
        });
        if (kind === "session") await repository.saveSession(session, [first]);
        else await repository.replaceDamagedMetadata(session);
        expect(write).toHaveBeenCalledTimes(2);
        expect(readFileSync(firstCopy).equals(existing)).toBe(true);
        expect(readFileSync(path).equals(damaged)).toBe(false);
      });

    it.runIf(process.platform === "win32").each(["session", "metadata"])(
      "does not overwrite the damaged %s if its recovery grant is lost", async kind => {
        const session = "aaaaaaaa-1111-2222-3333-444444444444";
        const path = join(dir, "sessions", session + (kind === "session" ? ".jsonl" : ".meta.json"));
        const backup = join(dir, "sessions", session, kind === "session" ? "original.damaged-jsonl" : "record.damaged.bak");
        writeFileSync(path, "{broken");
        const write = mockSessionWrites().mockImplementation(async (_message, grant) => {
          grant();
          throw new Error("lost");
        });
        const save = kind === "session" ? repository.saveSession(session, [first]) : repository.replaceDamagedMetadata(session);
        await expect(save).rejects.toThrow();
        expect(write).toHaveBeenCalledTimes(1);
        expect(write.mock.calls[0][0].split("\n")[0]).toBe(`${kind}-copy-v1`);
        expect(readFileSync(path, "utf8")).toBe("{broken");
        expect(existsSync(backup)).toBe(false);
      });

    it.runIf(process.platform === "win32")("rejects an identical recovery copy behind a replaced session folder", async () => {
      const session = "aaaaaaaa-1111-2222-3333-444444444444";
      const path = join(dir, "sessions", `${session}.meta.json`);
      const folder = join(dir, "sessions", session);
      const other = join(temp, "other");
      mkdirSync(other);
      writeFileSync(path, "{broken");
      writeFileSync(join(other, "record.damaged.bak"), "{broken");
      const write = mockSessionWrites();
      await fsPromises.symlink(other, folder, "junction");
      try {
        await expect(repository.replaceDamagedMetadata(session)).rejects.toThrow();
        expect(write).not.toHaveBeenCalled();
        expect(readFileSync(path, "utf8")).toBe("{broken");
        expect(readFileSync(join(other, "record.damaged.bak"), "utf8")).toBe("{broken");
      } finally {
        await fsPromises.unlink(folder);
      }
    });

    it.runIf(process.platform === "win32")("backs up damaged active state through the owner before replacing the same source", async () => {
      const path = join(dir, "sessions", ".active-session.json");
      const first = `${path}.damaged.bak`;
      const second = `${first}.2`;
      const damaged = Buffer.from([0xff, 0, 0x7b]);
      writeFileSync(path, damaged);
      writeFileSync(first, "keep");
      let source: string | undefined;
      const write = mockSessionWrites().mockImplementation(async (message, grant, _signal, _deadline, check) => {
        check?.();
        const [kind, , , parent, ...fields] = message.split("\n");
        expect(parent).toBeTruthy();
        if (kind === "active-copy-v1") {
          const [slot, prior, target, size, hash] = fields;
          expect(fields).toHaveLength(5);
          expect([slot, target, size, hash]).toEqual(["2", "", "3", createHash("sha256").update(damaged).digest("base64")]);
          expect(prior).toBeTruthy();
          source = prior;
          expect(existsSync(second)).toBe(false);
          grant();
          writeFileSync(second, readFileSync(path), { flag: "wx" });
        } else {
          expect(kind).toBe("active-v1");
          expect(fields[0]).toBe(source);
          expect(readFileSync(second)).toEqual(damaged);
          grant();
          writeFileSync(path, fields.slice(3).join("\n"));
        }
        return "C";
      });
      await repository.markMainActiveFresh();
      expect(write).toHaveBeenCalledTimes(2);
      expect(readFileSync(first, "utf8")).toBe("keep");
      expect(repository.loadMainActiveSessionState()?.mainActiveMode).toBe("fresh");
    });

    it.runIf(process.platform === "win32")("reuses an identical active recovery copy without asking for a second publication", async () => {
      const path = join(dir, "sessions", ".active-session.json");
      const backup = `${path}.damaged.bak`;
      writeFileSync(path, "{broken");
      writeFileSync(backup, "{broken");
      const write = mockSessionWrites().mockImplementation(async (message, grant) => {
        expect(message.startsWith("active-v1\n")).toBe(true);
        grant();
        writeFileSync(path, message.split("\n").slice(7).join("\n"));
        return "C";
      });
      await repository.markMainActiveFresh();
      expect(write).toHaveBeenCalledTimes(1);
      expect(readFileSync(backup, "utf8")).toBe("{broken");
      expect(existsSync(`${backup}.2`)).toBe(false);
    });

    it.runIf(process.platform === "win32")("keeps the original after an uncertain active recovery grant without a local retry", async () => {
      const path = join(dir, "sessions", ".active-session.json");
      writeFileSync(path, "{broken");
      const write = mockSessionWrites().mockImplementation(async (message, grant) => {
        expect(message.startsWith("active-copy-v1\n")).toBe(true);
        grant();
        throw new Error("lost");
      });
      await expect(repository.markMainActiveFresh()).rejects.toThrow("unconfirmed");
      expect(write).toHaveBeenCalledTimes(1);
      expect(readFileSync(path, "utf8")).toBe("{broken");
      expect(existsSync(`${path}.damaged.bak`)).toBe(false);
    });

    it.runIf(process.platform === "win32")("serializes native touch and never bumps a transcript after grant refusal", async () => {
      const write = mockSessionWrites().mockImplementation(async (message, grant, _signal, _deadline, check) => {
        check?.();
        const [kind, , , directory, session, before, mode] = message.split("\n");
        expect([kind, session]).toEqual(["touch-v1", id]);
        expect(directory).toBeTruthy();
        expect(Boolean(before)).toBe(existsSync(target));
        if (mode === "bump") throw new Error("refused");
        grant();
        if (!before) writeFileSync(target, "", { flag: "wx" });
        return "C";
      });
      const create = () => repository.touchSessionTranscript(id, { bump: false });
      expect(await Promise.all([create(), create()])).toEqual([true, false]);
      writeFileSync(target, "original");
      utimesSync(target, 100, 100);
      await expect(repository.touchSessionTranscript(id, { bump: true })).rejects.toThrow("refused");
      expect(readFileSync(target, "utf8")).toBe("original");
      expect(statSync(target).mtimeMs).toBe(100000);
      expect(write).toHaveBeenCalledTimes(3);
    });

    it.runIf(process.platform === "win32")("commits the last repeated result before publishing its stub and recovers an interrupted rename", async () => {
      const toolUseId = "event/한글";
      const key = createHash("sha256").update(toolUseId).digest("hex").slice(0, 32);
      const directory = join(dir, "sessions", id, "tool-results");
      const text = join(directory, `${key}.txt`);
      const meta = join(directory, `${key}.json`);
      const result = (content: string) => ({ role: "tool_result", toolUseId, toolName: "read_file", content,
        meta: { truncated: { originalLines: 2, originalTokens: 40, originalBytes: Buffer.byteLength(content), trimmedAt: "2026-01-02" } } });
      const calls: string[] = [];
      let interrupted = false;
      let revoke = false;
      mockSessionWrites().mockImplementation(async (message, grant, _signal, _deadline, beforePrepare, upload) => {
        beforePrepare?.();
        const fields = message.split("\n");
        calls.push(fields[0]);
        if (fields[0] === "session-v1") {
          grant();
          writeFileSync(target, fields.slice(8).join("\n"));
          return "C";
        }
        expect(fields).toHaveLength(14);
        expect(fields[0]).toBe("tool-result-v1");
        expect(fields[4]).toBe(id);
        expect(fields[7]).toBe(key);
        const bytes = Buffer.from(upload ?? "");
        const content = bytes.subarray(0, Number(fields[11]));
        const metadata = bytes.subarray(Number(fields[11]));
        expect(createHash("sha256").update(content).digest("hex")).toBe(fields[12]);
        expect(createHash("sha256").update(metadata).digest("hex")).toBe(fields[13]);
        expect(JSON.parse(metadata.toString())).toMatchObject({ toolUseId, sha256: fields[12] });
        if (revoke) setAveHomeConfigurationOwner(undefined);
        grant();
        mkdirSync(directory, { recursive: true });
        writeFileSync(interrupted ? `${text}.${fields[12]}.pending` : text, content);
        writeFileSync(meta, metadata);
        return "C";
      });
      const previous = "text\0한글\n🙂";
      await repository.saveSession(id, [result("first"), result(previous)]);
      expect(calls).toEqual(["tool-result-v1", "session-v1"]);
      expect(repository.loadToolResultArtifact(id, toolUseId)?.content).toBe(previous);
      interrupted = true;
      const next = "a".repeat(1_100_000);
      await repository.saveSession(id, [result(next)]);
      expect(readFileSync(text, "utf8")).toBe(previous);
      expect(repository.loadToolResultArtifact(id, toolUseId)?.content).toBe(next);
      const transcript = readFileSync(target);
      revoke = true;
      await expect(repository.saveSession(id, [result("lost owner")])).rejects.toThrow();
      expect(readFileSync(target)).toEqual(transcript);
      expect(repository.loadToolResultArtifact(id, toolUseId)?.content).toBe(next);
      writeFileSync(`${text}.${createHash("sha256").update(next).digest("hex")}.pending`, "corrupt");
      expect(repository.loadToolResultArtifact(id, toolUseId)).toBeNull();
    });

    it.runIf(process.platform === "win32")("does not seal a full rebuild after closing during staging", async () => {
      const marker = join(dir, "sessions", ".search-repair.json");
      writeFileSync(marker, "true");
      const commands: string[] = [];
      vi.spyOn(core, "updateSessionIndex").mockImplementation(async request => {
        const { op } = JSON.parse(request);
        commands.push(op);
        if (op === "begin") repository.closeSearchIndex();
        return "ok";
      });
      await expect(repository.verifyOrRebuildSearchIndex()).rejects.toThrow("Session search index closed");
      expect(commands).toEqual(["begin", "abort"]);
      expect(readFileSync(marker, "utf8")).toBe("true");
    });

    it.runIf(process.platform === "win32")("keeps the repair intent and abandons a sealed index when authorization changes", async () => {
      const marker = join(dir, "sessions", ".search-repair.json");
      writeFileSync(marker, "true");
      const commands: string[] = [];
      vi.spyOn(core, "updateSessionIndex").mockImplementation(async request => {
        const command = JSON.parse(request);
        commands.push(command.op);
        if (command.op === "seal") setAveHomeConfigurationOwner(undefined);
        return "ok";
      });
      await expect(repository.verifyOrRebuildSearchIndex()).rejects.toThrow();
      expect(commands).toEqual(["begin", "seal", "abort"]);
      expect(readFileSync(marker, "utf8")).toBe("true");
      expect(existsSync(join(dir, "search", "index.db"))).toBe(false);
    });

    it.runIf(process.platform === "win32").each(["clean", "during", "after"])(
      "retires only a fully published repair at shutdown (%s)", async timing => {
        const marker = join(dir, "sessions", ".search-repair.json");
        writeFileSync(marker, "true");
        const refresh = vi.fn(async () => () => "enabled" as const);
        const store = new WindowsSessionRepository({ aveDir: dir, refreshSearchIndexPolicy: refresh });
        repository = store;
        const mainId = "dddddddd-1111-2222-3333-444444444444";
        mockSessionWrites().mockImplementation(async (message, grant, _signal, _limit, prepare) => {
          const fields = message.split("\n");
          expect(fields[4]).toBe(mainId);
          prepare?.();
          grant();
          writeFileSync(join(dir, "sessions", `${mainId}.jsonl`), fields.slice(8).join("\n"));
          return "C";
        });
        const save = () => store.saveSession(mainId, [{ role: "user", content: "late message", meta: { messageId: mainId } }]);
        const events: string[] = [];
        let first = true;
        let recovered = false;
        vi.spyOn(core, "updateSessionIndex").mockImplementation(async request => {
          const command = JSON.parse(request);
          events.push(command.op);
          if (command.op === "seal" && first) {
            first = false;
            if (timing === "during") await save();
            store.closeSearchIndex();
            if (timing === "after") await save();
          }
          if (command.op === "clear") rmSync(marker);
          if (command.op === "rows" && command.rows.some((r: { content: string }) => r.content.includes("late message"))) recovered = true;
          return command.op === "check" ? "present" : "ok";
        });
        await store.verifyOrRebuildSearchIndex();
        await store.searchIndexIdle();
        expect(await store.searchSessionsIncludingHistory("late")).toEqual({ unanswered: "unavailable" });
        expect(refresh).toHaveBeenCalledOnce();
        const clean = timing === "clean";
        expect(events).toEqual(clean ? ["begin", "seal", "commit", "clear"] : ["begin", "seal", "commit"]);
        expect(existsSync(marker)).toBe(!clean);
        events.length = 0;
        repository = new WindowsSessionRepository({ aveDir: dir, refreshSearchIndexPolicy: refresh });
        await repository.verifyOrRebuildSearchIndex();
        expect(events).toEqual(clean ? ["check"] : ["begin", "rows", "seal", "commit", "clear"]);
        expect(recovered).toBe(!clean);
        expect(existsSync(marker)).toBe(false);
      },
    );

    it.runIf(process.platform === "win32")("publishes a full repair marker through the owner before rebuilding a named legacy marker", async () => {
      const marker = join(dir, "sessions", ".search-repair.json");
      writeFileSync(marker, JSON.stringify({ owed: [id] }));
      const operations: string[] = [];
      vi.spyOn(core, "replaceConfiguration").mockImplementation(async (message, grant) => {
        const [kind, , , , proof, , , body] = message.split("\n");
        expect(proof).toBeTruthy();
        expect(body).toBe("true");
        grant();
        operations.push(kind ?? "");
        writeFileSync(marker, "true\n");
        return "C";
      });
      vi.spyOn(core, "updateSessionIndex").mockImplementation(async request => {
        operations.push(JSON.parse(request).op);
        expect(readFileSync(marker, "utf8")).toBe("true\n");
        return "ok";
      });
      await repository.verifyOrRebuildSearchIndex();
      expect(operations).toEqual(["search-repair-v1", "begin", "seal", "commit", "clear"]);
    });

    it.runIf(process.platform === "win32")("splits large projections on scalar boundaries and clears only after commit", async () => {
      const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
      const content = "x".repeat(384 * 1024 - 1) + "🙂".repeat(500000);
      const source = join(dir, "sessions", `${sessionId}.jsonl`);
      const raw = `${JSON.stringify({ role: "user", content })}\n`;
      writeFileSync(source, raw);
      writeFileSync(join(dir, "sessions", ".search-repair.json"), "true");
      const commands: string[] = [];
      const parts: string[] = [];
      let sequence = 0;
      vi.spyOn(core, "updateSessionIndex").mockImplementation(async request => {
        expect(Buffer.byteLength(request)).toBeLessThanOrEqual(3 * 1024 * 1024);
        const command = JSON.parse(request);
        commands.push(command.op);
        if ("sequence" in command) expect(command.sequence).toBe(sequence++);
        if (command.op === "part") {
          expect(Buffer.from(command.content).toString("utf8")).toBe(command.content);
          parts.push(command.content);
        }
        if (command.op === "rows") expect(command.rows).toMatchObject([{ sessionId, content: "" }]);
        if (command.op === "seal") expect(command.count).toBe(1);
        if (command.op === "clear") expect(command.stamp).toBeTruthy();
        return "ok";
      });
      await repository.verifyOrRebuildSearchIndex();
      expect(parts.join("")).toBe(content);
      expect(commands.slice(-4)).toEqual(["rows", "seal", "commit", "clear"]);
      expect(readFileSync(source, "utf8")).toBe(raw);
    });

    it.runIf(process.platform === "win32").each(["open", "matches", "begin"])("publishes the save made during a rebuild with shutdown at %s", async closeAt => {
      const [quiet, busy] = ["aaaaaaaa", "bbbbbbbb"].map(head => `${head}-1111-2222-3333-444444444444`);
      const row = (content: string) => ({ role: "user", content, meta: { messageId: content } });
      const file = (id: string) => join(dir, "sessions", `${id}.jsonl`);
      for (const id of [quiet, busy]) writeFileSync(file(id), `${JSON.stringify(row("before"))}\n`);
      const marker = join(dir, "sessions", ".search-repair.json");
      writeFileSync(marker, "true");
      const store = new WindowsSessionRepository({ aveDir: dir, refreshSearchIndexPolicy: async () => () => "enabled" });
      repository = store;
      mockSessionWrites().mockImplementation(async (message, grant) => {
        const fields = message.split("\n");
        grant();
        writeFileSync(file(fields[4]), fields.slice(8).join("\n"));
        return "C";
      });
      const commands: { op: string; rebuild?: boolean; rows?: { sessionId: string; content: string }[] }[] = [];
      let saved = false;
      vi.spyOn(core, "updateSessionIndex").mockImplementation(async request => {
        const command = JSON.parse(request);
        commands.push(command);
        if (saved && command.op === closeAt) store.closeSearchIndex();
        if (command.op === "seal" && !saved) {
          saved = true;
          await repository.saveSession(busy, [row("during")]);
        }
        return command.op === "check" ? "present" : command.op === "matches" ? "changed" : "ok";
      });
      await repository.verifyOrRebuildSearchIndex();
      await store.searchIndexIdle();
      if (closeAt === "matches") {
        expect(commands.map(({ op }) => op)).toEqual(["begin", "rows", "seal", "commit", "check", "matches"]);
        expect(existsSync(marker)).toBe(true);
        return;
      }
      expect(commands.map(({ op }) => op)).toEqual(["begin", "rows", "seal", "commit", "check", "matches", "begin", "rows", "seal", "commit", "clear"]);
      expect(commands.filter(({ op }) => op === "begin").map(({ rebuild }) => rebuild)).toEqual([true, false]);
      expect(commands[7].rows).toMatchObject([{ sessionId: busy, content: expect.stringContaining("during") }]);
    });

    it.runIf(process.platform === "win32").each(["rebuild", "incremental"])("isolates one unknown scope and restores only that row through the owner (%s)", async mode => {
      const good = "aaaaaaaa-1111-2222-3333-444444444444";
      const bad = "bbbbbbbb-1111-2222-3333-444444444444";
      const marker = join(dir, "sessions", ".search-repair.json");
      const path = join(dir, "sessions", `${bad}.meta.json`);
      const transcript = join(dir, "sessions", `${bad}.jsonl`);
      writeFileSync(join(dir, "sessions", `${good}.jsonl`), JSON.stringify(first));
      writeFileSync(transcript, JSON.stringify(second));
      writeFileSync(path, "{");
      if (mode === "rebuild") writeFileSync(marker, "true");
      mockSessionWrites().mockImplementation(async (message, grant) => {
        grant();
        writeFileSync(transcript, message.split("\n").slice(8).join("\n"));
        return "C";
      });
      const store = new WindowsSessionRepository({ aveDir: dir, refreshSearchIndexPolicy: async () => () => "enabled" });
      repository = store;
      const commands: { op: string; rows?: unknown[]; rebuild?: boolean }[] = [];
      vi.spyOn(core, "updateSessionIndex").mockImplementation(async request => {
        const command = JSON.parse(request);
        commands.push(command);
        if (command.op === "clear") rmSync(marker);
        return command.op === "check" ? "present" : command.op === "matches" ? "changed" : "ok";
      });
      vi.spyOn(core, "searchSessions").mockResolvedValue(JSON.stringify({
        hits: [{ sessionId: good, timestamp: "", sessionKind: "main", title: "", matchedMessage: "healthy" }],
        gaps: [],
      }));
      if (mode === "rebuild") await store.verifyOrRebuildSearchIndex();
      else await store.saveSession(bad, [second]);
      await store.searchIndexIdle();
      expect(commands.find(command => command.op === "rows")?.rows).toMatchObject(
        mode === "rebuild" ? [{ sessionId: good }] : [{ remove: bad }],
      );
      expect(commands.map(command => command.op)).toContain("commit");
      expect(existsSync(marker)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("{");
      commands.length = 0;
      expect(await store.searchSessionsWithCurrentPolicy("healthy")).toMatchObject([{ sessionId: good }]);
      expect(commands).toEqual([]);
      writeFileSync(path, JSON.stringify({ projectRoot: "C:/Work/Restored" }));
      await store.searchSessionsWithCurrentPolicy("healthy");
      expect(commands.find(command => command.op === "begin")?.rebuild).toBe(false);
      expect(commands.find(command => command.op === "rows")?.rows).toMatchObject([
        { sessionId: bad, projectRoot: "C:/Work/Restored", content: expect.stringContaining("reply") },
      ]);
      expect(commands.map(command => command.op).slice(-2)).toEqual(["commit", "clear"]);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(dir, "search", "index.db"))).toBe(false);
    });

    it.runIf(process.platform === "win32").each(["same", "other"])("does not supersede an index publication with a probe from the %s repository", async source => {
      writeFileSync(join(dir, "sessions", ".search-repair.json"), "true");
      const refresh = vi.fn(async () => () => "enabled" as const);
      const store = new WindowsSessionRepository({ aveDir: dir, refreshSearchIndexPolicy: refresh });
      repository = store;
      const reader = source === "same" ? store : new WindowsSessionRepository({ aveDir: dir, refreshSearchIndexPolicy: refresh });
      const read = vi.spyOn(core, "searchSessions").mockResolvedValue('{"hits":[],"gaps":[]}');
      let result: ReturnType<typeof store.searchSessionsWithCurrentPolicy> | undefined;
      const events: string[] = [];
      vi.spyOn(core, "updateSessionIndex").mockImplementation(async request => {
        const { op } = JSON.parse(request);
        events.push(op);
        if (op === "clear") rmSync(join(dir, "sessions", ".search-repair.json"));
        if (op === "seal") {
          result = reader.searchSessionsWithCurrentPolicy("needle");
          await Promise.resolve();
          expect(refresh).toHaveBeenCalledOnce();
        }
        return op === "check" ? "present" : "ok";
      });
      await store.verifyOrRebuildSearchIndex();
      expect(await result).toEqual([]);
      expect(events.filter(op => op === "begin")).toHaveLength(1);
      expect(events).toContain("commit");
      expect(read).toHaveBeenCalledOnce();
      expect(refresh).toHaveBeenCalledTimes(2);
      if (reader !== store) reader.closeSearchIndex();
    });

    it.runIf(process.platform === "win32")("still schedules idle inventory when boot has a pending native row", async () => {
      class Store extends WindowsSessionRepository {
        scheduled = 0;
        protected override scheduleSearchReconciliation() {
          this.scheduled++;
          super.scheduleSearchReconciliation();
        }
      }
      const store = new Store({ aveDir: dir, refreshSearchIndexPolicy: async () => () => "enabled" });
      repository = store;
      const pending = "aaaaaaaa-1111-2222-3333-444444444444";
      mockSessionWrites().mockImplementation(async (message, grant) => {
        grant();
        writeFileSync(join(dir, "sessions", `${pending}.jsonl`), message.split("\n").slice(8).join("\n"));
        return "C";
      });
      const commands: string[] = [];
      vi.spyOn(core, "updateSessionIndex").mockImplementation(async request => {
        const { op } = JSON.parse(request);
        commands.push(op);
        return op === "check" ? "present" : op === "matches" ? "same" : "ok";
      });
      await store.saveSession(pending, [first], "before-journal");
      expect(commands).toEqual([]);
      await store.verifyOrRebuildSearchIndex();
      expect(commands).toEqual(["check", "matches", "clear"]);
      expect(store.scheduled).toBe(1);
    });

    it.runIf(process.platform === "win32")("uses only the attached owner to inventory and restore missing rows", async () => {
      class Store extends WindowsSessionRepository {
        reconcile() { return this.reconcileMissingSearchRows(new AbortController().signal); }
      }
      const store = new Store({ aveDir: dir });
      const missing = "aaaaaaaa-1111-2222-3333-444444444444";
      writeFileSync(join(dir, "sessions", `${missing}.jsonl`), JSON.stringify(first));
      const generation = "0x1234567890abcdef:0x0123456789abcdef0123456789abcdef:0x0123456789abcdef";
      const rows = Array.from({ length: 128 }, (_, i) => [String(i + 1), id]);
      const read = vi.spyOn(core, "searchSessions").mockResolvedValueOnce("null")
        .mockResolvedValueOnce(JSON.stringify({ generation, rows }))
        .mockResolvedValueOnce(JSON.stringify({ generation: generation.replace(/f$/, "0"), rows: [] }))
        .mockResolvedValueOnce(JSON.stringify({ generation, rows: [["9007199254740993", id]] }));
      const update = vi.spyOn(core, "updateSessionIndex").mockResolvedValue("ok");
      try {
        await expect(store.reconcile()).rejects.toThrow("Invalid session index page");
        await expect(store.reconcile()).rejects.toThrow("Session index changed");
        expect(update).not.toHaveBeenCalled();
        await store.reconcile();
        expect(read.mock.calls.map(([raw]) => JSON.parse(raw).afterRowId)).toEqual(["0", "0", "128", "0"]);
        const commands = update.mock.calls.map(([raw]) => JSON.parse(raw));
        expect(commands.map(({ op }) => op)).toEqual(["begin", "rows", "seal", "commit"]);
        expect(commands[0]).toMatchObject({ rebuild: false, generation });
        expect(commands[1].rows).toMatchObject([{ sessionId: missing, content: expect.stringContaining("안녕") }]);
        expect(existsSync(join(dir, "search", "index.db"))).toBe(false);
      } finally { store.closeSearchIndex(); }
    });

    it.runIf(process.platform === "win32")("asks the core for one search at a time when searches overlap", async () => {
      const answers: ((reply: string) => void)[] = [];
      const read = vi.spyOn(core, "searchSessions").mockImplementation(() => new Promise(resolve => { answers.push(resolve); }));
      const searches = ["first", "second"].map(query => repository.searchSessionsIncludingHistory(query));
      await vi.waitFor(() => { expect(read).toHaveBeenCalled(); });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(read).toHaveBeenCalledTimes(1);
      answers[0]('{"hits":[],"gaps":[]}');
      await vi.waitFor(() => { expect(read).toHaveBeenCalledTimes(2); });
      answers[1]('{"hits":[],"gaps":[]}');
      expect(await Promise.all(searches)).toEqual([[], []]);
      expect(read.mock.calls.map(([request]) => JSON.parse(request).query)).toEqual(["first", "second"]);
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
      const replace = mockSessionWrites().mockImplementation(async (message, grant, _signal, _deadline, check) => {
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

    it.runIf(process.platform === "win32").each(["loaded", "never loaded"])("does not bring a removed partial answer back when its journal was %s", async mode => {
      const path = turnInflightPath(join(dir, "sessions"), id);
      const previous = join(dir, "sessions", id, "turn-inflight.previous.json");
      writeFileSync(target, `${JSON.stringify(first)}\n`);
      await writeTurnInflightRecord(path, { v: 1, startedAt: 10, partial: { messageId: "p", content: "half an answer", updatedAt: 11 } });
      const kinds: string[] = [];
      vi.spyOn(core, "settleJournal").mockImplementation(async (message, check) => {
        check();
        const kind = message.split("\n")[0];
        kinds.push(kind);
        if (kind === "journal-folded-v1") rmSync(path);
        else if (kind === "journal-aside-v1") renameSync(path, previous);
        else return "retained";
        return "retired";
      });
      mockSessionWrites().mockImplementation(async (message, grant) => {
        grant();
        const journal = message.startsWith("journal-v1");
        writeFileSync(journal ? path : target, message.split("\n").slice(journal ? 9 : 8).join("\n"));
        return "C";
      });
      if (mode === "loaded") expect(JSON.stringify(repository.loadSession(id))).toContain("half an answer");
      await repository.saveSession(id, [first]);
      expect(existsSync(path)).toBe(mode !== "loaded");
      await repository.beginTurnJournal(id, 50);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ v: 1, startedAt: 50 });
      repository.endTurnJournal(id);
      expect(JSON.stringify(repository.loadSession(id))).not.toContain("half an answer");
      expect(kinds).toEqual(mode === "loaded" ? ["journal-folded-v1"] : ["journal-retire-v1", "journal-retire-v1", "journal-aside-v1"]);
      expect(existsSync(previous)).toBe(mode !== "loaded");
    });

    it.runIf(process.platform === "win32")("keeps the folded answer recoverable if saving the next input failed", async () => {
      const path = turnInflightPath(join(dir, "sessions"), id);
      const previous = join(dir, "sessions", id, "turn-inflight.previous.json");
      writeFileSync(target, `${JSON.stringify(first)}\n`);
      await writeTurnInflightRecord(path, { v: 1, startedAt: 10, partial: { messageId: "p", content: "earlier partial", updatedAt: 11 } });
      const loaded = repository.loadSession(id) ?? [];
      expect(JSON.stringify(loaded)).toContain("earlier partial");
      const settle = vi.spyOn(core, "settleJournal").mockImplementation(async (message, check) => {
        check();
        if (message.startsWith("journal-retire-v1")) return "retained";
        renameSync(path, previous);
        return "retired";
      });
      const write = mockSessionWrites().mockRejectedValue(new Error("disk full"));
      await expect(repository.saveSession(id, [...loaded, second], "before-journal")).rejects.toThrow("disk full");
      await expect(repository.beginTurnJournal(id, 50)).rejects.toThrow("needs recovery");
      expect(settle.mock.calls.map(([message]) => message.split("\n")[0])).toEqual(["journal-retire-v1"]);
      expect(write).toHaveBeenCalledOnce();
      expect(existsSync(previous)).toBe(false);
      expect(JSON.stringify(repository.loadSession(id))).toContain("earlier partial");
    });

    it.runIf(process.platform === "win32")("keeps a recovered save ahead of a newer one on the same transcript", async () => {
      let held = true;
      let epoch = 1;
      let failed!: () => void;
      let release!: () => void;
      const interrupted = new Promise<void>(resolve => { failed = resolve; });
      const resumed = new Promise<void>(resolve => { release = resolve; });
      vi.spyOn(core, "ownsProfile", "get").mockImplementation(() => held);
      vi.spyOn(core, "profileEpoch", "get").mockImplementation(() => epoch);
      vi.spyOn(core, "profileRestored").mockImplementation(async () => {
        failed();
        await resumed;
        return true;
      });
      const published: string[] = [];
      mockSessionWrites().mockImplementation(async (message, grant) => {
        grant();
        if (epoch === 1) {
          held = false;
          throw new Error("lost");
        }
        const body = message.split("\n").slice(8).join("\n");
        published.push(body);
        writeFileSync(target, body);
        return "C";
      });
      const older = repository.saveSession(id, [first]);
      await interrupted;
      held = true;
      epoch = 2;
      // The replacement is ready before the sleeping older caller wakes up.
      const newer = repository.saveSession(id, [first, second]);
      release();
      await Promise.all([older, newer]);
      expect(published.map(body => body.trim().split("\n").length)).toEqual([1, 2]);
      expect(repository.loadSession(id)).toEqual([first, second]);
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
      const replace = mockSessionWrites();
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
      const replace = mockSessionWrites().mockImplementation(async (message, grant, signal, limit, beforePrepare, _stream, receipt) => {
        expect(signal.aborted).toBe(false);
        expect(until(limit)).toBeGreaterThan(performance.now());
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
      const before = statSync(target, { bigint: true });
      expect(await repository.appendSessionProgress(id, [first, second])).toBe("appended");
      const after = statSync(target, { bigint: true });
      expect(after.ino).toBe(before.ino);
      expect(after.size - before.size).toBe(BigInt(Buffer.byteLength(JSON.stringify(second)) + 1));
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
        const replace = mockSessionWrites().mockImplementation(async (message, grant, _signal, _deadline, check, _stream, receipt) => {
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

    it.runIf(process.platform === "win32")("does not replay a refused archive publication through the host", async () => {
      const root = join(dir, "sessions", ".checkpoints");
      mkdirSync(join(root, id), { recursive: true });
      const path = join(root, `${id}.transfer`);
      writeFileSync(target, JSON.stringify(first));
      const archive = { source: "a".repeat(64), copy: "b".repeat(64), end: 12 };
      const bound = bindWindowsCheckpointRetirement(dir, id, () => {});
      if (!bound) throw new Error("Expected a bound marker writer");
      const replace = mockSessionWrites().mockImplementation(async (_message, grant) => {
        setAveHomeConfigurationOwner(undefined);
        grant();
        return "C";
      });
      await expect(archiveAndPublish({ home: dir, root, id, path: target, version: statSync(target, { bigint: true }),
        digest: archive.copy, number: 3, end: undefined, first, schedules: [], validate() {}, publish: async () => {} }))
        .rejects.toThrow("Missing checkpoint owner");
      expect(existsSync(join(root, id, "3.jsonl"))).toBe(false);
      await expect(stageArchiveLink(path, 3, archive, first, [])).rejects.toThrow("Missing checkpoint owner");
      await expect(stageArchiveLink(join(dir, "other"), 3, archive, first, [], bound.publishMarker)).rejects.toThrow("Invalid checkpoint destination");
      await expect(stageArchiveLink(path, 3, archive, first, [], bound.publishMarker)).rejects.toThrow();
      expect(replace).toHaveBeenCalledOnce();
      expect(existsSync(path)).toBe(false);
    });

    it.runIf(process.platform === "win32")("only copies after explicit non-support, with a new bounded grant", async () => {
      const root = join(dir, "sessions", ".checkpoints");
      mkdirSync(join(root, id), { recursive: true });
      const marker = { compactNum: 3, archive: { source: "a".repeat(64), copy: "b".repeat(64), end: 12 },
        start: 0, length: 50, seal: "c".repeat(64) };
      writeFileSync(join(root, `${id}.transfer`), JSON.stringify(marker));
      writeFileSync(target, JSON.stringify(first));
      const source = statSync(target, { bigint: true });
      await expect(recoverArchiveTransfer(dir, root, id)).rejects.toThrow("Missing checkpoint owner");
      const bound = bindWindowsCheckpointRetirement(dir, id, () => {});
      if (!bound) throw new Error("Expected a bound archive writer");
      const replace = mockSessionWrites().mockImplementationOnce(async () => {
        throw Object.assign(new Error("Access denied"), { code: "EPERM" });
      }).mockImplementationOnce(async (_message, grant) => {
        grant();
        return "C"; // receipt lost
      }).mockImplementationOnce(async (_message, grant, _signal, limit, _prepare, _payload, receipt) => {
        expect(until(limit) - performance.now()).toBeLessThanOrEqual(TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
        grant();
        receipt?.("archive-unsupported");
        return "C";
      }).mockImplementationOnce(async (message, grant, _signal, limit, _prepare, _payload, receipt) => {
        expect(message.split("\n").slice(7, 9)).toEqual(["copy", "3"]);
        const left = until(limit) - performance.now();
        expect(left).toBeGreaterThan(TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
        expect(left).toBeLessThanOrEqual(TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs);
        grant();
        receipt?.("archive-copied");
        return "C";
      });
      await expect(bound.transfer("link", 3, source, marker)).rejects.toThrow();
      expect(replace).toHaveBeenCalledOnce();
      await expect(bound.transfer("link", 3, source, marker)).rejects.toMatchObject({ code: "AVE_RENAME_UNCONFIRMED" });
      expect(replace).toHaveBeenCalledTimes(2);
      expect(await bound.transfer("link", 3, source, marker)).toBe(false);
      expect(await bound.transfer("copy", 3, source)).toBe(true);
      appendFileSync(target, "\n");
      await expect(bound.transfer("copy", 3, source)).rejects.toThrow("Archive source changed");
      expect(replace).toHaveBeenCalledTimes(4);
      expect(existsSync(join(root, id, "3.jsonl"))).toBe(false);
    });

    it.runIf(process.platform === "win32")("binds only the verified checkpoint pair during resume and preserves the archived bytes", async () => {
      const archive = join(dir, "sessions", ".checkpoints", id, "3.jsonl");
      const original = `${[first, second, { ...first, content: "recent", meta: { messageId: "recent" } }]
        .map(row => JSON.stringify(row)).join("\n")}\n`;
      writeFileSync(target, original);
      vi.spyOn(repository, "isLargeSession").mockImplementation(() => statSync(target).size === Buffer.byteLength(original));
      const retired: string[] = [];
      const replace = mockSessionWrites().mockImplementation(async (message, grant, _signal, _deadline, beforePrepare, _payload, receipt) => {
        beforePrepare?.();
        if (message.startsWith("archive-v1\n")) {
          const [, , , , session, , , kind, number, stamp, length, intent, ...proof] = message.split("\n");
          expect([session, kind, number, length]).toEqual([id, "link", "3", String(Buffer.byteLength(original))]);
          for (const field of [stamp, intent]) expect(field).toMatch(/^0x[\da-f]{16}:0x[\da-f]{32}:0x[\da-f]{16}$/u);
          const data = JSON.parse(readFileSync(join(dir, "sessions", ".checkpoints", `${id}.transfer`), "utf8"));
          expect(proof).toEqual([data.archive.source, data.archive.copy,
            String(data.archive.end), String(data.start), String(data.length), data.seal]);
          grant();
          linkSync(target, archive);
          receipt?.("archive-linked");
          return "C";
        }
        if (message.startsWith("checkpoint-publish-v1\n")) {
          const [, , , , session, , , kind, number, stamp, hash, source, copy, end, start, length, seal, live, saved] = message.split("\n");
          expect([session, number, stamp]).toEqual([id, "3", ""]);
          expect(live).toMatch(/^0x[\da-f]{16}:0x[\da-f]{32}:0x[\da-f]{16}$/u);
          expect(!!saved).toBe(kind === "pending");
          const path = kind === "transfer" ? join(dir, "sessions", ".checkpoints", `${id}.transfer`)
            : join(dir, "sessions", ".checkpoints", id, "history-pending.json");
          const body = JSON.stringify({ compactNum: Number(number), archive: { source, copy, end: Number(end) },
            start: Number(start), length: Number(length), seal });
          expect(hash).toBe(createHash("sha256").update(body).digest("hex"));
          grant();
          writeFileSync(path, body, { flag: "wx" });
          return "C";
        }
        if (message.startsWith("checkpoint-retire-v1\n")) {
          const [, , , , session, , , kind, number, stamp, hash, ...proof] = message.split("\n");
          expect([session, number]).toEqual([id, "3"]);
          const path = kind === "transfer" ? join(dir, "sessions", ".checkpoints", `${id}.transfer`)
            : join(dir, "sessions", ".checkpoints", id, "history-pending.json");
          const bytes = readFileSync(path);
          const data = JSON.parse(bytes.toString("utf8"));
          expect(proof).toEqual([data.archive.source, data.archive.copy,
            String(data.archive.end), String(data.start), String(data.length), data.seal]);
          expect(hash).toBe(createHash("sha256").update(bytes).digest("base64"));
          expect(stamp).toMatch(/^0x[\da-f]{16}:0x[\da-f]{32}:0x[\da-f]{16}$/u);
          grant();
          renameSync(path, `${path}.retired`);
          retired.push(kind);
          return "C";
        }
        const [kind, , , , leaf, previous, length, hash, ...rows] = message.split("\n");
        expect(leaf).toBe(id);
        if (kind === "metadata-v1") {
          const body = rows.join("\n");
          expect(previous).toBe("");
          expect(length).toBe(String(Buffer.byteLength(body)));
          expect(hash).toBe(createHash("sha256").update(body).digest("base64"));
          expect(JSON.parse(body)).toMatchObject({ checkpoints: [{ compactNum: 3 }], summaryPreamble: "summary" });
          expect(retired).toEqual(["transfer"]);
          grant();
          writeFileSync(join(dir, "sessions", `${id}.meta.json`), body, { flag: "wx" });
          return "C";
        }
        expect(kind).toBe("session-v1");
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
      expect(replace).toHaveBeenCalledTimes(7);
      expect(retired).toEqual(["transfer", "pending"]);
      expect(readFileSync(archive, "utf8")).toBe(original);
      expect(statSync(archive).nlink).toBe(1);
      expect(readFileSync(target, "utf8")).toContain("summary");
    });

    it.runIf(process.platform === "win32").each(["commit", "refuse", "lost receipt", "ledger failure"])("delegates deletion once with the transcript last on %s", async phase => {
      const projectFile = join(temp, "before.txt");
      writeFileSync(projectFile, "undo contents");
      await createCodeCheckpointTurn(() => id)("turn", createCodeCheckpointEdit(() => projectFile));
      const ledger = join(dir, "code-checkpoints", "turns.json");
      const originalLedger = readFileSync(ledger, "utf8");
      const image = join(dir, "code-checkpoints", JSON.parse(originalLedger).turns[0].changes[0].before);
      const originalImage = readFileSync(image, "utf8");
      const expectUndo = () => {
        expect(readFileSync(ledger, "utf8")).toBe(originalLedger);
        expect(readFileSync(image, "utf8")).toBe(originalImage);
      };
      const checkpoints = join(dir, "sessions", ".checkpoints");
      const folder = join(checkpoints, id);
      const snapshot = join(folder, "1.jsonl");
      mkdirSync(folder, { recursive: true });
      writeFileSync(snapshot, "original");
      const artifacts = join(dir, "sessions", id);
      const diffs = join(dir, "diff-cache", id);
      const held = join(dir, "safety-filter", createHash("sha256").update(id).digest("hex").slice(0, 32));
      for (const path of [artifacts, diffs, held]) mkdirSync(path, { recursive: true });
      const journal = join(artifacts, "turn-inflight.json");
      const diff = join(diffs, "tool.json");
      const record = join(held, "12345678-1234-1234-1234-123456789abc.json");
      for (const path of [journal, diff, record]) writeFileSync(path, "retained");
      if (phase === "refuse") writeFileSync(join(artifacts, "unexpected"), "unrelated");
      const transfer = join(checkpoints, `${id}.transfer`);
      const metadata = join(dir, "sessions", `${id}.meta.json`);
      const marker = join(dir, "sessions", `.${id}.deleted`);
      writeFileSync(transfer, "intent");
      writeFileSync(metadata, "{}");
      writeFileSync(target, `${JSON.stringify(first)}\n`);
      const replace = mockSessionWrites().mockImplementation(async (message, grant, _signal, _deadline, check) => {
        check?.();
        const fields = message.split("\n");
        if (fields[0] === "session-marker-v1") {
          expect([fields[4], fields.length]).toEqual([id, 8]);
          expect(fields[7]).not.toBe("");
          grant();
          if (fields[5] === "mark") {
            expect(fields[6]).toBe("");
            writeFileSync(marker, "true\n", { flag: "wx" });
          } else {
            expect(fields[5]).toBe("clear");
            expect(fields[6]).not.toBe("");
            renameSync(marker, `${marker}.cleared`);
          }
          return "C";
        }
        expect([fields[0], fields[4], fields.length]).toEqual(["session-delete-v2", id, 17]);
        for (const index of [5, 7, 8, 9, 10, 11, 12, 14, 16]) expect(fields[index]).toMatch(/^0x[\da-f]{16}:0x[\da-f]{32}:0x[\da-f]{16}$/u);
        for (const index of [6, 13, 15]) expect(fields[index]).toMatch(/^0x[\da-f]{16}:0x[\da-f]{32}$/u);
        for (const path of [journal, diff, record]) expect(readFileSync(path, "utf8")).toBe("retained");
        expect(readFileSync(snapshot, "utf8")).toBe("original");
        expect(readFileSync(marker, "utf8")).toBe("true\n");
        expectUndo();
        if (phase === "refuse") {
          expect(readFileSync(join(artifacts, "unexpected"), "utf8")).toBe("unrelated");
          throw new Error("refused");
        }
        grant();
        for (const path of [diffs, held, folder, artifacts, transfer, metadata, target]) renameSync(path, `${path}.removed`);
        if (phase === "lost receipt") throw new Error("lost");
        return "C";
      });
      if (phase === "ledger failure") vi.spyOn(undo, "deleteCodeCheckpoints").mockRejectedValueOnce(new Error("ledger locked"));
      const deletion = repository.deleteSession(id);
      if (phase === "commit") await deletion;
      else if (phase === "refuse") await expect(deletion).rejects.toThrow("refused");
      else if (phase === "ledger failure") await expect(deletion).rejects.toThrow("ledger locked");
      else await expect(deletion).rejects.toMatchObject({ code: "AVE_RENAME_UNCONFIRMED" });
      const requests = replace.mock.calls.map(([message]) => message.split("\n"));
      expect(requests.map(([kind]) => kind)).toEqual(phase === "refuse"
        ? ["session-marker-v1", "session-delete-v2", "session-marker-v1"]
        : ["session-marker-v1", "session-delete-v2"]);
      if (phase === "refuse") expect(requests[2][6]).toBe(requests[1][5]);
      expect(existsSync(marker)).toBe(phase !== "refuse");
      for (const path of [journal, diff, record, snapshot, transfer, metadata, target]) expect(existsSync(path)).toBe(phase === "refuse");
      if (phase !== "commit") expectUndo();
      if (phase === "refuse") {
        expect(readFileSync(target, "utf8")).toBe(`${JSON.stringify(first)}\n`);
        return;
      }
      if (phase !== "commit") {
        expect(repository.wasSessionDeleted(id)).toBe(true);
        replace.mockImplementation(async (message, grant) => {
          const fields = message.split("\n");
          expect(fields[4]).toBe(id);
          if (fields[0] === "session-marker-v1") {
            if (fields[5] === "clear") {
              expect(existsSync(image)).toBe(false);
              grant();
              renameSync(marker, `${marker}.cleared`);
              return "C";
            }
            expect(fields[5]).toBe("mark");
            expect(fields[6]).not.toBe("");
            expect(fields[7]).toBe("");
          } else {
            expect(fields[0]).toBe("session-delete-v2");
            expect(fields[9]).toBe("");
          }
          expectUndo();
          grant();
          return "C";
        });
        const restarted = new WindowsSessionRepository({ aveDir: dir });
        try {
          await expect(restarted.recoverSessionDeletion(id)).resolves.toBe(true);
          expect(existsSync(marker)).toBe(true);
          await restarted.pruneSessionDeletionMarkers(new Set(), id);
          expect(existsSync(marker)).toBe(false);
        } finally { restarted.closeSearchIndex(); }
      }
      expect(JSON.parse(readFileSync(ledger, "utf8")).turns).toEqual([]);
      expect(existsSync(image)).toBe(false);
    });

    it.runIf(process.platform === "win32")("keeps the deletion intent when undo cleanup fails before the first transcript", async () => {
      const marker = join(dir, "sessions", `.${id}.deleted`);
      const replace = mockSessionWrites().mockImplementation(async (message, grant) => {
        const fields = message.split("\n");
        if (fields[0] === "session-marker-v1") {
          expect(fields[5]).toBe("mark");
          expect(fields[7]).toBe("");
          grant();
          writeFileSync(marker, "true\n", { flag: "wx" });
        } else {
          expect(fields[0]).toBe("session-delete-v2");
          expect(fields[9]).toBe("");
          grant();
        }
        return "C";
      });
      vi.spyOn(undo, "deleteCodeCheckpoints").mockRejectedValueOnce(new Error("ledger locked"));
      await expect(repository.deleteSession(id)).rejects.toThrow("ledger locked");
      expect(replace).toHaveBeenCalledTimes(2);
      expect(repository.wasSessionDeleted(id)).toBe(true);
      expect(readFileSync(marker, "utf8")).toBe("true\n");
    });

    function checkpointDeletion() {
      const remove = bindWindowsSessionDeletion(dir, id);
      if (!remove) throw new Error("Missing session deletion authority");
      return remove;
    }

    it.runIf(process.platform === "win32")("reclaims expired checkpoint leases without creating missing snapshots before deletion", async () => {
      const folder = join(dir, "sessions", ".checkpoints", id);
      const snapshot = join(folder, "1.jsonl");
      const missing = join(folder, "2.jsonl");
      mkdirSync(folder, { recursive: true });
      writeFileSync(snapshot, "history");
      const staged = [join(folder, ".session.0123456789ab4def8123456789abcdef.tmp"),
        join(folder, ".archive.123456789abc4defa123456789abcdef.tmp")];
      for (const file of staged) writeFileSync(file, "partial");
      for (const lock of [`${snapshot}.lock`, `${missing}.lock`]) {
        mkdirSync(lock);
        utimesSync(lock, 946684800, 946684800);
      }
      const write = mockSessionWrites().mockImplementation(async (message, grant, _signal, _deadline, check) => {
        check?.();
        const fields = message.split("\n");
        expect(fields[0]).toBe("session-delete-v2");
        const info = windowsHandleMetadata(folder, true);
        if (!info) throw new Error("Missing checkpoint directory evidence");
        expect(fields[10]).toBe([info.volumeSerial, info.fileId, info.changeTime].join(":"));
        expect(existsSync(`${snapshot}.lock`)).toBe(false);
        expect(existsSync(`${missing}.lock`)).toBe(false);
        expect(existsSync(missing)).toBe(false);
        expect(readFileSync(snapshot, "utf8")).toBe("history");
        for (const file of staged) expect(readFileSync(file, "utf8")).toBe("partial");
        grant();
        return "C";
      });
      await checkpointDeletion()();
      expect(write).toHaveBeenCalledOnce();
    });

    it.runIf(process.platform === "win32")("leaves unknown files for owner validation after checkpoint lease recovery", async () => {
      const folder = join(dir, "sessions", ".checkpoints", id);
      const lease = join(folder, "1.jsonl.lock");
      const unrelated = join(folder, "unknown.txt");
      mkdirSync(lease, { recursive: true });
      utimesSync(lease, 946684800, 946684800);
      writeFileSync(unrelated, "mine");
      const write = mockSessionWrites().mockRejectedValue(new Error("Unrecognized checkpoint file"));
      await expect(checkpointDeletion()()).rejects.toThrow();
      expect(write).toHaveBeenCalledOnce();
      expect(existsSync(lease)).toBe(false);
      expect(readFileSync(unrelated, "utf8")).toBe("mine");
    });

    it.runIf(process.platform === "win32").each(["fresh", "renewed", "unknown", "nonempty", "junction", "new snapshot", "replaced snapshot", "owner lost"])(
      "does not approve deletion after an unsafe checkpoint lease (%s)", async mode => {
        const folder = join(dir, "sessions", ".checkpoints", id);
        const snapshot = join(folder, "1.jsonl");
        const lease = join(folder, mode === "unknown" ? "01.jsonl.lock" : "2.jsonl.lock");
        const unrelated = join(temp, "unrelated");
        mkdirSync(folder, { recursive: true });
        writeFileSync(snapshot, "history");
        if (mode === "junction") {
          mkdirSync(unrelated);
          utimesSync(unrelated, 946684800, 946684800);
          await fsPromises.symlink(unrelated, lease, "junction");
        } else {
          mkdirSync(lease);
          if (mode === "nonempty") writeFileSync(join(lease, "keep"), "mine");
          if (mode !== "fresh") utimesSync(lease, 946684800, 946684800);
        }
        const write = mockSessionWrites();
        try {
          const remove = checkpointDeletion()();
          if (mode === "renewed") utimesSync(lease, new Date(), new Date());
          if (mode === "new snapshot") writeFileSync(join(folder, "3.jsonl"), "late");
          if (mode === "replaced snapshot") {
            renameSync(snapshot, join(temp, "prior.jsonl"));
            writeFileSync(snapshot, "later");
          }
          if (mode === "owner lost") vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
          await expect(remove).rejects.toThrow();
          expect(write).not.toHaveBeenCalled();
          expect(existsSync(join(folder, "2.jsonl"))).toBe(false);
          expect(readFileSync(snapshot, "utf8")).toBe(mode === "replaced snapshot" ? "later" : "history");
          if (mode !== "new snapshot" && mode !== "replaced snapshot") expect(existsSync(lease)).toBe(true);
          if (mode === "nonempty") expect(readFileSync(join(lease, "keep"), "utf8")).toBe("mine");
          if (mode === "new snapshot") expect(readFileSync(join(folder, "3.jsonl"), "utf8")).toBe("late");
        } finally {
          if (mode === "junction") await fsPromises.unlink(lease);
        }
      });

    it.runIf(process.platform === "win32")("rejects a checkpoint junction before deleting any artifacts", async () => {
      const sessions = join(dir, "sessions");
      const marker = join(sessions, `.${id}.deleted`);
      const checkpoints = join(sessions, ".checkpoints");
      const folder = join(checkpoints, id);
      const unrelated = join(temp, "unrelated");
      mkdirSync(unrelated);
      mkdirSync(checkpoints, { recursive: true });
      writeFileSync(join(unrelated, "1.jsonl"), "history");
      writeFileSync(target, "original");
      await fsPromises.symlink(unrelated, folder, "junction");
      try {
        const replace = mockSessionWrites().mockImplementation(async (message, grant) => {
          const fields = message.split("\n");
          expect(fields[0]).toBe("session-marker-v1");
          grant();
          if (fields[5] === "mark") writeFileSync(marker, "true\n", { flag: "wx" });
          else renameSync(marker, `${marker}.cleared`);
          return "C";
        });
        await expect(repository.deleteSession(id)).rejects.toThrow("Unverified journal directory");
        expect(replace.mock.calls.map(([message]) => message.split("\n")[5])).toEqual(["mark", "clear"]);
        expect(readFileSync(target, "utf8")).toBe("original");
        expect(readFileSync(join(folder, "1.jsonl"), "utf8")).toBe("history");
      } finally {
        await fsPromises.unlink(folder);
      }
    });

    it.runIf(process.platform === "win32")("blocks deletion when permission to publish the marker is withdrawn", async () => {
      writeFileSync(target, "unchanged");
      const replace = mockSessionWrites().mockImplementation(async (message, grant) => {
        expect(message.split("\n")[5]).toBe("mark");
        vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
        grant();
        return "C";
      });
      await expect(repository.deleteSession(id)).rejects.toThrow("Session owner changed");
      expect(replace).toHaveBeenCalledOnce();
      expect(readFileSync(target, "utf8")).toBe("unchanged");
      expect(existsSync(join(dir, "sessions", `.${id}.deleted`))).toBe(false);
    });

    it.runIf(process.platform === "win32").each(["recover", "prune"])("retains the exact marker on refused %s until the owner clears it", async phase => {
      const marker = join(dir, "sessions", `.${id}.deleted`);
      writeFileSync(marker, "true\n");
      if (phase === "recover") writeFileSync(target, "interrupted");
      let allowed = false;
      const replace = mockSessionWrites().mockImplementation(async (message, grant) => {
        const fields = message.split("\n");
        expect([fields[0], fields[4], fields[5]]).toEqual(["session-marker-v1", id, "clear"]);
        expect(fields[6]).not.toBe("");
        expect(Boolean(fields[7])).toBe(phase === "recover");
        if (!allowed) throw new Error("refused");
        grant();
        renameSync(marker, `${marker}.cleared`);
        return "C";
      });
      await repository.pruneSessionDeletionMarkers(new Set([id]));
      expect(replace).not.toHaveBeenCalled();
      if (phase === "recover") await expect(repository.recoverSessionDeletion(id)).rejects.toThrow("refused");
      else await repository.pruneSessionDeletionMarkers(new Set());
      expect(readFileSync(marker, "utf8")).toBe("true\n");
      allowed = true;
      if (phase === "recover") await expect(repository.recoverSessionDeletion(id)).resolves.toBe(false);
      else await repository.pruneSessionDeletionMarkers(new Set());
      expect(replace).toHaveBeenCalledTimes(2);
      expect(existsSync(marker)).toBe(false);
      if (phase === "recover") expect(readFileSync(target, "utf8")).toBe("interrupted");
    });

    it.runIf(process.platform === "win32").each(["replacement", "owner loss", "refused", "inline", "stream"])(
      "publishes a compact snapshot only through the original writer (%s)", async phase => {
        const folder = join(dir, "sessions", ".checkpoints", id);
        mkdirSync(folder, { recursive: true });
        const path = join(folder, "3.jsonl");
        const prior = '{"before":true}\n';
        if (phase !== "stream") writeFileSync(path, prior);
        const epoch = vi.spyOn(core, "profileEpoch", "get").mockReturnValue(1);
        const row = phase === "stream" ? { ...first, content: "a".repeat(1024 * 1024) } : first;
        class Store extends WindowsSessionRepository {
          protected override async prepareSessionMessagesForDisk(session: string, messages: unknown[]) {
            const result = await super.prepareSessionMessagesForDisk(session, messages);
            if (phase === "replacement") {
              renameSync(path, join(folder, "before.jsonl"));
              writeFileSync(path, "other");
            }
            if (phase === "owner loss") epoch.mockReturnValue(2);
            return result;
          }
        }
        const store = new Store({ aveDir: dir });
        const replace = mockSessionWrites().mockImplementation(async (message, grant, _signal, _limit, before, upload) => {
          before?.();
          const [kind, sid, root, sessions, session, checkpoints, child, num, old, size, hash, ...body] = message.split("\n");
          expect(kind).toBe(phase === "stream" ? "snapshot-stream-v1" : "snapshot-v1");
          expect([sid, root, sessions, checkpoints, child].every(Boolean)).toBe(true);
          expect([session, num, !!old]).toEqual([id, "3", phase !== "stream"]);
          const lines = upload ?? body.join("\n");
          expect(JSON.parse(lines)).toMatchObject(row);
          expect(size).toBe(String(Buffer.byteLength(lines)));
          expect(hash).toBe(createHash("sha256").update(lines).digest("base64"));
          if (phase === "refused") throw new Error("refused");
          grant();
          writeFileSync(path, lines);
          return "C";
        });
        try {
          const result = store.saveCheckpointSnapshot(id, 3, [row]);
          if (phase === "inline" || phase === "stream") {
            await result;
            expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject(row);
          } else {
            await expect(result).rejects.toThrow();
            expect(readFileSync(path, "utf8")).toBe(phase === "replacement" ? "other" : prior);
          }
          expect(replace).toHaveBeenCalledTimes(phase === "replacement" || phase === "owner loss" ? 0 : 1);
        } finally {
          store.closeSearchIndex();
        }
      },
    );

    it.runIf(process.platform === "win32")("preserves the bound snapshot when the core refuses retirement", async () => {
      const folder = join(dir, "sessions", ".checkpoints", id);
      mkdirSync(folder, { recursive: true });
      const snapshot = join(folder, "3.jsonl");
      writeFileSync(snapshot, "original");
      const bind = bindWindowsCheckpointRetirement(dir, id, () => {});
      if (!bind) throw new Error("Expected a checkpoint owner");
      const retire = bind("snapshot", 3);
      const replace = mockSessionWrites().mockImplementationOnce(async () => { throw new Error("denied"); });
      await expect(retire()).rejects.toThrow();
      expect(replace).toHaveBeenCalledOnce();
      const fields = replace.mock.calls[0][0].split("\n");
      expect([fields[0], fields[4], ...fields.slice(7, 9), fields[10]]).toEqual(["checkpoint-retire-v1", id, "snapshot", "3", ""]);
      expect(readFileSync(snapshot, "utf8")).toBe("original");
    });

    it.runIf(process.platform === "win32")("rejects ungranted links and rechecks the pair before an oversized replacement", async () => {
      const folder = join(dir, "sessions", ".checkpoints", id);
      mkdirSync(folder, { recursive: true });
      const archive = join(folder, "3.jsonl");
      writeFileSync(target, `${JSON.stringify(first)}\n`);
      linkSync(target, archive);
      const replace = mockSessionWrites();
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
      const replace = mockSessionWrites();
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
      const replace = mockSessionWrites().mockImplementation(async (_message, grant, _signal, _deadline, beforePrepare) => {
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

    it.runIf(process.platform === "win32").each(["transient", "twice", "granted", "owner lost"])(
      "limits recovery of a first input to a single pre-grant retry (%s)", async phase => {
        const replace = mockSessionWrites();
        replace.mockImplementation(async (message, grant) => {
          if (phase === "transient" && replace.mock.calls.length === 2) {
            grant();
            writeFileSync(target, message.split("\n").slice(8).join("\n"));
            return "C";
          }
          if (phase === "granted") grant();
          if (phase === "owner lost") setAveHomeConfigurationOwner(undefined);
          throw Object.assign(new Error("interrupted"), { code: "EINTR" });
        });
        const pending = repository.saveSession(id, [first], "before-journal");
        if (phase === "transient") {
          await pending;
          expect(repository.loadSession(id)).toEqual([first]);
        } else {
          await expect(pending).rejects.toThrow();
          expect(existsSync(target)).toBe(false);
        }
        expect(replace).toHaveBeenCalledTimes(phase === "transient" || phase === "twice" ? 2 : 1);
        expect(repository.claimUnsavedNotice(id)).toBe(phase !== "transient");
      },
    );

    it.runIf(process.platform === "win32").each(["before", "after"])("restores a lost input grant %s rename by verification only", async phase => {
      let held = true;
      let epoch = 1;
      vi.spyOn(core, "ownsProfile", "get").mockImplementation(() => held);
      vi.spyOn(core, "profileEpoch", "get").mockImplementation(() => epoch);
      vi.spyOn(core, "profileRestored").mockImplementation(async () => {
        epoch = 2;
        held = true;
        return true;
      });
      const replace = mockSessionWrites().mockImplementation(async (message, grant) => {
        grant();
        if (phase === "after") writeFileSync(target, message.split("\n").slice(8).join("\n"));
        held = false;
        throw new Error("lost after grant");
      });
      const save = repository.saveSession(id, [first], "before-journal");
      if (phase === "after") {
        await save;
        expect(repository.loadSession(id)).toEqual([first]);
      } else {
        await expect(save).rejects.toThrow("Unable to save session input");
        expect(existsSync(target)).toBe(false);
      }
      expect(epoch).toBe(2);
      expect(replace).toHaveBeenCalledTimes(1);
      if (phase === "before") {
        // A separate, successful answer save clears the pending input warning.
        replace.mockImplementationOnce(async (message, grant) => {
          grant();
          writeFileSync(target, message.split("\n").slice(8).join("\n"));
          return "C";
        });
        await repository.saveSession(id, [first, second]);
        expect(repository.claimUnsavedNotice(id)).toBe(false);
        expect(repository.loadSession(id)).toEqual([first, second]);
      }
    });

    it.runIf(process.platform === "win32").each(["before", "after"])("saves again in the same session when the core died %s the rename", async phase => {
      let epoch = 1;
      let held = true;
      vi.spyOn(core, "ownsProfile", "get").mockImplementation(() => held);
      vi.spyOn(core, "profileEpoch", "get").mockImplementation(() => epoch);
      const restored = vi.spyOn(core, "profileRestored").mockImplementation(async () => {
        epoch = 2;
        held = true;
        return held;
      });
      const commit = (message: string) => writeFileSync(target, message.split("\n").slice(8).join("\n"));
      const replace = mockSessionWrites().mockImplementation(async (message, grant) => {
        grant();
        if (epoch === 1) {
          if (phase === "after") commit(message);
          held = false;
          throw new Error("Core process lost");
        }
        commit(message);
        return "C";
      });
      await repository.saveSession(id, [first, second]);
      expect(repository.loadSession(id)).toEqual([first, second]);
      // A whole save starts over with what is on disk. No request is sent twice.
      expect(replace).toHaveBeenCalledTimes(phase === "after" ? 1 : 2);
      expect(repository.claimUnsavedNotice(id)).toBe(false);
      held = false;
      await repository.saveSession(id, [first]);
      expect(restored).toHaveBeenCalledTimes(2);
      expect(repository.loadSession(id)).toEqual([first]);
    });

    it.runIf(process.platform === "win32")("leaves the source intact when the search repair grant is withdrawn", async () => {
      const marker = join(dir, "sessions", ".search-repair.json");
      const saved = `${JSON.stringify(first)}\n`;
      writeFileSync(target, saved);
      const prepare = vi.spyOn(core, "replaceConfiguration").mockImplementation(async (message, grant) => {
        expect(message.startsWith("search-repair-v1\n")).toBe(true);
        setAveHomeConfigurationOwner(undefined);
        grant();
        throw new Error("Unexpected grant");
      });
      await expect(repository.saveSession(id, [first, second])).rejects.toThrow();
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(prepare.mock.calls[0]?.[1]).toThrow();
      expect(readFileSync(target, "utf8")).toBe(saved);
      expect(existsSync(marker)).toBe(false);
    });

    it.runIf(process.platform === "win32")("reports a conversation that cannot be saved once until a save works", async () => {
      const write = mockSessionWrites();
      const held = vi.spyOn(core, "ownsProfile", "get").mockReturnValue(false);
      vi.spyOn(core, "profileRestored").mockResolvedValue(false);
      writeFileSync(target, `${JSON.stringify(first)}\n`);
      for (const told of [true, false]) {
        await expect(repository.saveSession(id, [first])).rejects.toThrow();
        expect(repository.claimUnsavedNotice(id)).toBe(told);
      }
      held.mockReturnValue(true);
      await repository.saveSession(id, [first]);
      expect(write).not.toHaveBeenCalled();
      expect(readFileSync(join(dir, "sessions", ".search-repair.json"), "utf8")).toBe("true\n");
      expect(repository.claimUnsavedNotice(id)).toBe(false);
      held.mockReturnValue(false);
      await expect(repository.saveSession(id, [first])).rejects.toThrow();
      expect(repository.claimUnsavedNotice(id)).toBe(true);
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
    expect(metadataIfReadable(reopened.readSessionMetadataStrict(sessionId))).toMatchObject({ sessionKind: "main", title: "Saved conversation" });
    expect(reopened.listSessions()).toMatchObject([{ id: sessionId, title: "Saved conversation" }]);

    await reopened.saveCheckpointSnapshot(sessionId, 1, [first]);
    expect(reopened.loadCheckpointSnapshot(sessionId, 1)).toEqual([first]);
    await reopened.deleteSession(sessionId);
    expect(reopened.loadCheckpointSnapshot(sessionId, 1)).toBeNull();
    expect(repository.loadSession(sessionId)).toBeNull();
    expect(metadataIfReadable(repository.readSessionMetadataStrict(sessionId))).toBeNull();
    expect(repository.listSessions()).toEqual([]);
    reopened.closeSearchIndex();
  });
});
