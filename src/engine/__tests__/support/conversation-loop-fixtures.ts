import { randomUUID } from "node:crypto";
import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { createDynamicTool } from "../../../tools/base.js";
import { createCallTool } from "../../../tools/call-tool.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { fakeLlmSettings } from "../../../shared/__tests__/fake-llm-settings.js";
import type { ConversationLoopDeps } from "../../conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../../llm/types.js";
import type { TurnJournal } from "../../turn/turn-journal.js";
import { afterEach, vi } from "vitest";
import { join } from "node:path";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST, type ApprovalRequest } from "../../../permissions/approval-gate.js";
import { PermissionTestResources } from "../../../permissions/__tests__/test-resources.js";
import { allowOnceCardAnswer } from "../../../__tests__/support/approval-card-answer.js";
import { storedMetadata } from "../../../__tests__/support/stored-metadata.js";

const permissionResources = new PermissionTestResources();
const approvalGates = new Set<ApprovalGate>();

afterEach(async () => {
  for (const gate of approvalGates) gate.disposeAll();
  approvalGates.clear();
  await permissionResources.cleanup();
});

/** Exercise tool execution through real permission decisions and native one-shot approval. */
export function makeConversationPermissionDeps(choice: "allow-once" | "deny-once" = "allow-once"): Pick<ConversationLoopDeps, "permissionManager" | "approvalGate"> {
  const directory = permissionResources.makeTmpDir("ave-conversation-permissions-");
  const permissionManager = new PermissionManager(join(directory, "permissions.json"));
  permissionManager.setMode("allow");
  const contents = {
    isDestroyed: () => false,
    send: (channel: string, card: ApprovalRequest) => {
      if (channel === IPC_APPROVAL_REQUEST) queueMicrotask(() => {
        void approvalGate.resolveWithFreshIdentity(card.id, { ...allowOnceCardAnswer(card), choice }, { surface: testSurface(contents), frame: "main" });
      });
    },
  };
  const approvalGate = new ApprovalGate(testSurface(contents));
  approvalGates.add(approvalGate);
  return { permissionManager, approvalGate };
}

export class ScriptedTurnProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  private index = 0;

  constructor(private readonly turns: StreamEvent[][]) {}

  async *streamTurn(): AsyncIterable<StreamEvent> {
    yield* this.turns[this.index++] ?? [];
  }
}

export function makeTurnJournalStore() {
  return {
    beginTurnJournal: vi.fn(async () => undefined),
    appendSessionProgress: vi.fn(async () => "appended" as const),
    writeTurnPartial: vi.fn(async () => undefined),
    endTurnJournal: vi.fn(),
    clearTurnJournal: vi.fn(),
  } satisfies ConstructorParameters<typeof TurnJournal>[0]["sessions"];
}

export function makeBasicConversationLoopDeps(
  overrides: Record<string, unknown> = {},
): ConversationLoopDeps {
  return {
    settingsService: { get: () => fakeLlmSettings(), getSecret: () => "test-key" },
    systemPromptBuilder: { build: () => "system" },
    toolRegistry: new ToolRegistry(),
    memoryManager: { sessions: { ...makeTurnJournalStore(), saveSession: () => {}, listSessions: () => [], readSessionMetadataStrict: () => storedMetadata(null) } },
    ...makeConversationPermissionDeps(),
    ...overrides,
  } as unknown as ConversationLoopDeps;
}

/** One model round that calls this tool. */
export function toolCallRound(name: string, input: Record<string, unknown> = {}): StreamEvent[] {
  return [{ type: "tool_call", id: randomUUID(), name, input }, { type: "message_complete", stopReason: "tool_use" }];
}

/** The same with an id of the test's own. */
export function toolRound(id: string, name: string, input: Record<string, unknown> = {}): StreamEvent[] {
  return [{ type: "tool_call", id, name, input }, { type: "message_complete", stopReason: "tool_use" }];
}

/** One model round that answers in text. */
export function said(text: string): StreamEvent[] {
  return [{ type: "text_delta", text }, { type: "message_complete", stopReason: "end_turn" }];
}

/** So many tools, however small, that an extension or server is held back. */
export const ENOUGH_TO_HOLD_BACK = 400;

/** A server with so many tools that they are held back; a search for "ledger" finds them. */
export function registerHeldBackServer(registry: ToolRegistry): void {
  registry.register(createCallTool());
  for (let index = 0; index < ENOUGH_TO_HOLD_BACK; index++) {
    registry.register(createDynamicTool({
      name: `ledger_lookup_${index}`, description: "Reads one ledger row.", source: "mcp", mcpServerId: "ledger", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "row", isError: false }),
    }));
  }
}
