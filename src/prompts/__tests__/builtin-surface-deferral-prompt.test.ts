import { describe, expect, it } from "vitest";

import { SystemPromptBuilder } from "../system-prompt-builder.js";
import { loadLocaleMessages, translate } from "../../i18n/index.js";
import { ToolRegistry, TOOL_SEARCH_TOOL_NAME } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { resolveToolScope } from "../../engine/turn/tool-scope.js";
import { makePromptMemorySource, viewContextText } from "./test-helpers.js";

function readTool(name: string, deferredInSession?: (sessionId: string) => boolean) {
  return createDynamicTool({
    name,
    description: `${name} does one thing.`,
    source: "builtin",
    category: "read",
    isReadOnly: () => true,
    jsonSchema: { type: "object", properties: {} },
    ...(deferredInSession ? { deferredInSession } : {}),
    execute: async () => ({ output: "ok", isError: false }),
  });
}

describe("system prompt with a surface-gated builtin", () => {
  const surface = { open: false };
  const registry = new ToolRegistry();
  registry.register(readTool("surface_act", () => !surface.open));
  registry.register(readTool("plain_read"));
  registry.register(readTool(TOOL_SEARCH_TOOL_NAME));
  const builder = new SystemPromptBuilder({ memoryManager: makePromptMemorySource(), toolRegistry: registry });
  builder.setActiveSessionId("s-1");
  const turnScope = () => resolveToolScope("hello", { toolRegistry: registry } as Parameters<typeof resolveToolScope>[1], {
    lastTurnScope: null, lastTurnToolNames: null, sessionActivatedPluginIds: new Set(), sessionToolSearches: 0,
  }, new Set(), undefined, "s-1");

  it.each(["en", "ko"] as const)("points tool_search at the turn context in %s", async (locale) => {
    await loadLocaleMessages(locale);
    const description = translate(locale, "be_tools.toolSearchDescription");
    expect(description).toContain("<tool-catalog>");
    expect(description).toContain("<turn-context>");
    expect(description).not.toMatch(/system prompt/i);
  });

  it("keeps the deferred tool out of the cached system prompt and names it in the turn's catalogue", () => {
    surface.open = false;
    const scope = turnScope();
    builder.setToolScope(scope);
    const system = builder.build();
    expect(registry.getToolSchemasForScope(scope).map((tool) => tool.name)).toEqual(["plain_read", TOOL_SEARCH_TOOL_NAME]);
    expect(system).not.toContain("surface_act");

    const context = viewContextText(builder, { toolScope: scope });
    expect(context).toContain("<tool-catalog>");
    expect(context).toContain("- **surface_act**: surface_act does one thing.");
  });

  it("does not change the system prompt bytes when the surface opens mid-turn", () => {
    surface.open = false;
    const scope = turnScope();
    builder.setToolScope(scope);
    const before = builder.build();
    surface.open = true;
    expect(builder.build()).toBe(before);
    // The next turn's scope loads it, and its catalogue is empty.
    const next = turnScope();
    builder.setToolScope(next);
    expect(registry.getToolSchemasForScope(next).map((tool) => tool.name)).toContain("surface_act");
    expect(builder.build()).toBe(before);
    expect(viewContextText(builder, { toolScope: next })).not.toContain("<tool-catalog>");
  });
});
