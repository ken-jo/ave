import { readFileSync } from "node:fs";
import { getLocale, loadLocaleMessages, setLocale } from "../../i18n/index.js";
import { formatManagedAgentsBlock } from "../../shared/managed-agents-markers.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SystemPromptBuilder } from "../system-prompt-builder.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { makePromptMemorySource } from "./test-helpers.js";

function makeToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(
    createDynamicTool({
      name: "bash",
      description: "Run a shell command.",
      source: "builtin",
      category: "shell",
      jsonSchema: { type: "object", properties: {} },
      execute: async () => ({ output: "", isError: false }),
    }),
  );
  return registry;
}

function makeBuilderWithMemory(): SystemPromptBuilder {
  return new SystemPromptBuilder({
    memoryManager: makePromptMemorySource({
      getAgentsMd: () => "# Agents\n\nProject conventions go here.",
      getPromptMemoryIndex: () => "# Memory Index\n\n- [A](./a.md)\n- [B](./b.md)",
      getPromptUserPreferences: () => "Prefers concise answers.",
    }),
    toolRegistry: makeToolRegistry(),
  });
}

describe("SystemPromptBuilder — getSourceSizeBreakdown", () => {
  it("returns one entry per assembled non-empty source", () => {
    const builder = makeBuilderWithMemory();
    const { sources } = builder.getSourceSizeBreakdown();

    expect(sources.length).toBeGreaterThan(0);
    for (const entry of sources) {
      expect(entry.chars).toBeGreaterThan(0);
      expect(entry.estTokens).toBeGreaterThan(0);
      expect(typeof entry.label).toBe("string");
      expect(entry.label.length).toBeGreaterThan(0);
    }
  });

  it("reconciles per-source chars (+ join separators) with build().length", () => {
    const builder = makeBuilderWithMemory();
    const prompt = builder.build();
    const { sources, totalChars } = builder.getSourceSizeBreakdown();

    const joinChars = sources.length > 1 ? (sources.length - 1) * 2 : 0;
    const charsSum = sources.reduce((sum, s) => sum + s.chars, 0);

    expect(totalChars).toBe(charsSum + joinChars);
    expect(totalChars).toBe(prompt.length);
  });

  it("totalEstTokens equals the sum of per-source estTokens", () => {
    const builder = makeBuilderWithMemory();
    const { sources, totalEstTokens } = builder.getSourceSizeBreakdown();
    const tokenSum = sources.reduce((sum, s) => sum + s.estTokens, 0);
    expect(totalEstTokens).toBe(tokenSum);
  });

  it("sorts entries descending by chars", () => {
    const builder = makeBuilderWithMemory();
    const { sources } = builder.getSourceSizeBreakdown();
    for (let i = 1; i < sources.length; i++) {
      expect(sources[i - 1].chars).toBeGreaterThanOrEqual(sources[i].chars);
    }
  });

  it("includes the expected representative source labels (resident sections only)", () => {
    const builder = makeBuilderWithMemory();
    const labels = builder.getSourceSizeBreakdown().sources.map((s) => s.label);
    expect(labels).toContain("Secret Exposure Guidance");
    expect(labels).toContain("Tool Use Strategy");
    // Memory changes between turns, so it is turn context, not a system prompt source.
    expect(labels).not.toContain("Memory & Knowledge");
  });

  it("is pure — repeated calls return identical totals and do not mutate state", () => {
    const builder = makeBuilderWithMemory();
    const first = builder.getSourceSizeBreakdown();
    const second = builder.getSourceSizeBreakdown();
    expect(second.totalChars).toBe(first.totalChars);
    expect(second.totalEstTokens).toBe(first.totalEstTokens);
    expect(builder.build().length).toBe(first.totalChars);
  });
});

describe("SystemPromptBuilder — AVE_DEV_PROMPT_SOURCE_DUMP gate (no behavior change)", () => {
  const savedDump = process.env.AVE_DEV_PROMPT_SOURCE_DUMP;
  const savedNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-17T10:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    if (savedDump === undefined) delete process.env.AVE_DEV_PROMPT_SOURCE_DUMP;
    else process.env.AVE_DEV_PROMPT_SOURCE_DUMP = savedDump;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
  });

  it("produces byte-identical prompt whether the dev dump flag is set or not", () => {
    delete process.env.AVE_DEV_PROMPT_SOURCE_DUMP;
    const withoutFlag = makeBuilderWithMemory().build();

    process.env.AVE_DEV_PROMPT_SOURCE_DUMP = "1";
    const withFlag = makeBuilderWithMemory().build();

    expect(withFlag).toBe(withoutFlag);
  });

  it("does not log under production NODE_ENV even when the flag is set", () => {
    process.env.NODE_ENV = "production";
    process.env.AVE_DEV_PROMPT_SOURCE_DUMP = "1";
    const prod = makeBuilderWithMemory().build();

    delete process.env.NODE_ENV;
    delete process.env.AVE_DEV_PROMPT_SOURCE_DUMP;
    const dev = makeBuilderWithMemory().build();

    expect(prod).toBe(dev);
  });
});

it.each(["en", "ko"] as const)("fits the shipped static prompt and managed instructions budget in %s", async (locale) => {
  const previous = getLocale();
  await loadLocaleMessages(locale);
  setLocale(locale);
  try {
    const body = readFileSync(new URL("../../../resources/AGENTS.md", import.meta.url), "utf8");
    const builder = new SystemPromptBuilder({
      memoryManager: makePromptMemorySource({ getAgentsMd: () => formatManagedAgentsBlock("1.2.3", body, "\n", "\n") }),
      toolRegistry: new ToolRegistry(),
    });
    const { sources } = builder.getSourceSizeBreakdown();
    const shippedIds = new Set(builder.listSources().filter((source) => source.refresh === "static" || source.id === 2).map(({ id }) => id));
    const shipped = sources.filter(({ id }) => shippedIds.has(id));
    const tokens = shipped.reduce((sum, source) => sum + source.estTokens, 0);
    process.stdout.write(`Static prompt and managed instructions (${locale}): ${tokens} tokens\n`);
    // PR 956 static host sources plus the 1.1 secret-exposure guidance (owner 2026-12-12); measure any further growth.
    expect(tokens).toBeLessThanOrEqual(2_033);
  } finally {
    setLocale(previous);
  }
});
