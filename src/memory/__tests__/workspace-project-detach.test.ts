import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { placeWindowsProjectRoots } from "../../__tests__/support/windows-project-roots.js";

import { MemoryManager } from "../memory-manager.js";
import { SessionRepository, type SessionMetadata } from "../session-repository.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { seedSession } from "./workspace-project-detach-fixtures.js";
import { metadataIfReadable } from "../session-metadata-read.js";

withSourceHostResources();

const SESSION_A = "6b010d95-2319-4c22-80b1-87fbf1568da3";
const SESSION_B = "93751cfb-3595-44b7-816f-04ec4745b7c9";
const SESSION_OTHER = "a94ace0c-e21b-4190-864c-332f9298bf79";
const ROOT = "C:\\Work\\Alpha";

let dir: string;
let memory: MemoryManager;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-workspace-detach-"));
  memory = new MemoryManager({ aveDir: dir });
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
    const stale = metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_A))!;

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
    memory = new MemoryManager({ aveDir: dir });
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

  it("reopens a restored child only after retrying detach removes its saved project", async () => {
    vi.stubEnv("AVE_HOME", dir);
    const aveDir = openFeatureNamespace("subagent", dir, { role: "ordinary" }).dir;
    const broken = `sub-56943b9c-${SESSION_A}`;
    const healthy = `sub-56943b9c-${SESSION_B}`;
    const other = `sub-56943b9c-${SESSION_OTHER}`;
    const beta = "C:\\Work\\Beta";
    const path = join(aveDir, "sessions", `${broken}.meta.json`);
    const marker = join(aveDir, "sessions", `${broken}.detached-unreadable`);
    const damaged = Buffer.from('{"sessionKind":"subagent","projectRoot":');
    let sessions = new SessionRepository({ aveDir });
    try {
      for (const id of [broken, healthy, other]) {
        await sessions.saveSessionMetadata(id, {
          sessionKind: "subagent", projectRoot: id === other ? beta : ROOT, projectName: id === other ? "Beta" : "Alpha", sourceTools: ["read"],
          originSessionId: "7edb0fc2-f6fe-480a-8e72-195fde64e22a", subAgentTitle: "Child",
        });
        await sessions.saveSession(id, [{ role: "user", content: `message-${id}` }]);
      }
      const backup = readFileSync(path);
      expect(sessions.searchSessions(`message-${broken}`, { kind: "subagent" })).toHaveLength(1);
      writeFileSync(path, damaged);
      expect(sessions.countSessionsInProject(ROOT)).toBe(1);
      expect(readFileSync(path)).toEqual(damaged);
      writeFileSync(path, backup);
      expect(sessions.countSessionsInProject(ROOT)).toBe(2);
      writeFileSync(path, damaged);
      await expect(sessions.detachSessionsFromProject(ROOT)).resolves.toBe(1);
      expect(readFileSync(path)).toEqual(damaged);
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(healthy))).toMatchObject({ sessionKind: "subagent", sourceTools: ["read"] });
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(healthy))?.projectRoot).toBeUndefined();
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(other))?.projectRoot).toBe(beta);
      expect(sessions.searchSessions(`message-${broken}`, { kind: "all" })).toEqual([]);

      sessions.closeSearchIndex();
      writeFileSync(path, backup);
      writeFileSync(join(aveDir, "sessions", ".search-repair.json"), "true\n");
      sessions = new SessionRepository({ aveDir });
      sessions.allowProjectRoot(ROOT);
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(broken))).toBeNull();
      expect(sessions.loadSession(broken)).toBeNull();
      expect(sessions.countSessionsInProject(ROOT)).toBe(1);
      expect(existsSync(marker)).toBe(true);
      await expect(sessions.updateSessionRowFields(broken, { title: "Retry" })).rejects.toThrow();
      expect(readFileSync(path)).toEqual(backup);
      await sessions.verifyOrRebuildSearchIndex();
      expect(sessions.searchSessions("message-", { kind: "all" }).map(hit => hit.sessionId).sort())
        .toEqual([healthy, other].sort());

      expect(await sessions.detachSessionsFromProject(ROOT)).toBe(1);
      expect(existsSync(marker)).toBe(false);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        sessionKind: "subagent", sourceTools: ["read"], originSessionId: "7edb0fc2-f6fe-480a-8e72-195fde64e22a", subAgentTitle: "Child",
      });
      expect(sessions.loadSession(broken)).toMatchObject([{ role: "user", content: `message-${broken}` }]);
      expect(sessions.searchSessions(`message-${broken}`, { kind: "subagent", projectRoot: ROOT })).toEqual([]);
      expect(sessions.searchSessions(`message-${broken}`, { kind: "subagent" })).toHaveLength(1);
      await sessions.updateSessionRowFields(broken, { title: "Recovered" });
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(broken))).toMatchObject({ title: "Recovered", projectRoot: undefined });
      expect(await sessions.detachSessionsFromProject(ROOT)).toBe(0);
    } finally {
      sessions.closeSearchIndex();
      vi.unstubAllEnvs();
    }
  });

  it("removes the unreadable marker when deleting a still isolated child", async () => {
    vi.stubEnv("AVE_HOME", dir);
    const aveDir = openFeatureNamespace("subagent", dir, { role: "ordinary" }).dir;
    const sessions = new SessionRepository({ aveDir });
    const id = `sub-e3b0c442-${SESSION_A}`;
    const marker = join(aveDir, "sessions", `${id}.detached-unreadable`);
    try {
      await sessions.saveSession(id, [{ role: "user", content: "Waiting" }]);
      writeFileSync(join(aveDir, "sessions", `${id}.meta.json`), "{");
      expect(await sessions.detachSessionsFromProject(ROOT)).toBe(0);
      expect(existsSync(marker)).toBe(true);
      await sessions.deleteSession(id);
      expect(existsSync(marker)).toBe(false);
      expect(sessions.hasSessionTranscript(id)).toBe(false);
      expect(sessions.wasSessionDeleted(id)).toBe(true);
    } finally {
      sessions.closeSearchIndex();
      vi.unstubAllEnvs();
    }
  });

  it.each(["ordinary store", "other home", "plain id", "wire id"])("keeps strict detach preflight for a damaged sidecar (%s)", async mode => {
    vi.stubEnv("AVE_HOME", dir);
    const home = mode === "other home" ? join(dir, "other") : dir;
    const aveDir = mode === "ordinary store" ? dir : openFeatureNamespace("subagent", home, { role: "ordinary" }).dir;
    const sessions = new SessionRepository({ aveDir });
    const id = mode === "plain id" ? SESSION_A : `${mode === "wire id" ? "a2a-wire" : "sub"}-56943b9c-${SESSION_A}`;
    try {
      const path = join(aveDir, "sessions", `${id}.meta.json`);
      writeFileSync(path, "{");
      expect(() => sessions.countSessionsInProject(ROOT)).toThrow();
      await expect(sessions.detachSessionsFromProject(ROOT)).rejects.toMatchObject({ code: "SESSION_METADATA_INVALID" });
      expect(readFileSync(path, "utf8")).toBe("{");
    } finally {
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
