import { afterEach, describe, expect, it, vi } from "vitest";
import { getLocale, setLocale } from "../../i18n/index.js";
import { estimateTokens } from "../../shared/token-estimate.js";
import { onDemandLineLimit } from "../../shared/tool-exposure-policy.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createToolSearchTool } from "../../tools/tool-search.js";
import { fitSourceLines } from "../source-lines.js";
import { SystemPromptBuilder } from "../system-prompt-builder.js";
import { makePromptMemorySource, viewContextText } from "./test-helpers.js";

afterEach(() => { vi.unstubAllEnvs(); });

const source = (name: string, count: number) => ({ source: name, lines: `${name} described `.repeat(count), names: `${name} `.repeat(count) });

describe("the shared limit for lines", () => {
  const sources = [source("small", 10), source("large", 100), source("middle", 50)];
  const whole = (which: number[]) => sources.reduce((sum, { lines, names }, index) => sum + estimateTokens(which.includes(index) ? lines : names), 0);

  it.each([
    ["everything fits", [0, 1, 2]], ["the largest gives way first", [0, 2]], ["then the next", [0]], ["and at last all", []],
  ])("%s", (_case, described) => {
    expect(fitSourceLines(sources, whole(described))).toEqual(sources.map(({ lines, names }, index) => described.includes(index) ? lines : names));
  });

  it("leaves no name out, however low the limit", () => {
    expect(fitSourceLines(sources, 0)).toEqual(sources.map(({ names }) => names));
  });

  it("takes another limit from a development run, and no nonsense", () => {
    expect(onDemandLineLimit({})).toBe(8_000);
    expect(onDemandLineLimit({ AVE_DEV_ON_DEMAND_LINE_LIMIT: "0" })).toBe(0);
    expect(() => onDemandLineLimit({ AVE_DEV_ON_DEMAND_LINE_LIMIT: "few" })).toThrow("AVE_DEV_ON_DEMAND_LINE_LIMIT");
  });
});

/** Tools of servers and skills of a person in one index. */
function index(tools: Record<string, number>, skills: number): string {
  const toolRegistry = new ToolRegistry();
  for (const [mcpServerId, count] of Object.entries(tools)) for (let i = 0; i < count; i++) toolRegistry.register(createDynamicTool({
    name: `${mcpServerId}_${i}`, description: `Does the thing number ${i} of ${mcpServerId} for a person who asks.`, source: "mcp", mcpServerId, category: "read",
    isReadOnly: () => true, jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "", isError: false }),
  }));
  const builder = new SystemPromptBuilder({
    toolRegistry, memoryManager: makePromptMemorySource(),
    getAvailableSkills: () => Array.from({ length: skills }, (_, i) => ({ name: `skill-${i}`, description: `Knows how to do the thing number ${i}.`, triggers: [] })),
  });
  const toolScope = { activePluginIds: new Set<string>(), includeBuiltins: true, includeMcp: true, includeEgress: true, deferral: true };
  builder.setToolScope(toolScope);
  return viewContextText(builder, { toolScope });
}

describe("the index of tools and skills", () => {
  it.each([
    ["en", "Before you say that something is not possible or not visible, or answer in plain text what the person asked for as a document, chart or page, look here."],
    ["ko", "할 수 없다거나 보이지 않는다고 말하기 전에, 또 문서·차트·페이지로 부탁받은 것을 글로만 답하기 전에 여기를 먼저 보세요."],
  ] as const)("says when to look, above the lines and in the lookup itself (%s)", (locale, sentence) => {
    const before = getLocale();
    setLocale(locale);
    try {
      expect(index({ tickets: 1 }, 0)).toContain(sentence);
      expect(createToolSearchTool().description).toContain(sentence);
    } finally {
      setLocale(before);
    }
  });

  it("describes everything while it fits", () => {
    const text = index({ tickets: 20 }, 20);
    expect(text).toContain("- **tickets_19**: Does the thing");
    expect(text).toContain('- "skill-19": Knows how');
  });

  it("counts tools and skills together, and names the largest source only", () => {
    const text = index({ tickets: 20, warehouse: 250 }, 60);
    expect(text).toContain("- **tickets_19**: Does the thing");
    expect(text).toContain('- "skill-59": Knows how');
    expect(text).toMatch(/### mcp:warehouse\n[^\n]*tool_search[^\n]*\nwarehouse_0, /);
    for (let i = 0; i < 250; i++) expect(text).toMatch(new RegExp(`\\bwarehouse_${i}\\b`));
    expect(text).not.toContain("of warehouse");
  });

  it("keeps the names of skills inside the untrusted fence", () => {
    vi.stubEnv("AVE_DEV_ON_DEMAND_LINE_LIMIT", "0");
    const text = index({ tickets: 2 }, 3);
    expect(text).toMatch(/<ave-available-skills trust="untrusted-metadata">\n[^\n]*\n"skill-0", "skill-1", "skill-2"\n<\/ave-available-skills>/);
    expect(text).toContain("\ntickets_0, tickets_1\n");
  });
});
