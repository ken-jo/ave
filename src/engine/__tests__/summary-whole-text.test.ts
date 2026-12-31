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
    { room: "no result", tokens: 12_400, old: 0, fresh: 0, answer: 3, person: 3 },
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

  it.each([{ kept: [] }, { kept: [{ text: "An older question." }] }])("keeps the earlier summary while it cuts the messages after it ($kept.length kept)", async ({ kept }) => {
    const boundary: GenericMessage = {
      role: "user", content: `<prior-context-summary>${withFacts("summary", 6_000)}</prior-context-summary>`,
      meta: { compactBoundary: true, keptMessages: kept },
    };
    const prompt = await promptFor([boundary, person("person", 40_000)], { summaryInputTokens: 6_000 });
    expect({ summary: held(prompt, "summary"), person: held(prompt, "person") }).toEqual({ summary: 3, person: 2 });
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

  describe("what a request may cost", () => {
    const priced = (person_: number, tool: number, summaryPriceSteps?: number[]) => promptFor(
      [...toolRound("old", tool), ...toolRound("new", tool), assistant("answer", 4_000), person("person", person_)],
      { preflightTokens: 400_000, ...(summaryPriceSteps ? { summaryPriceSteps } : {}) },
    );
    it.each([["a price step at 100,000", [100_000], 75_000], ["no price step", undefined, 100_000], ["steps on both sides", [32_000, 128_000, 256_000], 96_000]] as const)(
      "is held down by shortening the oldest results: %s", async (_case, steps, target) => {
        const prompt = await priced(target * 2, target * 1.2, steps && [...steps]);
        expect(estimateTokens(prompt)).toBeLessThanOrEqual(target);
        expect([held(prompt, "person"), held(prompt, "answer"), held(prompt, "old"), held(prompt, "new")]).toEqual([3, 3, 2, 3]);
      });

    it("leaves about 2,000 characters of each result before it removes one", async () => {
      const rows = Array.from({ length: 20 }, (_, i) => toolRound(`r${i}-`, 30_000)).flat();
      const prompt = await promptFor([...rows, person("person", 245_000)], { preflightTokens: 400_000, summaryPriceSteps: [100_000] });
      expect(estimateTokens(prompt)).toBeLessThanOrEqual(75_000);
      const kept = [...prompt.matchAll(/\[tool_result read_file\] ([\s\S]*?)\n\[… \d+ characters left out …\]\n([\s\S]*?)\n\[/g)].map(([, begin = "", end = ""]) => begin.length + end.length);
      expect(kept).toHaveLength(20);
      expect(Math.min(...kept)).toBeGreaterThan(1_900);
    });

    it("never cuts what the person or the assistant wrote", async () => {
      const prompt = await promptFor([...toolRound("old", 40_000), assistant("answer", 300_000), person("person", 400_000)], { preflightTokens: 400_000, summaryPriceSteps: [100_000] });
      expect([held(prompt, "person"), held(prompt, "answer"), held(prompt, "old")]).toEqual([3, 3, 0]);
      expect(prompt.match(/characters left out/g)).toHaveLength(1);
    });
  });

  it("is small after a rate limit, with the person's text whole", async () => {
    const prompt = await promptFor([...toolRound("old", 30_000), assistant("answer", 30_000), person("person", 30_000)], { smallSummary: true });
    expect([held(prompt, "person"), held(prompt, "answer"), held(prompt, "old")]).toEqual([3, 2, 0]);
    expect(estimateTokens(prompt)).toBeLessThan(10_000);
  });

  it("stays within a prompt limit in bytes that the token estimate does not see", async () => {
    const russian = (name: string) => `${name}-begin=4711 ${"слово ".repeat(25_000)} ${name}-end=4713`;
    const prompt = await promptFor([
      { role: "assistant", content: "", toolCalls: [{ id: "x", name: "read_file", input: {} }] },
      { role: "tool_result", toolUseId: "x", toolName: "read_file", content: russian("old") },
      { role: "assistant", content: russian("answer") }, { role: "user", content: russian("person") },
    ], { preflightTokens: 130_000, summaryMaxPromptBytes: 512 * 1024 });
    expect(Buffer.byteLength(JSON.stringify(prompt))).toBeLessThan(512 * 1024 - 8 * 1024);
    expect(prompt).toContain(russian("person"));
    expect(prompt).toContain("answer-begin=4711");
  });

  it("keeps a typed message that only the forced drop removes, and adds up what repeated cuts leave out", async () => {
    const typed = (content: string): GenericMessage => ({ role: "user", content, meta: { typedByUser: true } });
    const run = (messages: GenericMessage[], options: Partial<CompactWithBoundaryArgs>) => compactWithBoundary({
      prefixCheckedThinking: true, wireRoute: { imageRoute: { kind: "openai" } }, buildProviderMessages: (rows) => rows, messages,
      memoryReviewer: { review: async () => SUMMARY }, preserveRecentTokens: 10_000, preserveRecentTurns: 1, sessionId: "whole-text",
      preflightTokens: 5_000, compactNum: 1, ...options,
    });
    const turns = Array.from({ length: 16 }, (_, i) => [typed(`rule ${i}.`), assistant(`answer${i}`, 3_000)]).flat();
    const dropped = await run(turns, { preserveRecentTokens: 5_000 });
    expect(dropped.status).toBe("reduced_insufficient_forced");
    const text = JSON.stringify(dropped.newHistory.map(({ content }) => content));
    for (let i = 0; i < 16; i++) expect(text.split(`rule ${i}.`)).toHaveLength(2);

    // Recent turns that fill the threshold leave no room, and the words must not cause the next shortening.
    const near = await run([typed("rule 1. ".repeat(400)), assistant("answer", 400), typed("go on"), assistant("big", 3_000), typed("and on"),
      assistant("last", 10_000)], { preserveRecentTokens: 3_500 });
    expect(near.status).toBe("summarized");
    expect(near.newHistory).toHaveLength(5);
    expect(near.newHistory[0]?.meta?.keptMessages).toHaveLength(1);
    const full = await run([typed("rule 1. ".repeat(400)), assistant("answer", 400), typed("go on"), assistant("big", 17_000)], { preserveRecentTokens: 50 });
    expect(full.estimatedAfter).toBeGreaterThan(4_000);
    expect(full.estimatedAfter).toBeLessThanOrEqual(5_000);

    const long = withFacts("long", 40_000);
    const first = await run([typed(long), ...TAIL], { preflightTokens: 20_000, preserveRecentTokens: 50 });
    const second = await run([...first.newHistory, typed("one more"), assistant("later", 200), ...TAIL], { preflightTokens: 20_000, preserveRecentTokens: 50 });
    const [cut, more] = second.newHistory[0]?.meta?.keptMessages ?? [];
    expect(more?.text).toBe("one more");
    expect((cut?.text.length ?? 0) + (cut?.left?.characters ?? 0)).toBe(long.length);
    expect(second.newHistory[0]?.content).toContain(`[… ${cut?.left?.characters} characters left out …]`);
  });
});
