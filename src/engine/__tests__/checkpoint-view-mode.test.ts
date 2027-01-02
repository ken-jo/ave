import { describe, it, expect, vi } from "vitest";

import { ConversationLoop } from "../conversation-loop.js";
import { ToolRegistry } from "../../tools/registry.js";
import { makeBasicConversationLoopDeps } from "./support/conversation-loop-fixtures.js";
import { storedMetadata } from "../../__tests__/support/stored-metadata.js";

const FAKE_DISK_MESSAGES = [
  { role: "user" as const, content: [{ type: "text" as const, text: "q1" }] },
  { role: "assistant" as const, content: "a1" },
  { role: "user" as const, content: [{ type: "text" as const, text: "q2" }] },
];

function makeLoop(
  metaCheckpoints?: Array<{ compactNum: number; messageCountAtTrigger: number; summary?: string | null;
  }>,
  snapshotMessages?: unknown[] | null,
) {
  const toolRegistry = new ToolRegistry();

  const savedSessions = new Map<string, unknown[]>();
  const savedMetadata = new Map<string, unknown>();

  const resolvedSnapshot = snapshotMessages === undefined ? FAKE_DISK_MESSAGES : snapshotMessages;

  const memoryManager = {
    sessions: {
      saveSession: vi.fn(async (id: string, msgs: unknown[]) => { savedSessions.set(id, msgs); }),
      saveSessionMetadata: vi.fn(async (id: string, meta: unknown) => { savedMetadata.set(id, meta); }),
      readSessionMetadataStrict: vi.fn((_id: string) => {
        if (!metaCheckpoints) return storedMetadata(null);
        return storedMetadata({ checkpoints: metaCheckpoints });
      }),
      loadToolResultArtifact: vi.fn(() => null),
      rehydrateToolResultArtifacts: vi.fn((_sessionId: string, messages: unknown[]) => messages,
      ),
      loadCheckpointSnapshot: vi.fn((_id: string, _num: number) => resolvedSnapshot,
      ),
      listSessions: vi.fn(() => []),
    },
  };

  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    toolRegistry,
    memoryManager,
  }));

  return { loop, memoryManager, savedSessions, savedMetadata };
}

describe("ConversationLoop enterViewMode", () => {
  it("returns null when no checkpoints exist in session metadata", () => {
    const { loop } = makeLoop([]);
    expect(loop.enterViewMode(1)).toBeNull();
  });

  it("returns null when the requested compactNum is not in checkpoints", () => {
    const { loop } = makeLoop([{ compactNum: 2, messageCountAtTrigger: 10 }]);
    expect(loop.enterViewMode(99)).toBeNull();
  });

  it("returns messageIndexAtCreation for a known checkpoint", () => {
    const { loop } = makeLoop([
      { compactNum: 1, messageCountAtTrigger: 4 },
      { compactNum: 2, messageCountAtTrigger: 10 },
    ]);
    expect(loop.enterViewMode(2)).toEqual({ messageIndexAtCreation: 10 });
  });
});

describe("ConversationLoop exitViewMode", () => {
  it("is a no-op and does not throw", () => {
    const { loop } = makeLoop();
    expect(() => loop.exitViewMode()).not.toThrow();
  });
});

describe("ConversationLoop branchFromCheckpoint", () => {
  it("throws when the checkpoint is not found", async () => {
    const { loop } = makeLoop([]);
    await expect(loop.branchFromCheckpoint(5)).rejects.toThrow("Checkpoint #5 not found",
    );
  });

  it("throws when checkpoint snapshot is null (not saved yet)", async () => {
    const { loop } = makeLoop([{ compactNum: 1, messageCountAtTrigger: 2 }], null,
    );
    await expect(loop.branchFromCheckpoint(1)).rejects.toThrow("no snapshot found",
    );
  });

  it("throws when snapshot is shorter than messageCountAtTrigger", async () => {
    const { loop } = makeLoop(
      [{ compactNum: 1, messageCountAtTrigger: 10 }],
      [{ role: "user", content: "only one msg" }],
    );
    await expect(loop.branchFromCheckpoint(1)).rejects.toThrow("snapshot length",
    );
  });

  it("repairs orphaned tool_call/tool_result pairs from a malformed snapshot before persisting", async () => {
    // A malformed snapshot can omit a tool result; branching must remove its orphaned call.
    const orphanedSnapshot = [
      { role: "user" as const, content: [{ type: "text" as const, text: "hello" }],
      },
      { role: "assistant" as const, content: "ok", toolCalls: [{ id: "t1", name: "foo", input: {} }],
      },
      // Omit the result to simulate a malformed JSONL row.
      { role: "user" as const, content: [{ type: "text" as const, text: "next question" }],
      },
    ];
    const { loop, savedSessions } = makeLoop(
      [{ compactNum: 2, messageCountAtTrigger: 3 }],
      orphanedSnapshot,
    );

    const { newSessionId } = await loop.branchFromCheckpoint(2);

    const saved = savedSessions.get(newSessionId) as unknown[] | undefined;
    expect(saved).toBeDefined();
    const hasOrphanedToolCall = (saved ?? []).some((msg: unknown) => {
      const m = msg as { role: string; toolCalls?: Array<{ id: string }> };
      return (
        m.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.some((tc) => tc.id === "t1")
      );
    });
    expect(hasOrphanedToolCall).toBe(false);
  });

  it.each([
    ["added", []],
    ["written into an older boundary row", [{ role: "user" as const, content: "[Compact]", meta: { compactBoundary: true, compactNum: 1 } }]],
  ])("drops signed thinking when the summary is %s, since it was produced without it", async (_label, boundary) => {
    const signed = (id: string) => ({
      role: "assistant" as const, content: "", toolCalls: [{ id, name: "foo", input: {} }], thinkingBlocks: [{ thinking: id, signature: `sig-${id}` }],
    });
    const result = (toolUseId: string) => ({ role: "tool_result" as const, toolUseId, toolName: "foo", content: "ok" });
    const rows = [...boundary, { role: "user" as const, content: "go" }, signed("a"), result("a"), signed("b"), result("b")];
    const checkpoint = { compactNum: 2, messageCountAtTrigger: rows.length };
    const branch = async (summary?: string) => {
      const { loop, savedSessions } = makeLoop([{ ...checkpoint, ...(summary ? { summary } : {}) }], rows);
      return JSON.stringify(savedSessions.get((await loop.branchFromCheckpoint(2)).newSessionId));
    };
    const branched = await branch("what happened before");
    expect(branched).toContain("what happened before");
    expect(branched).toContain('"id":"b"');
    expect(branched).not.toContain("sig-");
    // Without a summary the rows are unchanged, and so is what each block follows.
    expect(await branch()).toContain("sig-b");
  });

  it("loads from snapshot, slices to messageCountAtTrigger, and persists branch metadata", async () => {
    const { loop, memoryManager, savedSessions, savedMetadata } = makeLoop([
      { compactNum: 1, messageCountAtTrigger: 2 },
    ]);
    // Empty post-compaction memory forces branching to read the checkpoint snapshot.

    const result = await loop.branchFromCheckpoint(1);
    const { newSessionId } = result;

    expect(memoryManager.sessions.loadCheckpointSnapshot).toHaveBeenCalledWith(loop.getSessionId(), 1,
    );

    expect(newSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.lastMessageRole).toBe("assistant");
    expect(result.shouldAutoContinue).toBe(false);

    const saved = savedSessions.get(newSessionId) as unknown[] | undefined;
    expect(saved).toBeDefined();
    expect(saved!.length).toBe(2);

    const meta = savedMetadata.get(newSessionId) as
      | Record<string, unknown> | undefined;
    expect(meta).toBeDefined();
    expect(meta!.parentSessionId).toBe(loop.getSessionId());
    expect(meta!.branchedFromCompactNum).toBe(1);
    expect(typeof meta!.branchedAt).toBe("string");
  });

  it("rehydrates checkpoint stub tool_results from artifacts before saving the branch", async () => {
    const raw = "artifact-backed result\n".repeat(120);
    const snapshot = [
      { role: "assistant" as const, content: "", toolCalls: [{ id: "tu-art", name: "long_output_query", input: {} }],
      },
      {
        role: "tool_result" as const,
        toolUseId: "tu-art",
        toolName: "long_output_query",
        content: "[tool_result truncated by host (Issue #902): tool=long_output_query, toolUseId=tu-art, originalBytes=12000]",
        meta: { serializedStub: true },
      },
    ];
    const { loop, memoryManager, savedSessions } = makeLoop(
      [{ compactNum: 1, messageCountAtTrigger: 2 }],
      snapshot,
    );
    memoryManager.sessions.rehydrateToolResultArtifacts.mockImplementation((_sessionId: string, messages: unknown[]) =>
      messages.map((message) => {
        if ((message as { role?: string; toolUseId?: string }).role !== "tool_result") return message;
        return {
          ...(message as Record<string, unknown>),
          content: raw,
          meta: {
            truncated: {
              originalLines: 120,
              originalTokens: 2000,
              originalBytes: raw.length,
              trimmedAt: "2026-05-19T00:00:00.000Z",
            },
          },
        };
      }),
    );
    memoryManager.sessions.loadToolResultArtifact.mockReturnValue({
      toolUseId: "tu-art",
      toolName: "long_output_query",
      content: raw,
      truncated: {
        originalLines: 120,
        originalTokens: 2000,
        originalBytes: raw.length,
        trimmedAt: "2026-05-19T00:00:00.000Z",
      },
      sha256: "sha",
      createdAt: "2026-05-19T00:00:00.000Z",
    });

    const { newSessionId } = await loop.branchFromCheckpoint(1);

    const saved = savedSessions.get(newSessionId) as Array<Record<string, unknown>>;
    expect(saved[1]).toMatchObject({
      role: "tool_result",
      toolUseId: "tu-art",
      content: raw,
      meta: {
        truncated: {
          originalLines: 120,
          originalTokens: 2000,
          originalBytes: raw.length,
        },
      },
    });
    expect((saved[1].meta as Record<string, unknown>).serializedStub,
    ).toBeUndefined();
    expect(memoryManager.sessions.rehydrateToolResultArtifacts).toHaveBeenCalledWith(loop.getSessionId(), snapshot,
    );
  });

  it("persists checkpoint summary as branch summaryPreamble", async () => {
    const { loop, savedMetadata } = makeLoop([
      { compactNum: 1, messageCountAtTrigger: 2, summary: "요약된 이전 맥락" },
    ]);

    const { newSessionId } = await loop.branchFromCheckpoint(1);

    const meta = savedMetadata.get(newSessionId) as
      | Record<string, unknown> | undefined;
    expect(meta?.summaryPreamble).toBe("요약된 이전 맥락");
  });

  it("marks a branch ending at a user message for automatic continuation", async () => {
    const { loop, savedSessions } = makeLoop([
      { compactNum: 1, messageCountAtTrigger: 3 },
    ]);

    const result = await loop.branchFromCheckpoint(1);

    expect(result.lastMessageRole).toBe("user");
    expect(result.shouldAutoContinue).toBe(true);
    expect((savedSessions.get(result.newSessionId) as unknown[] | undefined)?.at(-1),
    ).toMatchObject({
      role: "user",
    });
  });
});
