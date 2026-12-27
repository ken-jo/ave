import { describe, expect, it } from "vitest";
import { shouldDeferToolSchemas } from "../tool-scope.js";
import { EXTENSION_TOOL_TOKEN_LIMIT } from "../../../shared/tool-exposure-policy.js";
import { estimateTokens } from "../../../shared/token-estimate.js";
import { turnExtensionPolicyContext } from "../../../shared/turn-extension-policy.js";
import { createCallTool } from "../../../tools/call-tool.js";
import { createDynamicTool } from "../../../tools/base.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { createToolSearchTool } from "../../../tools/tool-search.js";
import type { ConversationLoopDeps } from "../types.js";

/** `count` extension tools of about `tokens` tokens each. */
function makeDeps(count: number, tokens: number, opts: { letter?: string; lookup?: boolean } = {}): ConversationLoopDeps {
  const toolRegistry = new ToolRegistry();
  if (opts.lookup !== false) {
    toolRegistry.register(createToolSearchTool());
    toolRegistry.register(createCallTool());
  }
  const letter = opts.letter ?? "x";
  for (let index = 0; index < count; index++) {
    const definition = (text: string) => ({ name: `tool_${String(index).padStart(4, "0")}`, description: text, input_schema: { type: "object", properties: {} } });
    const room = tokens - estimateTokens(JSON.stringify(definition("")));
    const { name, description, input_schema } = definition(letter.repeat(Math.floor((room * 4) / (letter === "가" ? 4 : 1))));
    toolRegistry.register(createDynamicTool({
      name, description, source: "plugin", pluginId: "p", category: "read", isReadOnly: () => true, jsonSchema: input_schema, execute: async () => ({ output: "", isError: false }),
    }));
  }
  return { headless: false, toolRegistry } as unknown as ConversationLoopDeps;
}
const held = (deps: ConversationLoopDeps, active = ["p"], already?: boolean) => shouldDeferToolSchemas(deps, new Set(active), undefined, already);

describe("the limit for the tools of extensions and servers", () => {
  it.each([
    ["few large ones under it", 10, EXTENSION_TOOL_TOKEN_LIMIT / 10 - 10, false],
    ["few large ones over it", 10, EXTENSION_TOOL_TOKEN_LIMIT / 10 + 10, true],
    ["many small ones under it", 180, 40, false],
    ["many small ones over it", 220, 40, true],
    ["just below the count limit", 199, 39, false],
    ["at the count limit but below the token limit", 200, 39, true],
  ])("holds back the list at either limit: %s", (_case, count, tokens, expected) => {
    expect(held(makeDeps(count, tokens))).toBe(expected);
  });

  it("counts Korean text as a request does", () => {
    expect(held(makeDeps(10, EXTENSION_TOOL_TOKEN_LIMIT / 10 + 10, { letter: "가" }))).toBe(true);
    expect(held(makeDeps(10, EXTENSION_TOOL_TOKEN_LIMIT / 10 - 10, { letter: "가" }))).toBe(false);
  });

  it("counts only what is in scope", () => {
    expect(held(makeDeps(40, 1_000), ["another"])).toBe(false);
    expect(held(makeDeps(0, 0))).toBe(false);
  });

  it("stays as it was decided for the conversation when less is left", () => {
    expect(held(makeDeps(1, 50), ["p"], true)).toBe(true);
  });

  it("holds nothing back in a run that could not look it up", () => {
    expect(held(makeDeps(40, 1_000, { lookup: false }), ["p"], true)).toBe(false);
    const deps = makeDeps(40, 1_000);
    expect(turnExtensionPolicyContext.run({ unattendedStage: { runKey: "r", stageId: "s" } } as never, () => held(deps))).toBe(false);
  });
});
