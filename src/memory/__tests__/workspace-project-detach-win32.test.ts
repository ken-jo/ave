import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { placeWindowsProjectRoots } from "../../__tests__/support/windows-project-roots.js";

import { MemoryManager } from "../memory-manager.js";
import type { SessionMetadata } from "../session-repository.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";
import { SessionSearchIndex } from "../session-search-index.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { seedSession } from "./workspace-project-detach-fixtures.js";
import { metadataIfReadable } from "../session-metadata-read.js";

vi.mock("node:fs", { spy: true });

withSourceHostResources();

const SESSION_A = "6b010d95-2319-4c22-80b1-87fbf1568da3";
const SESSION_B = "93751cfb-3595-44b7-816f-04ec4745b7c9";
const SESSION_OTHER = "a94ace0c-e21b-4190-864c-332f9298bf79";
const ROOT = "C:\\Work\\Alpha";

let dir: string;
let memory: MemoryManager;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-workspace-detach-"));
  memory = new MemoryManager({ aveDir: dir, createSessionRepository: aveDir => new WindowsSessionRepository({ aveDir }) });
});

afterEach(async () => {
  memory.sessions.closeSearchIndex();
  await cleanupTmpDir(dir);
});

describe("MemoryManager workspace project detachment", () => {
  it("counts, writing nothing, exactly the conversations the detach then unlinks (removal preview)", async () => {
    placeWindowsProjectRoots();
    await seedSession(memory, dir, SESSION_A, ROOT, "alpha-a");
    await seedSession(memory, dir, SESSION_B, "c:/work/alpha/", "alpha-b");
    await seedSession(memory, dir, SESSION_OTHER, "C:\\Work\\Alpha\\child", "alpha-child");
    const before = readFileSync(join(dir, "sessions", `${SESSION_A}.meta.json`), "utf-8");

    const counted = memory.sessions.countSessionsInProject(ROOT);
    expect(readFileSync(join(dir, "sessions", `${SESSION_A}.meta.json`), "utf-8")).toBe(before);

    await expect(memory.sessions.detachSessionsFromProject(ROOT)).resolves.toBe(counted);
    expect(counted).toBe(2);
    expect(memory.sessions.countSessionsInProject(ROOT)).toBe(0);
  });

  it("preserves JSONL and unrelated metadata while detaching matching path variants", async () => {
    placeWindowsProjectRoots();
    const originalA = await seedSession(memory, dir, SESSION_A, ROOT, "alpha-a");
    const originalB = await seedSession(memory, dir, SESSION_B, "c:/work/alpha/", "alpha-b");
    await seedSession(memory, dir, SESSION_OTHER, "C:\\Work\\Beta", "beta");

    expect(memory.sessions.searchSessions(`message-${SESSION_A}`, { projectRoot: ROOT })).toHaveLength(1);
    await expect(memory.sessions.detachSessionsFromProject(ROOT)).resolves.toBe(2);
    await expect(memory.sessions.detachSessionsFromProject(ROOT)).resolves.toBe(0);

    expect(memory.sessions.searchSessions(`message-${SESSION_A}`, { projectRoot: ROOT })).toHaveLength(0);
    expect(memory.sessions.searchSessions(`message-${SESSION_A}`)).toHaveLength(1);
    expect(readFileSync(join(dir, "sessions", `${SESSION_A}.jsonl`), "utf-8")).toBe(originalA);
    expect(readFileSync(join(dir, "sessions", `${SESSION_B}.jsonl`), "utf-8")).toBe(originalB);
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))).toMatchObject({ title: "alpha-a" });
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))?.projectRoot).toBeUndefined();
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))?.projectName).toBeUndefined();
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_OTHER))?.projectRoot).toBe("C:\\Work\\Beta");
    expect(memory.sessions.searchSessions(`message-${SESSION_OTHER}`, {
      projectRoot: "C:\\Work\\Beta",
    })).toHaveLength(1);

    const raw = JSON.parse(
      readFileSync(join(dir, "sessions", `${SESSION_A}.meta.json`), "utf-8"),
    ) as Record<string, unknown>;
    expect(raw.customFutureField).toEqual({ preserved: true });
  });

  it("keeps old sessions detached after re-add while allowing new sessions to use the root", async () => {
    await seedSession(memory, dir, SESSION_A, ROOT, "alpha");
    const stale = metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A));
    expect.assert(stale);

    await memory.sessions.detachSessionsFromProject(ROOT);
    await memory.sessions.saveSessionMetadata(SESSION_A, { ...stale, title: "late" });
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))?.projectRoot).toBeUndefined();

    memory.sessions.allowProjectRoot(ROOT);
    await memory.sessions.saveSessionMetadata(SESSION_A, stale);
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))?.projectRoot).toBeUndefined();

    await memory.sessions.saveSession(SESSION_B, [{ role: "user", content: "new-after-readd" }]);
    await memory.sessions.saveSessionMetadata(SESSION_B, {
      sessionKind: "main",
      projectRoot: ROOT,
      projectName: "Alpha",
    });
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_B))?.projectRoot).toBe(ROOT);
  });

  it("tombstones a session whose first stale metadata write arrives while the root is absent", async () => {
    await memory.sessions.saveSession(SESSION_A, [{ role: "user", content: "active-before-removal" }]);
    await memory.sessions.detachSessionsFromProject(ROOT);

    const stale: SessionMetadata = {
      sessionKind: "main",
      projectRoot: ROOT,
      projectName: "Alpha",
      title: "late",
    };
    await memory.sessions.saveSessionMetadata(SESSION_A, stale);
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))?.projectRoot).toBeUndefined();

    memory.sessions.allowProjectRoot(ROOT);
    await memory.sessions.saveSessionMetadata(SESSION_A, stale);
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))?.projectRoot).toBeUndefined();
  });

  it("cancels a detached wire task while preserving its host-visible identity", async () => {
    const originSessionId = "de1234a4-c30f-4aa2-82f2-e0bee683cd70";
    const wireMetadata: SessionMetadata = {
      sessionKind: "subagent",
      projectRoot: ROOT,
      projectName: "Alpha",
      sourceTools: ["noop"],
      originSessionId,
      a2aWireHandlerId: "wire-handler",
      a2aWireInternalOrigin: originSessionId,
      subAgentTitle: "wire task",
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "question",
      subAgentSuspensionPrompt: "Continue?",
    };
    await memory.sessions.saveSession(SESSION_A, [{ role: "user", content: "wire transcript" }]);
    await memory.sessions.saveSessionMetadata(SESSION_A, wireMetadata);
    const transcript = readFileSync(
      join(dir, "sessions", `${SESSION_A}.jsonl`),
      "utf-8",
    );

    await expect(memory.sessions.detachSessionsFromProject(ROOT)).resolves.toBe(1);

    const assertDetachedWireTask = (): void => {
      const metadata = metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A));
      expect(metadata).toMatchObject({
        sessionKind: "subagent",
        originSessionId,
        a2aWireHandlerId: "wire-handler",
        a2aWireInternalOrigin: originSessionId,
        sourceTools: ["noop"],
        subAgentTaskState: "TASK_STATE_CANCELED",
      });
      expect(metadata?.projectRoot).toBeUndefined();
      expect(metadata?.projectName).toBeUndefined();
      expect(metadata?.subAgentSuspensionReason).toBeUndefined();
      expect(metadata?.subAgentSuspensionPrompt).toBeUndefined();
    };
    assertDetachedWireTask();
    expect(readFileSync(join(dir, "sessions", `${SESSION_A}.jsonl`), "utf-8"))
      .toBe(transcript);

    memory.sessions.allowProjectRoot(ROOT);
    await memory.sessions.saveSessionMetadata(SESSION_A, wireMetadata);
    assertDetachedWireTask();

    memory.sessions.closeSearchIndex();
    memory = new MemoryManager({ aveDir: dir, createSessionRepository: aveDir => new WindowsSessionRepository({ aveDir }) });
    assertDetachedWireTask();
  });

  it.each([
    "TASK_STATE_COMPLETED",
    "TASK_STATE_FAILED",
    "TASK_STATE_REJECTED",
    "TASK_STATE_CANCELED",
  ] as const)("preserves the first terminal wire outcome after detach and stale writes (%s)", async (
    terminalState,
  ) => {
    const originSessionId = "a6ae42cf-e89d-45ff-8536-7b7dc55e4a1a";
    const terminalMetadata: SessionMetadata = {
      sessionKind: "subagent",
      projectRoot: ROOT,
      projectName: "Alpha",
      sourceTools: ["noop"],
      originSessionId,
      a2aWireHandlerId: "wire-terminal-handler",
      a2aWireInternalOrigin: originSessionId,
      subAgentTitle: "terminal wire task",
      subAgentTaskState: terminalState,
    };
    await memory.sessions.saveSession(SESSION_A, [{ role: "user", content: "terminal transcript" }]);
    await memory.sessions.saveSessionMetadata(SESSION_A, terminalMetadata);

    await expect(memory.sessions.detachSessionsFromProject(ROOT)).resolves.toBe(1);
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))).toMatchObject({
      projectRoot: undefined,
      a2aWireHandlerId: "wire-terminal-handler",
      subAgentTaskState: terminalState,
    });

    memory.sessions.allowProjectRoot(ROOT);
    await memory.sessions.saveSessionMetadata(SESSION_A, {
      ...terminalMetadata,
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "question",
      subAgentSuspensionPrompt: "stale writer",
    });
    const afterStaleWrite = metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A));
    expect(afterStaleWrite).toMatchObject({
      projectRoot: undefined,
      a2aWireHandlerId: "wire-terminal-handler",
      subAgentTaskState: terminalState,
    });
    expect(afterStaleWrite?.subAgentSuspensionReason).toBeUndefined();
    expect(afterStaleWrite?.subAgentSuspensionPrompt).toBeUndefined();
  });

  it.each([
    "TASK_STATE_COMPLETED",
    "TASK_STATE_FAILED",
    "TASK_STATE_REJECTED",
    "TASK_STATE_CANCELED",
  ] as const)("accepts a rootless terminal wire record (%s)", async (terminalState) => {
    const originSessionId = "5875f03b-d5c6-4758-8d4a-1dd8c059bea0";
    await memory.sessions.saveSessionMetadata(SESSION_A, {
      sessionKind: "subagent",
      sourceTools: [],
      originSessionId,
      a2aWireHandlerId: "rootless-wire-handler",
      a2aWireInternalOrigin: originSessionId,
      subAgentTitle: "rootless terminal",
      subAgentTaskState: terminalState,
    });

    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))).toMatchObject({
      projectRoot: undefined,
      sourceTools: [],
      a2aWireHandlerId: "rootless-wire-handler",
      subAgentTaskState: terminalState,
    });
  });

  it("does not treat explicitly undefined wire fields as a wire binding", async () => {
    await memory.sessions.saveSession(SESSION_A, [{ role: "user", content: "ordinary sub-agent" }]);
    await memory.sessions.saveSessionMetadata(SESSION_A, {
      sessionKind: "subagent",
      projectRoot: ROOT,
      sourceTools: ["noop"],
      originSessionId: "900abcdb-a00b-4967-8f4d-12ad8d6ba5ca",
      a2aWireHandlerId: undefined,
      a2aWireInternalOrigin: undefined,
      subAgentTitle: "ordinary sub-agent",
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "question",
      subAgentSuspensionPrompt: "ordinary question",
    });

    await expect(memory.sessions.detachSessionsFromProject(ROOT)).resolves.toBe(1);
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))).toMatchObject({
      projectRoot: undefined,
      a2aWireHandlerId: undefined,
      a2aWireInternalOrigin: undefined,
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "question",
      subAgentSuspensionPrompt: "ordinary question",
    });
  });

  it("refuses to restore metadata for a deleted detached session", async () => {
    const originSessionId = "de9fa73e-4c21-40d7-839f-4fe4c6652c73";
    await memory.sessions.saveSessionMetadata(SESSION_A, {
      sessionKind: "subagent",
      projectRoot: ROOT,
      sourceTools: ["noop"],
      originSessionId,
      a2aWireHandlerId: "wire-delete-handler",
      a2aWireInternalOrigin: originSessionId,
      subAgentTitle: "wire delete",
      subAgentTaskState: "TASK_STATE_COMPLETED",
    });
    await memory.sessions.detachSessionsFromProject(ROOT);
    memory.sessions.allowProjectRoot(ROOT);
    await memory.sessions.deleteSession(SESSION_A);

    const replacement = { sessionKind: "main" as const, projectRoot: ROOT, title: "replacement" };
    await expect(memory.sessions.saveSessionMetadata(SESSION_A, replacement)).rejects.toThrow("Conversation was deleted");
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))).toBeNull();
    await memory.sessions.saveSessionMetadata(SESSION_B, replacement);
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_B))).toMatchObject(replacement);
  });

  it("fails closed when matching metadata has a partial wire identity", async () => {
    await seedSession(memory, dir, SESSION_A, ROOT, "partial-wire");
    const metadataPath = join(dir, "sessions", `${SESSION_A}.meta.json`);
    const raw = JSON.parse(readFileSync(metadataPath, "utf-8")) as Record<string, unknown>;
    writeFileSync(
      metadataPath,
      JSON.stringify({
        ...raw,
        sessionKind: "subagent",
        sourceTools: ["noop"],
        originSessionId: "de1234a4-c30f-4aa2-82f2-e0bee683cd70",
        a2aWireHandlerId: "wire-handler",
        subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      }),
      "utf-8",
    );

    await expect(memory.sessions.detachSessionsFromProject(ROOT)).rejects.toMatchObject({
      code: "SESSION_METADATA_INVALID",
    });
  });

  it("preflights every metadata file before rewriting any matching session", async () => {
    await seedSession(memory, dir, SESSION_A, ROOT, "valid-first");
    await seedSession(memory, dir, SESSION_B, ROOT, "malformed-second");
    writeFileSync(
      join(dir, "sessions", `${SESSION_B}.meta.json`),
      `{"projectRoot":${JSON.stringify(ROOT)},`,
      "utf8",
    );

    await expect(memory.sessions.detachSessionsFromProject(ROOT)).rejects.toMatchObject({
      code: "SESSION_METADATA_INVALID",
    });

    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))?.projectRoot).toBe(ROOT);
    expect(memory.sessions.searchSessions(`message-${SESSION_A}`, { projectRoot: ROOT }))
      .toHaveLength(1);
  });

  it("repairs every FTS row on a zero-change detach retry", async () => {
    await seedSession(memory, dir, SESSION_A, ROOT, "stale-index");
    await expect(memory.sessions.detachSessionsFromProject(ROOT)).resolves.toBe(1);
    const searchIndex = (memory.sessions as unknown as {
      searchIndex: {
        open(): boolean;
        close(): void;
        upsertSession(input: {
          sessionId: string;
          content: string;
          timestamp: string;
          sessionKind: "main";
          projectRoot: string;
          title: string;
        }): void;
      };
    }).searchIndex;
    expect(searchIndex.open()).toBe(true);
    searchIndex.upsertSession({
      sessionId: SESSION_A,
      content: `message-${SESSION_A}`,
      timestamp: new Date().toISOString(),
      sessionKind: "main",
      projectRoot: ROOT,
      title: "stale-index",
    });
    searchIndex.close();
    expect(memory.sessions.searchSessions(`message-${SESSION_A}`, { projectRoot: ROOT }))
      .toHaveLength(1);

    await expect(memory.sessions.detachSessionsFromProject(ROOT)).resolves.toBe(0);

    expect(memory.sessions.searchSessions(`message-${SESSION_A}`, { projectRoot: ROOT }))
      .toHaveLength(0);
    expect(memory.sessions.searchSessions(`message-${SESSION_A}`)).toHaveLength(1);
  });

  it("preserves a retryable error when full FTS repair cannot open", async () => {
    await seedSession(memory, dir, SESSION_A, ROOT, "repair-retry");
    const searchIndex = (memory.sessions as unknown as {
      searchIndex: { open(): boolean };
    }).searchIndex;
    const openSpy = vi.spyOn(searchIndex, "open").mockReturnValueOnce(false);

    await expect(memory.sessions.detachSessionsFromProject(ROOT)).rejects.toMatchObject({
      code: "SESSION_SEARCH_INDEX_REPAIR_FAILED",
    });
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))?.projectRoot).toBeUndefined();

    openSpy.mockRestore();
    await expect(memory.sessions.detachSessionsFromProject(ROOT)).resolves.toBe(0);
    expect(memory.sessions.searchSessions(`message-${SESSION_A}`)).toHaveLength(1);
  });

  it("keeps the previous projection and repair intent when the rebuild transaction fails", async () => {
    await seedSession(memory, dir, SESSION_A, ROOT, "repair-retry");
    const content = `message-${SESSION_A}`;
    const countRows = vi.spyOn(SessionSearchIndex.prototype, "rowCount").mockReturnValueOnce(-1);
    try {
      await expect(memory.sessions.detachSessionsFromProject(ROOT)).rejects.toMatchObject({
        code: "SESSION_SEARCH_INDEX_REPAIR_FAILED",
      });
    } finally {
      countRows.mockRestore();
    }
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))?.projectRoot).toBeUndefined();
    const previousIndex = new SessionSearchIndex(dir);
    expect(previousIndex.open()).toBe(true);
    try {
      expect.soft(previousIndex.query(content, { projectRoot: ROOT })).toHaveLength(1);
    } finally {
      previousIndex.close();
    }
    const restarted = new WindowsSessionRepository({ aveDir: dir });
    await restarted.verifyOrRebuildSearchIndex();
    expect(restarted.searchSessions(content, { projectRoot: ROOT })).toEqual([]);
    expect(restarted.searchSessions(content)).toHaveLength(1);
  });

  it.each(["EACCES", "replacement"])("keeps the whole repair pending on an untrusted metadata source (%s)", async fault => {
    await seedSession(memory, dir, SESSION_A, ROOT, "original");
    await seedSession(memory, dir, SESSION_OTHER, ROOT, "changed");
    const marker = join(dir, "sessions", ".search-repair.json");
    const metadata = join(dir, "sessions", `${SESSION_OTHER}.meta.json`);
    writeFileSync(marker, "true");
    writeFileSync(join(dir, "sessions", `${SESSION_A}.meta.json`), "{}");
    const { readFileSync: original } = await vi.importActual<typeof import("node:fs")>("node:fs");
    const read = vi.mocked(readFileSync).mockImplementation((file, options) => {
      if (file !== metadata) return original(file, options);
      if (fault === "replacement") writeFileSync(metadata, "{}");
      throw Object.assign(new Error("metadata read failed"), { code: fault === "replacement" ? "EBUSY" : fault });
    });
    const store = new WindowsSessionRepository({ aveDir: dir });
    try {
      await store.verifyOrRebuildSearchIndex();
      expect(read).toHaveBeenCalledWith(metadata, "utf-8");
      expect(existsSync(marker)).toBe(true);
      const prior = new SessionSearchIndex(dir);
      expect(prior.open()).toBe(true);
      try {
        expect(prior.query(`message-${SESSION_A}`, { projectRoot: ROOT })).toHaveLength(1);
        expect(prior.query(`message-${SESSION_OTHER}`, { projectRoot: ROOT })).toHaveLength(1);
      } finally { prior.close(); }
    } finally {
      read.mockRestore();
      store.closeSearchIndex();
    }
  });

  it.each(["EBUSY", "EIO", "ENOENT"])("omits an unreadable scoped row (%s) without delaying detach and restores it on restart", async (code) => {
    const otherRoot = "C:\\Work\\Beta";
    await seedSession(memory, dir, SESSION_A, ROOT, "detached session");
    await seedSession(memory, dir, SESSION_OTHER, otherRoot, "scoped session");
    await memory.sessions.saveSession(SESSION_B, [{ role: "user", content: "session without metadata" }]);
    const deferred = new WindowsSessionRepository({ aveDir: dir, getSearchIndexPolicy: () => "inactive" });
    await expect(deferred.detachSessionsFromProject(ROOT)).resolves.toBe(1);
    const marker = join(dir, "sessions", ".search-repair.json");
    expect(existsSync(marker)).toBe(true);
    const metadata = join(dir, "sessions", `${SESSION_OTHER}.meta.json`);
    const failure = Object.assign(new Error("temporary metadata read failure"), { code });
    const { readFileSync: originalReadFile } = await vi.importActual<typeof import("node:fs")>("node:fs");
    const read = vi.mocked(readFileSync).mockImplementation((file, options) => {
      if (file === metadata) throw failure;
      return originalReadFile(file, options);
    });
    try {
      const partial = new WindowsSessionRepository({ aveDir: dir });
      await partial.verifyOrRebuildSearchIndex();
      expect(read).toHaveBeenCalledWith(metadata, "utf-8");
      expect(partial.searchSessions("session without metadata")).toHaveLength(1);
      expect(partial.searchSessions(`message-${SESSION_OTHER}`, { kind: "all" })).toEqual([]);
      partial.closeSearchIndex();
    } finally {
      read.mockRestore();
    }

    expect.soft(existsSync(marker)).toBe(true);
    const previousIndex = new SessionSearchIndex(dir);
    expect(previousIndex.open()).toBe(true);
    try {
      expect.soft(previousIndex.query(`message-${SESSION_A}`, { projectRoot: ROOT })).toEqual([]);
      expect.soft(previousIndex.query(`message-${SESSION_A}`)).toHaveLength(1);
      expect.soft(previousIndex.query(`message-${SESSION_OTHER}`, { projectRoot: otherRoot })).toEqual([]);
      expect.soft(previousIndex.query(`message-${SESSION_OTHER}`, { projectRoot: ROOT, includeUnscoped: true })).toEqual([]);
    } finally {
      previousIndex.close();
    }

    const restarted = new WindowsSessionRepository({ aveDir: dir });
    await restarted.verifyOrRebuildSearchIndex();
    expect.soft(existsSync(marker)).toBe(false);
    expect.soft(restarted.searchSessions(`message-${SESSION_A}`, { projectRoot: ROOT })).toEqual([]);
    expect.soft(restarted.searchSessions(`message-${SESSION_A}`)).toHaveLength(1);
    expect.soft(restarted.searchSessions(`message-${SESSION_OTHER}`, { projectRoot: otherRoot })).toHaveLength(1);
    expect(restarted.searchSessions("session without metadata")).toHaveLength(1);
  });

  it.each([
    { projectRoot: true },
    { projectRoot: "  " },
    { sessionKind: "unknown" },
    { routineId: null },
  ])("excludes an invalid scope while rebuilding other sessions (%j)", async (invalidMetadata) => {
    const otherRoot = "C:\\Work\\Beta";
    await seedSession(memory, dir, SESSION_A, ROOT, "detached session");
    await seedSession(memory, dir, SESSION_OTHER, otherRoot, "scoped session");
    const deferred = new WindowsSessionRepository({ aveDir: dir, getSearchIndexPolicy: () => "inactive" });
    await expect(deferred.detachSessionsFromProject(ROOT)).resolves.toBe(1);
    const marker = join(dir, "sessions", ".search-repair.json");
    expect(existsSync(marker)).toBe(true);
    const metadata = join(dir, "sessions", `${SESSION_OTHER}.meta.json`);
    writeFileSync(metadata, JSON.stringify({ projectRoot: otherRoot, ...invalidMetadata }));

    const restarted = new WindowsSessionRepository({ aveDir: dir });
    await restarted.verifyOrRebuildSearchIndex();
    expect.soft(existsSync(marker)).toBe(true);
    const previousIndex = new SessionSearchIndex(dir);
    expect(previousIndex.open()).toBe(true);
    try {
      expect.soft(previousIndex.query(`message-${SESSION_A}`, { projectRoot: ROOT })).toEqual([]);
      expect.soft(previousIndex.query(`message-${SESSION_A}`)).toHaveLength(1);
      expect.soft(previousIndex.query(`message-${SESSION_OTHER}`, { projectRoot: otherRoot })).toEqual([]);
      expect.soft(previousIndex.query(`message-${SESSION_OTHER}`, { projectRoot: ROOT, includeUnscoped: true })).toEqual([]);
    } finally {
      previousIndex.close();
    }

    writeFileSync(metadata, JSON.stringify({ projectRoot: otherRoot }));
    await restarted.verifyOrRebuildSearchIndex();
    expect.soft(existsSync(marker)).toBe(false);
    expect.soft(restarted.searchSessions(`message-${SESSION_A}`, { projectRoot: ROOT })).toEqual([]);
    expect.soft(restarted.searchSessions(`message-${SESSION_A}`)).toHaveLength(1);
    expect(restarted.searchSessions(`message-${SESSION_OTHER}`, { projectRoot: otherRoot })).toHaveLength(1);
  });

  it.each([
    ["projectRoot", "project\\u0052oot", undefined],
    ["sessionKind", "session\\u004bind", "main"],
    ["routineId", "routine\\u0049d", "second"],
  ] as const)("rejects duplicate decoded scope in detach preflight and pending repair (%s)", async (key, escaped, value) => {
    const otherRoot = "C:\\Work\\Beta";
    const replacementRoot = "C:\\Work\\Gamma";
    await seedSession(memory, dir, SESSION_A, ROOT, "detached session");
    await seedSession(memory, dir, SESSION_OTHER, otherRoot, "scoped session");
    const deferred = new WindowsSessionRepository({ aveDir: dir, getSearchIndexPolicy: () => "inactive" });
    await expect(deferred.detachSessionsFromProject(ROOT)).resolves.toBe(1);
    const marker = join(dir, "sessions", ".search-repair.json");
    const metadata = join(dir, "sessions", `${SESSION_OTHER}.meta.json`);
    const scope = key === "projectRoot" ? "" : `"projectRoot":${JSON.stringify(replacementRoot)},`;
    const raw = `{${scope}"${key}":false,"${escaped}":${JSON.stringify(value ?? replacementRoot)}}`;
    writeFileSync(metadata, raw);

    const restarted = new WindowsSessionRepository({ aveDir: dir });
    expect.soft(metadataIfReadable(restarted.readSessionMetadataStrict(SESSION_OTHER))).toBeNull();
    await restarted.verifyOrRebuildSearchIndex();
    expect.soft(existsSync(marker)).toBe(true);
    const previousIndex = new SessionSearchIndex(dir);
    expect(previousIndex.open()).toBe(true);
    try {
      expect.soft(previousIndex.query(`message-${SESSION_A}`, { projectRoot: ROOT })).toEqual([]);
      expect.soft(previousIndex.query(`message-${SESSION_A}`)).toHaveLength(1);
      expect.soft(previousIndex.query(`message-${SESSION_OTHER}`, { projectRoot: otherRoot })).toEqual([]);
      expect.soft(previousIndex.query(`message-${SESSION_OTHER}`, { projectRoot: ROOT, includeUnscoped: true })).toEqual([]);
      expect.soft(previousIndex.query(`message-${SESSION_OTHER}`, { projectRoot: replacementRoot })).toEqual([]);
    } finally {
      previousIndex.close();
    }
    expect.soft(() => restarted.countSessionsInProject(replacementRoot)).toThrow();
    await expect.soft(deferred.detachSessionsFromProject(replacementRoot)).rejects.toMatchObject({ code: "SESSION_METADATA_INVALID" });
    await expect.soft(restarted.updateSessionRowFields(SESSION_OTHER, { title: "Retitle" })).rejects.toThrow("invalid session metadata");
    expect.soft(readFileSync(metadata, "utf-8")).toBe(raw);

    writeFileSync(metadata, JSON.stringify({ projectRoot: otherRoot }));
    await restarted.verifyOrRebuildSearchIndex();
    expect.soft(existsSync(marker)).toBe(false);
    expect.soft(restarted.searchSessions(`message-${SESSION_A}`, { projectRoot: ROOT })).toEqual([]);
    expect(restarted.searchSessions(`message-${SESSION_OTHER}`, { projectRoot: otherRoot })).toHaveLength(1);
  });

  it("removes a stale incremental row with duplicate decoded scope and retries it on read", async () => {
    await seedSession(memory, dir, SESSION_A, ROOT, "original content");
    const metadata = join(dir, "sessions", `${SESSION_A}.meta.json`);
    const marker = join(dir, "sessions", ".search-repair.json");
    await seedSession(memory, dir, SESSION_OTHER, ROOT, "healthy session");
    writeFileSync(metadata, '{"projectRoot":false,"project\\u0052oot":"C:/Work/Other"}');

    await memory.sessions.saveSession(SESSION_A, [{ role: "user", content: "replacement content" }]);
    expect.soft(existsSync(marker)).toBe(true);
    expect(memory.sessions.searchSessions(`message-${SESSION_A}`, { projectRoot: ROOT })).toEqual([]);
    expect(memory.sessions.searchSessions("replacement content", { kind: "all" })).toEqual([]);
    expect(memory.sessions.searchSessions(`message-${SESSION_OTHER}`, { projectRoot: ROOT })).toHaveLength(1);
    expect(memory.sessions.searchSessions("replacement content", { projectRoot: "C:/Work/Other", includeUnscoped: true })).toEqual([]);

    writeFileSync(metadata, JSON.stringify({ projectRoot: ROOT }));
    expect(memory.sessions.searchSessions("replacement content", { projectRoot: ROOT })).toHaveLength(1);
    expect(existsSync(marker)).toBe(false);
  });

  it("clears a deferred projection repair after authorized discard", async () => {
    await seedSession(memory, dir, SESSION_A, ROOT, "discard-repair");
    const deferred = new WindowsSessionRepository({ aveDir: dir, getSearchIndexPolicy: () => "inactive" });
    await expect(deferred.detachSessionsFromProject(ROOT)).resolves.toBe(1);
    const repairIntent = join(dir, "sessions", ".search-repair.json");
    const indexPath = new SessionSearchIndex(dir).getDbPath();
    expect.soft(existsSync(repairIntent)).toBe(true);
    expect(existsSync(indexPath)).toBe(true);

    const paused = new WindowsSessionRepository({ aveDir: dir, getSearchIndexPolicy: () => "paused" });
    await paused.verifyOrRebuildSearchIndex();
    expect(existsSync(repairIntent)).toBe(false);
    expect(existsSync(indexPath)).toBe(false);
    expect(paused.loadSession(SESSION_A)).toHaveLength(1);
  });

  it("removes an orphaned FTS row when project metadata exists without JSONL", async () => {
    await seedSession(memory, dir, SESSION_A, ROOT, "orphaned-index-row");
    rmSync(join(dir, "sessions", `${SESSION_A}.jsonl`));

    expect(memory.sessions.searchSessions(`message-${SESSION_A}`).map((entry) => entry.sessionId)).toEqual([
      SESSION_A,
    ]);

    await expect(memory.sessions.detachSessionsFromProject(ROOT)).resolves.toBe(1);

    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))?.projectRoot).toBeUndefined();
    expect(memory.sessions.searchSessions(`message-${SESSION_A}`)).toEqual([]);
  });

  it("is idempotent under concurrent detach calls", async () => {
    await seedSession(memory, dir, SESSION_A, ROOT, "alpha");
    const counts = await Promise.all([
      memory.sessions.detachSessionsFromProject(ROOT),
      memory.sessions.detachSessionsFromProject(ROOT),
    ]);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))?.projectRoot).toBeUndefined();
  });

  it.each(["", "not JSON", '{"sessionKind":'])("reindexes a restored child without trusting its other project binding (%j)", async damage => {
    vi.stubEnv("AVE_HOME", dir);
    const aveDir = openFeatureNamespace("subagent", dir, { role: "ordinary" }).dir;
    const broken = `sub-e3b0c442-${SESSION_A}`;
    const healthy = `sub-e3b0c442-${SESSION_B}`;
    const other = `sub-e3b0c442-${SESSION_OTHER}`;
    const path = join(aveDir, "sessions", `${broken}.meta.json`);
    const marker = join(aveDir, "sessions", `${broken}.detached-unreadable`);
    const beta = "C:\\Work\\Beta";
    const index = new SessionSearchIndex(aveDir);
    let sessions = new WindowsSessionRepository({ aveDir });
    try {
      for (const id of [broken, healthy, other]) {
        await sessions.saveSession(id, [{ role: "user", content: "child transcript" }]);
        await sessions.saveSessionMetadata(id, {
          sessionKind: "subagent", projectRoot: id === healthy ? ROOT : beta, projectName: id === healthy ? "Alpha" : "Beta",
          title: id, sourceTools: ["read"],
        });
      }
      expect(sessions.searchSessions("child transcript", { kind: "subagent" })).toHaveLength(3);
      const backup = readFileSync(path);
      writeFileSync(path, damage);
      expect(sessions.countSessionsInProject(ROOT)).toBe(1);
      expect(await sessions.detachSessionsFromProject(ROOT)).toBe(1);
      expect(readFileSync(path)).toEqual(Buffer.from(damage));
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(healthy))?.title).toBe(healthy);
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(healthy))?.projectRoot).toBeUndefined();
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(other))?.projectRoot).toBe(beta);
      expect(sessions.searchSessions("child transcript", { kind: "all" }).map(hit => hit.sessionId).sort())
        .toEqual([healthy, other].sort());

      sessions.closeSearchIndex();
      writeFileSync(path, backup);
      const repair = join(aveDir, "sessions", ".search-repair.json");
      writeFileSync(repair, "true\n");
      sessions = new WindowsSessionRepository({ aveDir });
      sessions.allowProjectRoot(ROOT);
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(broken))).toBeNull();
      expect(sessions.loadSession(broken)).toBeNull();
      await expect(sessions.updateSessionRowFields(broken, { title: "Retry" })).rejects.toThrow();
      expect(readFileSync(path)).toEqual(backup);
      await sessions.verifyOrRebuildSearchIndex();
      expect(existsSync(repair)).toBe(false);
      expect(index.open()).toBe(true);
      expect(index.query("child transcript", { kind: "all" }).map(hit => hit.sessionId).sort())
        .toEqual([healthy, other].sort());
      index.close();

      expect(sessions.countSessionsInProject(ROOT)).toBe(1);
      expect(existsSync(marker)).toBe(true);
      expect(await sessions.detachSessionsFromProject(ROOT)).toBe(1);
      expect(existsSync(marker)).toBe(false);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ sessionKind: "subagent", title: broken, sourceTools: ["read"] });
      expect(sessions.loadSession(broken)).toMatchObject([{ role: "user", content: "child transcript" }]);
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(other))?.projectRoot).toBe(beta);
      expect(sessions.searchSessions("child transcript", { kind: "subagent", projectRoot: beta }).map(hit => hit.sessionId))
        .toEqual([other]);
      expect(sessions.searchSessions("child transcript", { kind: "subagent" })).toHaveLength(3);
      await sessions.updateSessionRowFields(broken, { title: "Recovered" });
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(broken))).toMatchObject({ title: "Recovered", projectRoot: undefined });
    } finally {
      index.close();
      sessions.closeSearchIndex();
      vi.unstubAllEnvs();
    }
  });

  it("deletes an isolated Windows child and its marker without requiring a repaired sidecar", async () => {
    vi.stubEnv("AVE_HOME", dir);
    const aveDir = openFeatureNamespace("subagent", dir, { role: "ordinary" }).dir;
    const sessions = new WindowsSessionRepository({ aveDir });
    const id = `sub-e3b0c442-${SESSION_A}`;
    const path = join(aveDir, "sessions", `${id}.meta.json`);
    const marker = join(aveDir, "sessions", `${id}.detached-unreadable`);
    try {
      await sessions.saveSession(id, [{ role: "user", content: "Waiting" }]);
      writeFileSync(path, "");
      await sessions.detachSessionsFromProject(ROOT);
      expect(existsSync(marker)).toBe(true);
      await sessions.deleteSession(id);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(path)).toBe(false);
      expect(sessions.wasSessionDeleted(id)).toBe(true);
    } finally {
      sessions.closeSearchIndex();
      vi.unstubAllEnvs();
    }
  });

  it.each(["duplicate key", "access denied"])("does not isolate a child on %s", async mode => {
    vi.stubEnv("AVE_HOME", dir);
    const aveDir = openFeatureNamespace("subagent", dir, { role: "ordinary" }).dir;
    const sessions = new WindowsSessionRepository({ aveDir });
    const id = `sub-e3b0c442-${SESSION_A}`;
    const path = join(aveDir, "sessions", `${id}.meta.json`);
    const valid = JSON.stringify({ sessionKind: "subagent", projectRoot: ROOT });
    const raw = mode === "duplicate key" ? `{"projectRoot":"other",${valid.slice(1)}` : valid;
    writeFileSync(path, raw);
    let denied = mode === "access denied";
    const { readFileSync: read } = await vi.importActual<typeof import("node:fs")>("node:fs");
    const access = vi.mocked(readFileSync).mockImplementation((file, options) => {
      if (denied && file === path) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return read(file, options);
    });
    try {
      expect(() => sessions.countSessionsInProject(ROOT)).toThrow();
      await expect(sessions.detachSessionsFromProject(ROOT)).rejects.toMatchObject({ code: "SESSION_METADATA_INVALID" });
      expect(read(path, "utf8")).toBe(raw);
      denied = false;
      writeFileSync(path, valid);
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(id))?.projectRoot).toBe(ROOT);
    } finally {
      access.mockRestore();
      sessions.closeSearchIndex();
      vi.unstubAllEnvs();
    }
  });

  it("reports malformed metadata instead of declaring detach success", async () => {
    await seedSession(memory, dir, SESSION_A, ROOT, "alpha");
    writeFileSync(
      join(dir, "sessions", `${SESSION_A}.meta.json`),
      `{"projectRoot":${JSON.stringify(ROOT)},`,
      "utf-8",
    );
    await expect(memory.sessions.detachSessionsFromProject(ROOT)).rejects.toMatchObject({
      code: "SESSION_METADATA_INVALID",
    });
  });
});
