import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { estimateTokens } from "../auto-compact.js";
import type { GenericMessage } from "../llm/types.js";
import { compactWithBoundary, SUMMARY_TEMPLATE_HEADERS_V1, type CompactWithBoundaryArgs } from "../structured-compact.js";

const SUMMARY = SUMMARY_TEMPLATE_HEADERS_V1.map((header) => `## ${header}\nrecorded`).join("\n\n");
const TAIL: GenericMessage[] = [{ role: "user", content: "next question" }, { role: "assistant", content: "next answer" }];

/** `chars` long, with one fact at the beginning, in the middle and at the end. */
function withFacts(name: string, chars: number): string {
  const half = "plain filler words ".repeat(Math.ceil(chars / 38)).slice(0, chars / 2);
  return `${name}-begin=4711 ${half} ${name}-middle=4712 ${half} ${name}-end=4713`;
}
const facts = (name: string) => [`${name}-begin=4711`, `${name}-middle=4712`, `${name}-end=4713`];
const held = (prompt: string, name: string) => facts(name).filter((fact) => prompt.includes(fact)).length;

const person = (name: string, chars: number): GenericMessage => ({ role: "user", content: withFacts(name, chars) });
const assistant = (name: string, chars: number): GenericMessage => ({ role: "assistant", content: withFacts(name, chars) });
const toolRound = (name: string, chars: number): GenericMessage[] => [
  { role: "assistant", content: "", toolCalls: [{ id: name, name: "read_file", input: {} }] },
  { role: "tool_result", toolUseId: name, toolName: "read_file", content: withFacts(name, chars) },
];

describe("what the summary request carries", () => {
  let home: string;
  let before: string | undefined;
  beforeEach(() => {
    before = process.env.AVE_HOME;
    home = mkdtempSync(join(tmpdir(), "ave-whole-text-"));
    process.env.AVE_HOME = home;
  });
  afterEach(async () => {
    if (before === undefined) delete process.env.AVE_HOME;
    else process.env.AVE_HOME = before;
    await cleanupTmpDir(home);
  });

  async function promptFor(rows: GenericMessage[], options: Partial<CompactWithBoundaryArgs> = {}): Promise<string> {
    const prompts: string[] = [];
    await compactWithBoundary({
      prefixCheckedThinking: true, wireRoute: { imageRoute: { kind: "openai" } }, buildProviderMessages: (messages) => messages,
      messages: [...rows, ...TAIL], memoryReviewer: { review: async (_task, prompt) => { prompts.push(prompt); return SUMMARY; } },
      preserveRecentTokens: 50, preserveRecentTurns: 1, sessionId: "whole-text", preflightTokens: 100_000, compactNum: 1, ...options,
    });
    expect(prompts).toHaveLength(1);
    return prompts[0] ?? "";
  }

  it("holds facts from everywhere in 30,000-character messages of every role", async () => {
    const prompt = await promptFor([
      person("person1", 30_000), assistant("answer1", 30_000), ...toolRound("result1", 30_000), person("person2", 30_000), person("person3", 30_000),
    ]);
    for (const name of ["person1", "answer1", "result1", "person2", "person3"]) expect([name, held(prompt, name)]).toEqual([name, 3]);
    expect(prompt).not.toContain("left out");
  });

  it("reads a message above the archive threshold from its beginning", async () => {
    const prompt = await promptFor([person("huge", 160_000)]);
    expect(held(prompt, "huge")).toBe(3);
  });

  // About 7,500 (oldest result), 7,500 (newer result), 5,000 (answer) and 5,000 tokens (person).
  const mixed = [...toolRound("old", 30_000), ...toolRound("new", 30_000), assistant("answer", 20_000), person("person", 20_000)];
  it.each([
    { room: "all", tokens: 40_000, old: 3, fresh: 3, answer: 3, person: 3 },
    { room: "a cut in the oldest result", tokens: 27_000, old: 2, fresh: 3, answer: 3, person: 3 },
    { room: "a cut in both results", tokens: 18_000, old: 2, fresh: 2, answer: 3, person: 3 },
    { room: "no result", tokens: 12_100, old: 0, fresh: 0, answer: 3, person: 3 },
    { room: "a cut in the answer too", tokens: 10_000, old: 0, fresh: 0, answer: 2, person: 3 },
    { room: "a cut in the person's text last", tokens: 5_000, old: 0, fresh: 0, answer: 0, person: 2 },
  ])("shortens in order and only as far as needed: room for $room", async ({ tokens, ...expected }) => {
    const prompt = await promptFor(mixed, { summaryInputTokens: tokens });
    expect(estimateTokens(prompt)).toBeLessThanOrEqual(tokens * 0.9);
    expect({
      room: expected.room, old: held(prompt, "old"), fresh: held(prompt, "new"), answer: held(prompt, "answer"), person: held(prompt, "person"),
    }).toEqual(expected);
  });

  it("states how much each cut left out", async () => {
    const source = withFacts("old", 30_000);
    const cut = await promptFor(mixed, { summaryInputTokens: 27_000 });
    const [begin, amount, end] = /\[tool_result read_file\] ([\s\S]*?)\n\[… (\d+) characters left out …\]\n([\s\S]*?)\n\[assistant/.exec(cut)?.slice(1) ?? [];
    expect(source.startsWith(begin ?? "missing")).toBe(true);
    expect(source.endsWith(end ?? "missing")).toBe(true);
    expect((begin ?? "").length + Number(amount) + (end ?? "").length).toBe(source.length);
    expect(await promptFor(mixed, { summaryInputTokens: 12_100 })).toContain(`[tool_result read_file] [… ${source.length} characters left out …]`);
  });

  it("keeps the person's text whole on a summary model with a 32,000 window", async () => {
    const prompt = await promptFor([...toolRound("result", 90_000), assistant("answer", 6_000), person("person", 60_000)], { summaryInputTokens: 25_600 });
    expect(estimateTokens(prompt)).toBeLessThanOrEqual(25_600 * 0.9);
    expect([held(prompt, "person"), held(prompt, "answer"), held(prompt, "result")]).toEqual([3, 3, 2]);
  });

  it("tears no surrogate pair where it cuts Korean text", async () => {
    const content = "가🚲".repeat(6_000);
    const prompt = await promptFor([{ role: "user", content }, { role: "assistant", content: "ok" }], { summaryInputTokens: 8_000 });
    expect(prompt).toContain("characters left out");
    expect(prompt).not.toMatch(/[\uD800-\uDFFF]/u);
  });

  describe("a price step at 100,000 tokens", () => {
    const priced = (person_: number, tool: number) => promptFor(
      [...toolRound("old", tool), ...toolRound("new", tool), assistant("answer", 4_000), person("person", person_)],
      { preflightTokens: 400_000, summaryPriceSteps: [100_000] },
    );
    it("cuts results to stay below it", async () => {
      const prompt = await priced(100_000, 160_000);
      expect(estimateTokens(prompt)).toBeLessThanOrEqual(80_000);
      expect([held(prompt, "person"), held(prompt, "answer"), held(prompt, "new")]).toEqual([3, 3, 3]);
    });
    it.each([["far above it", 100_000, 400_000], ["when only the person's text could get below it", 400_000, 8_000]] as const)(
      "cuts nothing %s", async (_case, person_, tool) => {
        const prompt = await priced(person_, tool);
        expect([held(prompt, "person"), held(prompt, "old"), held(prompt, "new")]).toEqual([3, 3, 3]);
      });
  });
});
