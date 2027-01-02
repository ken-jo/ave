import { vi } from "vitest";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import type { ConversationLoopDeps } from "../conversation-loop.js";
import type { GenericMessage, LLMVendor, StreamEvent } from "../llm/types.js";
import type { CompactWithBoundaryResult } from "../structured-compact.js";
import { CompressionStatus } from "../../shared/compact-status.js";
import { unusedNetworkFetch, unusedProviderFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { makeConversationPermissionDeps, makeTurnJournalStore } from "./support/conversation-loop-fixtures.js";
import { metadataIfReadable } from "../../memory/session-metadata-read.js";
import { storedMetadata } from "../../__tests__/support/stored-metadata.js";

export function makeConversationLoopSettings(
  autoCompact = true,
  model = "claude-sonnet-4-5",
  provider: LLMVendor = "claude",
): ConversationLoopDeps["settingsService"] {
  return {
    get: (key: string) => {
      if (key === "chat") return { systemPrompt: "", autoCompact };
      if (key === "llm") return fakeLlmSettings({ provider, model });
      return {};
    },
    getAll: () => ({}),
    patch: vi.fn(),
    getSecret: () => null,
    setSecret: vi.fn(),
    deleteSecret: vi.fn(),
  } as unknown as ConversationLoopDeps["settingsService"];
}

export function makeConversationLoopMemoryManager(
  messages: GenericMessage[] | null = [],
  sessionId = "abe633f3-a47a-4758-874e-abe9160daf36",
): ConversationLoopDeps["memoryManager"] {
  type Sessions = ConversationLoopDeps["memoryManager"]["sessions"];
  const sessions: Record<string, GenericMessage[]> = messages === null ? {} : { [sessionId]: messages };
  return {
    ...makePromptMemorySource(),
    sessions: {
      ...makeTurnJournalStore(),
      listSessions: () => Object.keys(sessions).map((id) => ({ id, modifiedAt: new Date() })),
      loadSession: (id: string) => sessions[id] ?? null,
      readSessionMetadataStrict: vi.fn(() => storedMetadata(null)),
      saveSession: vi.fn((id: string, msgs: GenericMessage[]) => {
        sessions[id] = msgs;
      }),
      saveSessionMetadata: vi.fn(),
      async updateSessionMetadata(this: Sessions, ...[id, edit, options]: Parameters<Sessions["updateSessionMetadata"]>) {
        const next = edit(metadataIfReadable(this.readSessionMetadataStrict(id)));
        if (next !== undefined) await this.saveSessionMetadata(id, next, options?.hint);
      },
      appendCheckpoint: vi.fn<Sessions["appendCheckpoint"]>((meta, cp) => ({
        ...meta, checkpoints: [...(meta.checkpoints ?? []), cp],
      })),
      saveCheckpointSnapshot: vi.fn(),
      keepTranscriptTitle: vi.fn(),
    },
    getMemoryIndex: () => "",
    getUserPreferences: () => "",
    listMemoryEntries: () => [],
    saveMemory: vi.fn(),
    deleteMemory: vi.fn(),
    searchMemoryEntries: vi.fn(),
    getMemoryContext: () => "",
    updateUserPreferences: vi.fn(),
  } as unknown as ConversationLoopDeps["memoryManager"];
}

export function makeConversationLoopLongHistory(count = 20): GenericMessage[] {
  const messages: GenericMessage[] = [];
  for (let i = 0; i < count; i += 1) {
    messages.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `msg-${i} ${"x".repeat(200)}`,
    });
  }
  return messages;
}

export function makeConversationLoopMemoryReviewer(): NonNullable<ConversationLoopDeps["memoryReviewer"]> {
  return {
    review: async () => "reviewed recap",
  };
}

export function makeConversationLoopDeps(
  overrides: Partial<ConversationLoopDeps> = {},
): ConversationLoopDeps {
  return {
    approvalSurface: "interactive",
    settingsService: makeConversationLoopSettings(),
    systemPromptBuilder: {
      build: () => "system",
      setToolScope: vi.fn(),
      setOriginSource: vi.fn(),
      setActiveSessionId: vi.fn(),
      setActiveRolePrompt: vi.fn(),
    } as unknown as ConversationLoopDeps["systemPromptBuilder"],
    toolRegistry: {
      listAll: () => [],
      getToolCatalogForScope: () => [],
      getToolSchemasForScope: () => [],
      // Model-visible tools exclude app-only tools even when the executable registry includes them.
      getVisibleTools: () => [],
      getModelVisibleTools: () => [],
    } as unknown as ConversationLoopDeps["toolRegistry"],
    memoryManager: makeConversationLoopMemoryManager(),
    memoryReviewer: makeConversationLoopMemoryReviewer(),
    networkFetch: unusedNetworkFetch,
    providerFetch: unusedProviderFetch,
    ...makeConversationPermissionDeps(),
    ...overrides,
  };
}

export function makeConversationTurnProvider() {
  return {
    vendor: "claude" as const,
    streamTurn: async function* () {
      yield { type: "text_delta" as const, text: "ok" };
      yield { type: "message_complete" as const };
    },
  };
}

// ASCII filler keeps token thresholds predictable; Hangul uses a different estimator weight.
export function makeHistoryExceedingEstimateThreshold(threshold: number): GenericMessage[] {
  const charsPerMsg = (threshold / 2 + 500) * 4;
  return [
    { role: "user", content: "a".repeat(Math.ceil(charsPerMsg)) },
    { role: "assistant", content: "b".repeat(Math.ceil(charsPerMsg)) },
  ];
}

// Include the boundary summary and preserved tail consumed by the loop.
export function makeSyntheticCompactResult(
  originalMessages: GenericMessage[],
): CompactWithBoundaryResult {
  const boundaryStub: GenericMessage = {
    role: "user",
    content: "[compact boundary stub]",
    meta: {
      compactBoundary: true,
      compactNum: 1,
      checkpointMeta: {
        removedMessages: Math.max(0, originalMessages.length - 2),
        freedTokens: 1_000,
        compactNum: 1,
        trigger: "auto-compact",
      },
    },
  };
  const recent = originalMessages.slice(-2);
  return {
    status: CompressionStatus.SUMMARIZED,
    boundary: {
      id: "test-boundary-1",
      compactNum: 1,
      summary: { goal: "test", constraints: "", progress: "", decisions: "", files: [], nextSteps: "", criticalContext: "", currentPlan: "", verificationState: "", openBlockers: "", unsafePendingActions: "", lastToolBoundary: "" },
      toolBoundaryLedger: [],
      pinnedArtifacts: [],
      createdAt: new Date().toISOString(),
    } as unknown as NonNullable<CompactWithBoundaryResult["boundary"]>,
    newHistory: [boundaryStub, ...recent],
    removedCount: originalMessages.length - recent.length - 1,
    estimatedAfter: 100,
    truncatedCount: 0,
  };
}

export function endTurnScript(text: string): StreamEvent[][] {
  return [
    [
      { type: "text_delta", text },
      { type: "message_complete", stopReason: "end_turn" },
    ],
  ];
}

/** One provider round that asks for a single tool call with no input. */
export function toolCallRound(id: string, name: string): StreamEvent[] {
  return [
    { type: "tool_call", id, name, input: {} },
    { type: "message_complete", stopReason: "tool_use" },
  ];
}
