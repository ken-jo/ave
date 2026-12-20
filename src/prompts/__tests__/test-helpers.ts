import { vi } from "vitest";

import type { PromptMemorySource } from "../../memory/memory-manager.js";
import { ToolRegistry } from "../../tools/registry.js";
import { SystemPromptBuilder, type TurnMemoryUse } from "../system-prompt-builder.js";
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

/** The full turn-context block a builder renders with no earlier copy in history. */
export function turnContextText(
  builder: Pick<SystemPromptBuilder, "turnContextItems">,
  memoryQuery: string,
  originSource: string | null,
  memoryUse?: TurnMemoryUse,
): string {
  return renderTurnContext(builder.turnContextItems({ text: memoryQuery, previousTurns: [] }, originSource, memoryUse)).text ?? "";
}
