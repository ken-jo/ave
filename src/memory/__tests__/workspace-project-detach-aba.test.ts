import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lockControl = vi.hoisted(() => {
  let releaseFirstLock = () => {};
  let signalFirstLockBlocked = () => {};
  let firstLockGate: Promise<void>;
  let firstLockBlocked: Promise<void>;

  const control = {
    calls: 0,
    events: [] as string[],
    targets: [] as string[],
    reset(): void {
      control.calls = 0;
      control.events.length = 0;
      control.targets.length = 0;
      firstLockGate = new Promise<void>((resolve) => {
        releaseFirstLock = resolve;
      });
      firstLockBlocked = new Promise<void>((resolve) => {
        signalFirstLockBlocked = resolve;
      });
    },
    get firstLockGate(): Promise<void> {
      return firstLockGate;
    },
    get firstLockBlocked(): Promise<void> {
      return firstLockBlocked;
    },
    releaseFirstLock(): void {
      releaseFirstLock();
    },
    signalFirstLockBlocked(): void {
      signalFirstLockBlocked();
    },
  };

  control.reset();
  return control;
});

// Mock only the lock; keep the writer queue real.
vi.mock("../../lib/with-file-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/with-file-lock.js")>()),
  withFileLock: vi.fn(async <T>(targetPath: string, callback: () => Promise<T>): Promise<T> => {
    const callNumber = ++lockControl.calls;
    lockControl.targets.push(targetPath);
    if (callNumber === 1) {
      lockControl.events.push("stale-save-lock-requested");
      lockControl.signalFirstLockBlocked();
      await lockControl.firstLockGate;
      lockControl.events.push("stale-save-lock-callback-start");
    }

    const result = await callback();
    if (callNumber === 1) {
      lockControl.events.push("stale-save-lock-callback-complete");
    }
    return result;
  }),
}));

import { MemoryManager } from "../memory-manager.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { metadataIfReadable } from "../session-metadata-read.js";

withSourceHostResources();

const SESSION_ID = "924235bd-7564-4e89-8640-8a88a44b6697";
const ROOT = "C:\\Work\\Alpha";
const ORIGIN_SESSION_ID = "16f18812-da82-4e6a-8d83-f594d7fc13aa";

let dir: string;
let memory: MemoryManager;

beforeEach(() => {
  lockControl.reset();
  dir = mkdtempSync(join(tmpdir(), "ave-workspace-detach-aba-"));
  memory = new MemoryManager({ aveDir: dir });
});

afterEach(async () => {
  memory.sessions.closeSearchIndex();
  await cleanupTmpDir(dir);
  vi.clearAllMocks();
});

describe("MemoryManager workspace project detach ABA ordering", () => {
  it("serializes deletion against a detach that already snapshotted metadata", async () => {
    const sessionsDir = join(dir, "sessions");
    const metadataPath = join(sessionsDir, SESSION_ID + ".meta.json");
    const jsonlPath = join(sessionsDir, SESSION_ID + ".jsonl");
    writeFileSync(jsonlPath, JSON.stringify({ role: "user", content: "delete race" }) + "\n");
    writeFileSync(metadataPath, JSON.stringify({
      sessionKind: "main",
      projectRoot: ROOT,
      projectName: "Alpha",
    }));

    const detaching = memory.sessions.detachSessionsFromProject(ROOT);
    await lockControl.firstLockBlocked;
    try {
      await memory.sessions.deleteSession(SESSION_ID);
      const [detachLock, transcriptLock, deleteMetadataLock] = lockControl.targets;
      expect(lockControl.targets).toHaveLength(3);
      expect(transcriptLock).toBe(jsonlPath);
      expect(detachLock).toBe(deleteMetadataLock);
      expect(deleteMetadataLock).toContain(".metadata-locks");
      expect(existsSync(metadataPath)).toBe(false);
      expect(existsSync(jsonlPath)).toBe(false);
    } finally {
      lockControl.releaseFirstLock();
      await expect(detaching).resolves.toBe(0);
    }
    expect(existsSync(metadataPath)).toBe(false);
    expect(existsSync(jsonlPath)).toBe(false);
  });

  it("cancels a wire save whose captured generation predates detach and allow", async () => {
    const metadataPath = join(dir, "sessions", SESSION_ID + ".meta.json");
    const wireMetadata = {
      sessionKind: "subagent" as const,
      projectRoot: ROOT,
      projectName: "Alpha",
      sourceTools: ["noop"],
      originSessionId: ORIGIN_SESSION_ID,
      a2aWireHandlerId: "wire-aba-handler",
      a2aWireInternalOrigin: ORIGIN_SESSION_ID,
      subAgentTitle: "wire ABA",
    };

    lockControl.events.push("stale-save-invoked");
    const staleSave = memory.sessions.saveSessionMetadata(SESSION_ID, {
      ...wireMetadata,
      subAgentTaskState: "TASK_STATE_SUBMITTED",
    });

    // Pause after generation capture but before file creation to exercise detach/re-add races.
    await lockControl.firstLockBlocked;
    expect(lockControl.events).toEqual(["stale-save-invoked", "stale-save-lock-requested"]);
    expect(existsSync(metadataPath)).toBe(false);

    lockControl.events.push("detach-start");
    await expect(memory.sessions.detachSessionsFromProject(ROOT)).resolves.toBe(0);
    lockControl.events.push("detach-complete");
    expect(existsSync(metadataPath)).toBe(false);

    memory.sessions.allowProjectRoot(ROOT);
    lockControl.events.push("allow-complete");
    expect(existsSync(metadataPath)).toBe(false);

    lockControl.releaseFirstLock();
    await staleSave;
    lockControl.events.push("stale-save-complete");

    expect(lockControl.events).toEqual([
      "stale-save-invoked",
      "stale-save-lock-requested",
      "detach-start",
      "detach-complete",
      "allow-complete",
      "stale-save-lock-callback-start",
      "stale-save-lock-callback-complete",
      "stale-save-complete",
    ]);
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_ID))).toMatchObject({
      projectRoot: undefined,
      projectName: undefined,
      a2aWireHandlerId: "wire-aba-handler",
      a2aWireInternalOrigin: ORIGIN_SESSION_ID,
      subAgentTaskState: "TASK_STATE_CANCELED",
    });

    await memory.sessions.saveSessionMetadata(SESSION_ID, {
      ...wireMetadata,
      subAgentTaskState: "TASK_STATE_COMPLETED",
    });
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(SESSION_ID))).toMatchObject({
      projectRoot: undefined,
      projectName: undefined,
      subAgentTaskState: "TASK_STATE_CANCELED",
    });
  });
});
