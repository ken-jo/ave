import { describe, it, expect } from "vitest";

import { SystemPromptBuilder } from "../system-prompt-builder.js";
import { ToolRegistry } from "../../tools/registry.js";
import { makePromptMemorySource, viewContextText } from "./test-helpers.js";
import { createDynamicTool } from "../../tools/base.js";

function seedRegistry(): ToolRegistry {
  const r = new ToolRegistry();
  r.register(createDynamicTool({
    name: "bash",
    description: "명령을 실행합니다.",
    source: "builtin",
    category: "shell",
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: "", isError: false }),
  }));
  r.register(createDynamicTool({
    name: "meeting_start",
    description: "회의 녹음을 시작합니다.",
    source: "plugin",
    category: "read",
    pluginId: "com.example.meeting",
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: "", isError: false }),
  }));
  r.register(createDynamicTool({
    name: "meeting_stop",
    description: "회의 녹음을 종료합니다.",
    source: "plugin",
    category: "write",
    pluginId: "com.example.meeting",
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: "", isError: false }),
  }));
  return r;
}

function makeBuilder(toolRegistry: ToolRegistry): SystemPromptBuilder {
  return new SystemPromptBuilder({
    memoryManager: makePromptMemorySource(),
    toolRegistry,
  });
}

/** The system prompt (loaded tool listing) and the turn context (deferred tool catalog) for one scope. */
function fullPrompt(builder: SystemPromptBuilder, toolScope: Parameters<SystemPromptBuilder["setToolScope"]>[0]): string {
  builder.setToolScope(toolScope);
  return `${builder.build()}\n\n${viewContextText(builder, { toolScope })}`;
}

describe("SystemPromptBuilder — tool catalog (Tool-Level Deferral)", () => {
  it("renders deferred tools + tool_search instruction", () => {
    const builder = makeBuilder(seedRegistry());
    const toolScope = ({
      activePluginIds: new Set(["com.example.meeting"]),
      loadedToolNames: new Set(["meeting_start"]),
      includeBuiltins: true,
      includeMcp: false,
      includeEgress: true,
      deferral: true,
    });
    const prompt = fullPrompt(builder, toolScope);
    expect(prompt).toContain("<tool-catalog>");
    expect(prompt).toContain("tool_search");
    expect(prompt).toContain("### plugin:com.example.meeting");
    expect(prompt).toContain("plugin:<id>/mcp:<id> 도구를 builtin 으로 설명하지 마세요.");
    expect(prompt).toContain("**meeting_stop**");
    const catalogBlock = prompt.slice(prompt.indexOf("<tool-catalog>"));
    expect(catalogBlock).not.toContain("**meeting_start**");
  });

  it("omits catalog when deferral=false because eager mode exposes the full suite", () => {
    const builder = makeBuilder(seedRegistry());
    const toolScope = ({
      activePluginIds: new Set(["com.example.meeting"]),
      includeBuiltins: true,
      includeMcp: false,
      includeEgress: true,
      deferral: false,
    });
    const prompt = fullPrompt(builder, toolScope);
    expect(prompt).toContain("<available-tools>");
    expect(prompt).toContain("현재 로드되어 있어도 builtin 이라는 뜻은 아닙니다.");
    expect(prompt).toContain("### plugin:com.example.meeting\n- meeting_start\n- meeting_stop");
    expect(prompt).not.toContain("<tool-catalog>");
    expect(prompt).not.toContain("사용하려면 먼저 `tool_search({query})`");
  });

  it("names each loaded extension tool under its source and leaves the descriptions to the tool definitions", () => {
    const registry = seedRegistry();
    const builder = makeBuilder(registry);
    const toolScope = {
      activePluginIds: new Set(["com.example.meeting"]), includeBuiltins: true, includeMcp: true, includeEgress: true, deferral: false,
    };
    const prompt = fullPrompt(builder, toolScope);
    const definitions = registry.getToolSchemasForScope(toolScope);
    expect(definitions.map((tool) => tool.name)).toEqual(["bash", "meeting_start", "meeting_stop"]);
    for (const { description } of definitions) expect(prompt).not.toContain(description);
    expect(prompt).not.toContain("### builtin");
    // The prompt is not rebuilt when a tool loads mid-turn, so it must not say what an unlisted tool is.
    expect(prompt).not.toContain("나머지 로드된 도구");
  });

  it("omits the tool section when only builtins without shared guidance are loaded", () => {
    const toolScope = {
      activePluginIds: new Set<string>(), includeBuiltins: true, includeMcp: false, includeEgress: true, deferral: false,
    };
    expect(fullPrompt(makeBuilder(seedRegistry()), toolScope)).not.toContain("<available-tools>");
  });

  it("nothing deferred → section omitted", () => {
    const builder = makeBuilder(seedRegistry());
    const toolScope = ({
      activePluginIds: new Set(["com.example.meeting"]),
      loadedToolNames: new Set(["meeting_start", "meeting_stop"]),
      includeBuiltins: true,
      includeMcp: false,
      includeEgress: true,
      deferral: true,
    });
    const prompt = fullPrompt(builder, toolScope);
    expect(prompt).not.toContain("<tool-catalog>");
  });
});
