import { vi } from "vitest";

import type { PromptMemorySource } from "../../memory/memory-manager.js";
import { ToolRegistry } from "../../tools/registry.js";
import { SystemPromptBuilder, type TurnContextView, type TurnMemoryUse } from "../system-prompt-builder.js";
import { renderTurnContext } from "../turn-context.js";

export function makePromptMemorySource(
  overrides: Partial<PromptMemorySource> = {},
): PromptMemorySource {
  return {
    getAgentsMd: vi.fn(() => ""),
    getProjectAgentsMd: vi.fn((projectRoot: string) => ({ projectRoot, layers: [], totalBytes: 0, watchedPaths: [] })),
    getPromptUserPreferences: vi.fn(() => ""),
    getPromptMemoryIndex: vi.fn(() => ""),
    getPromptLongTermMemoryOverview: vi.fn(() => ""),
    selectRelevantMemories: vi.fn(() => ({ entries: [], context: "", usedTokens: 0 })),
    prepareMemoryQuery: vi.fn(async () => {}),
    ...overrides,
  };
}

export function makeSystemPromptBuilder(): SystemPromptBuilder {
  return new SystemPromptBuilder({
    memoryManager: makePromptMemorySource(),
    toolRegistry: new ToolRegistry(),
  });
}

/** A turn-context view with no tool scope, session or role preset. */
export const EMPTY_TURN_CONTEXT_VIEW: TurnContextView = { toolScope: null, sessionId: null, rolePrompt: null };

/** The full turn-context block a builder renders with no earlier copy in history. */
export function turnContextText(
  builder: Pick<SystemPromptBuilder, "turnContextItems">,
  memoryQuery: string,
  originSource: string | null,
  memoryUse?: TurnMemoryUse,
  view: TurnContextView = EMPTY_TURN_CONTEXT_VIEW,
): string {
  return renderTurnContext(builder.turnContextItems(view, { text: memoryQuery, previousTurns: [] }, originSource, memoryUse)).text ?? "";
}

/** The turn-context block for `view` alone (no memory query, no staged origin). */
export function viewContextText(builder: Pick<SystemPromptBuilder, "turnContextItems">, view: Partial<TurnContextView>): string {
  return turnContextText(builder, "", null, undefined, { ...EMPTY_TURN_CONTEXT_VIEW, ...view });
}
