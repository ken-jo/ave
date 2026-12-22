import { describe, expect, it, vi } from "vitest";
import { SubAgentRunner } from "../subagent-runner.js";
import { mkdirSync, mkdtempSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager } from "../../memory/memory-manager.js";
import { question, SESSION_ID, transcriptFixture } from "../../__tests__/support/transcript-index.js";
import { TranscriptPageService, type PageOwner } from "../../ipc/transcript-page-service.js";
import { randomId } from "../../memory/transcript-index-format.js";
import { pageBinding } from "../../shared/transcript-pages.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

// Transcript ownership requires a subagent session with this exact host-recorded origin.
function runnerWith(metadataById: Record<string, unknown>) {
  const subAgentMemoryManager = {
    sessions: {
      loadSessionMetadata: vi.fn((id: string) => metadataById[id] ?? null),
    },
  };
  return new SubAgentRunner({ subAgentMemoryManager } as never);
}

const PARENT = "11111111-1111-4111-8111-111111111111";
const OTHER_PARENT = "22222222-2222-4222-8222-222222222222";
const CHILD = "sub-11111111-33333333-3333-4333-8333-333333333333";

describe("SubAgentRunner persisted session existence", () => {
  it("uses the transcript rather than requiring display-row metadata", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ave-child-existence-"));
    try {
      const memory = new MemoryManager({ aveDir: directory });
      const runner = new SubAgentRunner({ subAgentMemoryManager: memory } as never);
      await memory.sessions.saveSession(CHILD, [{ role: "user", content: "Child task" }]);
      expect(runner.listPersistedSpawnsForOrigin(PARENT)).toEqual([]);
      expect(runner.hasPersistedSession(CHILD)).toBe(true);
      await memory.sessions.deleteSession(CHILD);
      expect(runner.hasPersistedSession(CHILD)).toBe(false);
      expect(runner.hasPersistedSession("../missing")).toBe(false);
    } finally {
      await cleanupTmpDir(directory);
    }
  });
});

describe("child display ownership", () => {
  const fixture = transcriptFixture();

  it("bounds metadata before child admission and every lease revalidation", async () => {
    vi.stubEnv("AVE_TRANSCRIPT_PAGES", "1");
    const { sessions, write, dir } = fixture();
    write([question("q")]);
    const path = join(dir, "sessions", `${SESSION_ID}.meta.json`);
    const valid = () => writeFileSync(path, JSON.stringify({ sessionKind: "subagent", originSessionId: PARENT }));
    const runner = new SubAgentRunner({ subAgentMemoryManager: { sessions } } as never);
    const service = new TranscriptPageService();
    const owner: PageOwner = {
      group: "main", document: new AbortController().signal, current: () => true, notify: vi.fn(),
      admit() {
        const repository = runner.childTranscriptRepository(PARENT, SESSION_ID);
        return repository && { repository, active: false };
      },
    };
    const open = () => service.dispatch(owner, "open", { sessionId: SESSION_ID, requestId: randomId(),
      surface: { kind: "child", originSessionId: PARENT, scope: "sidebar" } });
    const load = vi.spyOn(sessions, "loadSessionMetadata");
    try {
      valid();
      expect(runner.childTranscriptRepository(OTHER_PARENT, SESSION_ID)).toBeUndefined();
      const { handle, version } = pageBinding.parse(await open());
      load.mockClear();
      truncateSync(path, 32 * 1024 * 1024 + 1);
      expect(await service.dispatch(owner, "read", { handle, version, requestId: randomId(),
        range: { direction: "latest" } })).toMatchObject({ error: "stale" });
      expect(owner.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "invalidated", handle, version }));
      expect(await open()).toMatchObject({ error: "unauthorized-frame" });
      unlinkSync(path);
      mkdirSync(path);
      expect(await open()).toMatchObject({ error: "unauthorized-frame" });
      expect(load).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
      service.invalidate();
    }
  });
});

describe("SubAgentRunner.isPersistedSpawnOfOrigin", () => {
  it("accepts a sub-agent whose originSessionId names this parent", () => {
    const runner = runnerWith({
      [CHILD]: { sessionKind: "subagent", originSessionId: PARENT },
    });
    expect(runner.isPersistedSpawnOfOrigin(PARENT, CHILD)).toBe(true);
  });

  it("rejects a sub-agent owned by a different parent", () => {
    const runner = runnerWith({
      [CHILD]: { sessionKind: "subagent", originSessionId: OTHER_PARENT },
    });
    expect(runner.isPersistedSpawnOfOrigin(PARENT, CHILD)).toBe(false);
  });

  it("rejects a session that is not a sub-agent even if origin matches", () => {
    // Main sessions must never be readable through child transcripts, regardless of claimed origin.
    const runner = runnerWith({
      [CHILD]: { sessionKind: "main", originSessionId: PARENT },
    });
    expect(runner.isPersistedSpawnOfOrigin(PARENT, CHILD)).toBe(false);
  });

  it("rejects a child with no recorded origin", () => {
    // Missing legacy origin metadata grants no ownership; use transcript scanning instead.
    const runner = runnerWith({ [CHILD]: { sessionKind: "subagent" } });
    expect(runner.isPersistedSpawnOfOrigin(PARENT, CHILD)).toBe(false);
  });

  it("rejects an unknown child", () => {
    expect(runnerWith({}).isPersistedSpawnOfOrigin(PARENT, CHILD)).toBe(false);
  });

  it("rejects malformed ids without touching storage", () => {
    const metadata = { [CHILD]: { sessionKind: "subagent", originSessionId: PARENT } };
    const subAgentMemoryManager = { sessions: { loadSessionMetadata: vi.fn(() => metadata[CHILD]) } };
    const runner = new SubAgentRunner({ subAgentMemoryManager } as never);

    expect(runner.isPersistedSpawnOfOrigin("../escape", CHILD)).toBe(false);
    expect(runner.isPersistedSpawnOfOrigin(PARENT, "../escape")).toBe(false);
    expect(runner.isPersistedSpawnOfOrigin("", "")).toBe(false);
    expect(subAgentMemoryManager.sessions.loadSessionMetadata).not.toHaveBeenCalled();
  });
});
