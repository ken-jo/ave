import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { requiredFixture } from "../../../__tests__/support/required-fixture.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { inspectLargeTranscript, regularTranscript } from "../../../memory/large-session-resume.js";
import { scheduleRunKey, type ScheduleRunRecord } from "../../../shared/routines-types.js";
import { aveHome } from "../../../shared/ave-home.js";
import { minimumTokens } from "../../../shared/token-estimate.js";
import { estimateMessageTokensForWire, estimateTokens } from "../../auto-compact.js";
import { streamBackgroundCall } from "../../background-usage.js";
import type { ConversationLoop } from "../../conversation-loop.js";
import { isUserTurnMessage, type GenericMessage, type LLMProvider, type StreamTurnParams } from "../../llm/types.js";
import { FallbackProvider } from "../../llm/vercel/fallback-chain.js";
import { SUMMARY_TEMPLATE_HEADERS_V1, withSummaryBoundary, type CompactRecapReviewer } from "../../structured-compact.js";
import { t } from "../../../i18n/index.js";
import { CutOffAnswerError } from "../../../shared/cut-off-answer.js";
import { compactLargeResume, draftLargeResume, resumeTokenCounter } from "../resume-compaction.js";
import { projectScheduleRunHistory } from "../schedule-run-context.js";

const route = vi.hoisted((): { limits: object } => ({ limits: {} }));
vi.mock("../compaction.js", () => ({
  contextBudgetForCurrentRuntime: () => ({ preflight: 12_000, usableContext: 15_000, contextWindow: 100_000 }),
  wireEstimateRoute: () => undefined,
  compactionInputBudget: () => ({ summaryInputTokens: 5_000, summaryMaxTokens: 1_000, ...route.limits }),
  compactionReviewer: (self: ConversationLoop) => self.deps.memoryReviewer,
}));

const summary = (id: number) => SUMMARY_TEMPLATE_HEADERS_V1.map((heading) => `## ${heading}\nrecap-${id}`).join("\n");

function summaryBody(prompt: string) {
  return requiredFixture(prompt.match(/<prior-context-summary>\n([\s\S]*?)\n<\/prior-context-summary>/)?.[1]);
}

function fixture(records: ScheduleRunRecord[] = []) {
  let next = 0;
  const review = vi.fn<CompactRecapReviewer["review"]>(async () => summary(++next));
  const cached = { systemPrompt: "fixed", messages: ["cached"] };
  const self = {
    sessionId: "legacy", sessionEpoch: 3, compactNum: 0,
    lastCachedChatRequest: cached, history: [], isCompacting: false, isAutoCompactEnabled: () => true,
    deps: { memoryReviewer: { review }, memoryManager: { sessions: { listScheduleRunRecords: () => records } } },
  } as unknown as ConversationLoop;
  const recent: GenericMessage[] = Array.from({ length: 5 }, (_, i): GenericMessage[] => [
    { role: "user", content: `recent-${i}` },
    { role: "user", content: "guidance", meta: { withinTurn: true } },
    { role: "assistant", content: `answer-${i}` },
  ]).flat();
  const rows: GenericMessage[] = [
    ...Array.from({ length: 8 }, (_, i): GenericMessage => ({ role: "user", content: `older-${i}${"가".repeat(2_500)}` })),
    { role: "assistant", content: "before-tool", meta: { createdAt: 4 } },
    { role: "tool_result", toolName: "read", toolUseId: "x", content: `${"a".repeat(800)}tool-end` },
    ...recent,
  ];
  return { self, cached, review, recent, rows };
}

function replayRows(rows: GenericMessage[]) {
  return async (visit: (row: GenericMessage) => void) => { for (const row of rows) visit(row); };
}

function scan(rows: GenericMessage[]) {
  return { count: rows.length, recentTurnStarts: rows.flatMap((row, i) => isUserTurnMessage(row) ? [i] : []) };
}

function resume(self: ConversationLoop, rows: GenericMessage[], signal?: AbortSignal) {
  return compactLargeResume(self, replayRows(rows), signal, undefined, scan(rows));
}

describe("first send after opening a large session without a summary", () => {
  function assertSameEstimate(measure: ReturnType<typeof resumeTokenCounter>, content: string) {
    const rows: GenericMessage[] = [
      { role: "tool_result", toolUseId: "tool", toolName: "read", content, isError: true },
      { role: "assistant", content, toolCalls: [{ id: "a", name: "도구", input: { path: "🌆" } }] },
    ];
    for (const row of rows) {
      expect(estimateMessageTokensForWire(row, undefined, measure)).toBe(estimateMessageTokensForWire(row));
    }
  }

  it("measures serialized windows exactly at every UTF-16 boundary and rounds once per row", () => {
    const measure = resumeTokenCounter();
    const allUnits = Array.from({ length: 65536 }, (_, code) => String.fromCharCode(code)).join("");
    for (const text of [
      allUnits, `${"한".repeat(32767)}🌆${"あ!9".repeat(11000)}`,
      "a".repeat(32769), "남".repeat(2047), "?!".repeat(1024), "a".repeat(2049), "",
    ]) assertSameEstimate(measure, text);
    for (let extra = 0; extra < 4; extra++) {
      const input = JSON.stringify({ content: `${allUnits}${"안녕하세요\n🌆".repeat(20000)}${"!".repeat(extra)}` });
      assertSameEstimate(measure, input);
    }
  });

  it("keeps every Latin-1 pair exact across scratch tails and switches back to wide rows", () => {
    const measure = resumeTokenCounter();
    const pairs = Array.from({ length: 65536 }, (_, i) => String.fromCharCode(i & 255, i >>> 8)).join("");
    for (const extra of ["", "A", "1!", "é7!", "aĀ", "한", "🌆", "\ud800"]) {
      const text = pairs + extra;
      assertSameEstimate(measure, text);
      for (let n = 65528; n <= 65543; n++) {
        const slice = pairs.slice(0, n) + extra;
        assertSameEstimate(measure, slice);
      }
    }
  });

  it("counts the projected tool stub even when the stored output spans several windows", () => {
    const measure = resumeTokenCounter();
    const row: GenericMessage = {
      role: "tool_result", toolUseId: "read-1", toolName: "read", content: "large".repeat(32000),
      meta: { compactedAt: new Date().toISOString() },
    };
    expect(estimateMessageTokensForWire(row, undefined, measure)).toBe(estimateMessageTokensForWire(row));
    expect(estimateMessageTokensForWire(row, undefined, measure)).toBeLessThan(1000);
  });

  it("only prunes by a lower bound across all UTF-16 units", () => {
    let smallest = Infinity;
    for (let code = 0; code <= 0xffff; code++) {
      smallest = Math.min(smallest, estimateTokens(String.fromCharCode(code).repeat(100)));
    }
    expect(minimumTokens(100)).toBe(smallest);
  });

  it("passes the single-try flag to the SDK route and never retries or falls back on overload", async () => {
    const attempt = vi.fn((_params: StreamTurnParams) => { throw new Error("overloaded"); });
    const primary = { vendor: "openai", streamTurn: attempt } as unknown as LLMProvider;
    const fallback = vi.fn(() => primary);
    const chain = new FallbackProvider(primary, [{ provider: "gemini", model: "other" }], () => "", fallback);
    const call = streamBackgroundCall(chain, {
      model: "primary", systemPrompt: "recap", messages: [{ role: "user", content: "block" }], singleTry: true,
    });
    await expect(call[Symbol.asyncIterator]().next()).rejects.toThrow("overloaded");
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(attempt.mock.calls[0]?.[0].singleTry).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("takes three independent recent blocks, merges oldest first and keeps five turns verbatim", async () => {
    const { self, cached, review, rows, recent } = fixture();
    const original = structuredClone(rows);
    const progress = vi.fn();
    const history = await compactLargeResume(self, replayRows(rows), undefined, [], scan(rows), progress);
    expect(progress.mock.calls).toEqual([
      ["planning"], ["summarizing", 1, 3], ["summarizing", 2, 3], ["summarizing", 3, 3], ["merging"],
    ]);
    expect(review).toHaveBeenCalledTimes(4);
    const pieces = review.mock.calls.map(([task, prompt, options]) => {
      expect(task).toBe("recap");
      expect(options).toMatchObject({ rejectCutOff: true, maxTokens: 1_000, systemPrompt: expect.any(String) });
      expect(options?.cachedPrefix).toBeUndefined();
      expect(estimateTokens(prompt)).toBeLessThanOrEqual(4_500);
      const body = summaryBody(prompt);
      expect(body).not.toContain("recent-");
      expect(body).not.toContain("older-3");
      return body;
    });
    expect(pieces[0]).toContain("older-7");
    expect(pieces[0]).toContain(`before-tool\n[tool_result read] ${requiredFixture(rows[9]).content}`);
    expect(pieces[1]).toContain("older-6");
    expect(pieces[2]).toContain("older-5");
    // The room left after three whole blocks takes the beginning and the end of the next older message.
    expect(pieces[2]).toMatch(/older-4가+\n\[… \d+ characters left out …\]\n가+\n\[user\] older-5/);
    expect(pieces.slice(0, 3).join("")).not.toContain("recap-");
    expect(pieces[3]).toContain([summary(3), summary(2), summary(1)].join("\n\n"));
    const stub = requiredFixture(history[0]);
    expect(stub.content).toContain("recap-4");
    expect(stub.meta).toMatchObject({
      compactBoundary: true, compactNum: 1, checkpointMeta: { summaryCounts: { summarized: 6, dropped: 4 } },
    });
    expect(stub.meta?.checkpointMeta?.summary).toContain("4");
    expect(stub.content).toContain(requiredFixture(stub.meta?.checkpointMeta?.summary));
    expect(history.slice(1)).toEqual(recent);
    expect(withSummaryBoundary(history, { compactNum: 1, summary: "stored" })).toBe(history);
    expect(self.lastCachedChatRequest).toBe(cached);
    expect(self.history).toEqual([]);
    expect(self.compactNum).toBe(0);
    expect(rows).toEqual(original);
    expect(Object.isFrozen(recent[0])).toBe(false);
  });

  describe("with sections missing", () => {
    const NOT_STATED = t("be_structuredCompact.sectionNotStated");
    const answer = (stated: Partial<Record<string, string>>, missing: string[] = []) => SUMMARY_TEMPLATE_HEADERS_V1
      .filter((heading) => !missing.includes(heading)).map((heading) => `## ${heading}\n${stated[heading] ?? "recorded"}`).join("\n");
    // The parts are asked for newest first, the last answer merges them.
    const openWith = async (answers: string[]) => {
      const { self, rows, review } = fixture();
      for (const text of answers) review.mockResolvedValueOnce(text);
      const history = await compactLargeResume(self, replayRows(rows), undefined, [], scan(rows));
      expect(review).toHaveBeenCalledTimes(4);
      const content = String(history[0]?.content);
      return (heading: string) => content.split(`## ${heading}\n`)[1]?.split("\n\n")[0];
    };
    const gap = answer({}, ["Open Blockers"]);

    it("opens, and marks a section that no part and no merge states", async () => {
      expect((await openWith([gap, gap, gap, gap]))("Open Blockers")).toBe(NOT_STATED);
    });

    it("takes what the parts state, oldest first, when the merge leaves the section out", async () => {
      const section = await openWith([answer({ "Open Blockers": "newer blocker" }), gap, answer({ "Open Blockers": "older blocker" }), gap]);
      expect(section("Open Blockers")).toBe("older blocker\nnewer blocker");
    });

    it("does not let the merge call a gap in a part empty, and leaves what it states", async () => {
      const none = answer({ "Open Blockers": "(TBD)" });
      expect((await openWith([gap, none, none, none]))("Open Blockers")).toBe(NOT_STATED);
      expect((await openWith([none, none, none, none]))("Open Blockers")).toBe("(TBD)");
      expect((await openWith([gap, none, none, answer({ "Open Blockers": "the key" })]))("Open Blockers")).toBe("the key");
    });

    it.each([
      ["without the goal", answer({}, ["Goal"])],
      ["with fewer than half", answer({}, [...SUMMARY_TEMPLATE_HEADERS_V1.slice(5)])],
      ["cut off at the output limit", new CutOffAnswerError("## Goal\nrec")],
    ])("fails with a reason for the person on an answer %s", async (_case, bad) => {
      const { self, rows, review } = fixture();
      review.mockImplementationOnce(async () => {
        if (typeof bad !== "string") throw bad;
        return bad;
      });
      await expect(compactLargeResume(self, replayRows(rows), undefined, [], scan(rows)))
        .rejects.toThrow(t("be_conversationLoop.largeResumeSummaryIncomplete"));
      expect(review).toHaveBeenCalledTimes(1);
      expect(self.history).toEqual([]);
    });
  });

  it.each([false, true])("matches verified replay without a second scan (pending prompt: %s)", async pending => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const { self, rows, review, cached } = fixture();
    if (pending) rows.push({ role: "user", content: "one more" });
    rows[1] = { ...requiredFixture(rows[1]), meta: { typedOwnAddresses: { sessionId: "legacy", addresses: ["127.0.0.1 3000"] } } };
    rows[2] = { ...requiredFixture(rows[2]), meta: { typedOwnAddresses: { sessionId: "another", addresses: ["127.0.0.1 4000"] } } };
    const reference = fixture();
    const expected = await resume(reference.self, structuredClone(rows));
    const draft = draftLargeResume(self);
    for (const row of rows) expect(draft.preview(row, Buffer.byteLength(JSON.stringify(row)))).toBe(true);
    expect(review).not.toHaveBeenCalled();
    const replay = vi.fn(replayRows(rows));
    const actual = await compactLargeResume(self, replay, undefined, [], scan(rows), undefined, draft);
    expect(replay).not.toHaveBeenCalled();
    expect(review.mock.calls).toEqual(reference.review.mock.calls);
    expect(actual).toEqual(expected);
    expect(actual[0]?.meta?.typedOwnAddresses).toEqual({ sessionId: "legacy", addresses: ["127.0.0.1 3000"] });
    expect(self.lastCachedChatRequest).toBe(cached);
  });

  it("discards an incomplete draft and replays the entire source after hitting the memory bound", async () => {
    const { self, rows } = fixture();
    const draft = draftLargeResume(self);
    expect(draft.preview(rows[0], 9 * 1024 * 1024)).toBe(false);
    const replay = vi.fn(replayRows(rows));
    await compactLargeResume(self, replay, undefined, [], scan(rows), undefined, draft);
    expect(replay).toHaveBeenCalledTimes(1);
  });

  it("replays a validated file once, measuring only the protected turns and pending input", async () => {
    const { self, rows, recent } = fixture();
    const dir = mkdtempSync(join(tmpdir(), "resume-scan-"));
    onTestFinished(() => cleanupTmpDir(dir));
    const file = join(dir, "history.jsonl");
    const pending: GenericMessage = { role: "user", content: "pending" };
    const injected: GenericMessage = { role: "user", content: "host", meta: { hostInjectionId: "host" } };
    const prefix = Array.from({ length: 128 }, () => ({ role: "user", content: "a".repeat(8192) }));
    const firedAt = new Date(2).toISOString();
    const record: ScheduleRunRecord = {
      kind: "schedule-run", id: scheduleRunKey("digest", firedAt), title: "Digest", recordedAt: 2,
      run: { routineId: "digest", firedAt, status: "done" },
    };
    const all = [...prefix, record, ...rows, injected, pending];
    writeFileSync(file, all.map(row => JSON.stringify(row)).join("\r\n"));
    const signal = new AbortController().signal;
    const draft = draftLargeResume(self);
    const input = await inspectLargeTranscript(file, regularTranscript(file), signal,
      (row, _offset, length) => draft.preview(row, length));
    expect(input.count).toBe(all.length - 1);
    expect(input.schedules).toEqual([record]);
    const measured: unknown[] = [];
    const replay = vi.fn((visit: (row: GenericMessage) => void) =>
      input.source(({ row }) => {
        Object.defineProperty(row, "toJSON", { value() { measured.push(row); return row; } });
        visit(row as GenericMessage);
      }));
    const history = await compactLargeResume(self, replay, signal, input.schedules, input, undefined, draft);
    expect(replay).toHaveBeenCalledTimes(1);
    expect(history[0]?.meta?.compactedScheduleRunIds).toEqual([record.id]);
    expect(measured).toEqual([...recent, injected, pending]);
    expect(history.slice(1)).toEqual([...recent, injected, pending]);
  });

  it("rejects changed turn boundaries and cancellation during progress without starting a review", async () => {
    const { self, rows, review } = fixture();
    const stale = { count: rows.length, recentTurnStarts: [11, 13, 16, 19, 22] };
    await expect(compactLargeResume(self, replayRows(rows), undefined, [], stale)).rejects.toThrow("changed");
    const controller = new AbortController();
    await expect(compactLargeResume(self, replayRows(rows), controller.signal, [], scan(rows), stage => {
      if (stage === "summarizing") controller.abort();
    })).rejects.toThrow();
    expect(self.isCompacting).toBe(false);
    expect(review).not.toHaveBeenCalled();
  });

  it("can carry a complete long row across requests without tearing a surrogate pair", async () => {
    const { self, rows, recent, review } = fixture();
    const long = `first${"가".repeat(7_000)}${"🚲".repeat(5_000)}last`;
    const history = await resume(self, [...rows.slice(0, 7), { role: "user", content: long }, ...recent]);
    const notice = requiredFixture(history[0]?.meta?.checkpointMeta?.summary);
    const parts = review.mock.calls.slice(0, -1).map(([, prompt]) => {
      const body = summaryBody(prompt);
      expect(body).not.toMatch(/[\uD800-\uDFFF]/u);
      return body.replace(`${notice}\n`, "");
    });
    expect(parts.reverse().join("")).toBe(`[user] ${long}`);
  });

  it("shortens a tool round too large for a block, with its amount, instead of leaving out it and all before it", async () => {
    const { self, rows, recent, review } = fixture();
    const result = `result-begin ${"a".repeat(80_000)} result-end`;
    const round: GenericMessage[] = [
      { role: "assistant", content: "reading", toolCalls: [{ id: "x", name: "read", input: {} }] },
      { role: "tool_result", toolName: "read", toolUseId: "x", content: result },
    ];
    await resume(self, [...rows.slice(0, 2), ...round, ...recent]);
    const bodies = review.mock.calls.slice(0, -1).map(([, prompt]) => summaryBody(prompt)).join("\n");
    expect(bodies).toContain("older-1");
    expect(bodies).toContain("result-begin");
    expect(bodies).toContain("result-end");
    expect(bodies).toMatch(/\[… \d+ characters left out …\]/);
  });

  it.each([
    ["a price step", { summaryPriceSteps: [4_000] }, "a", (prompt: string) => estimateTokens(prompt), 3_000],
    ["a prompt limit in bytes", { summaryMaxPromptBytes: 24 * 1024 }, "я", (prompt: string) => Buffer.byteLength(JSON.stringify(prompt)), 16 * 1024],
  ] as const)("holds each block to %s", async (_case, limits, letter, size, most) => {
    route.limits = limits;
    onTestFinished(() => { route.limits = {}; });
    const { self, recent, review } = fixture();
    await resume(self, [
      { role: "user", content: "older-1" },
      { role: "assistant", content: "reading", toolCalls: [{ id: "x", name: "read", input: {} }] },
      { role: "tool_result", toolName: "read", toolUseId: "x", content: `result-begin ${letter.repeat(80_000)} result-end` },
      ...recent,
    ]);
    const blocks = review.mock.calls.slice(0, -1).map(([, prompt]) => prompt);
    expect(Math.max(...blocks.map(size))).toBeLessThanOrEqual(most);
    expect(blocks.join("\n")).toContain("older-1");
  });

  it("keeps the older messages the person typed, newest first, and gives way to large recent turns", async () => {
    const typed = (text: string): GenericMessage => ({ role: "user", content: text, meta: { typedByUser: true } });
    const older = [
      typed("the oldest rule"), ...Array.from({ length: 40 }, () => typed("filler ".repeat(200))), { role: "user", content: "not typed" } as const,
      typed("rule 7731"), { role: "assistant", content: "noted" } as const,
    ];
    const open = async (tail: string) => {
      const { self, recent } = fixture();
      const [boundary] = await resume(self, [...older, ...recent.slice(0, -1), { role: "assistant", content: tail }]);
      return { content: boundary?.content as string, kept: boundary?.meta?.keptMessages?.map(({ text }) => text) ?? [] };
    };
    const small = await open("short");
    expect(small.kept.at(-1)).toBe("rule 7731");
    expect(small.content.split("rule 7731")).toHaveLength(2);
    expect(small.content).not.toMatch(/the oldest rule|not typed/);
    const kept = small.kept.reduce((sum, text) => sum + estimateTokens(text), 0);
    expect(kept).toBeGreaterThan(2_000);
    expect(kept).toBeLessThanOrEqual(2_400);
    // About 1,000 tokens are left under the threshold.
    const large = await open("가".repeat(10_400));
    expect(large.kept.at(-1)).toBe("rule 7731");
    expect(large.kept.length).toBeLessThan(small.kept.length);
  });

  it("reads the whole text of a message that stands in the file as its preview", async () => {
    const { self, recent } = fixture();
    const file = "compact-1-msg-0-1798700000000-0b9d1c3e-5f7a-4c2d-8e6f-1a3b5c7d9e0f.txt";
    const whole = ["begin QX-7731", ...Array.from({ length: 60 }, (_, i) => `rule ${i}`), "end 137"].join("\n");
    const folder = join(aveHome(), "sessions", self.sessionId, "truncated");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, file), whole);
    const content = `[…earlier 32 lines truncated, full content saved to ${join(folder, file)}]\n${whole.split("\n").slice(-30).join("\n")}`;
    const preview: GenericMessage = {
      role: "user", content,
      meta: { archivedText: { file, sha256: createHash("sha256").update(whole).digest("hex"), shown: content.length, typed: true } },
    };
    const filler = Array.from({ length: 60 }, (): GenericMessage => ({ role: "assistant", content: "filler ".repeat(200) }));
    const [boundary] = await resume(self, [...filler, preview, { role: "assistant", content: "noted" }, ...recent]);
    expect(boundary?.meta?.keptMessages).toEqual([{ text: whole }]);
  });

  it("does not hold the text of a very large tool round while it reads the file", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const { self, recent, review } = fixture();
    const results = 60;
    let peak = 0;
    // A string made from a large buffer lies outside the heap.
    const used = () => { collect(); const { heapUsed, external } = process.memoryUsage(); return heapUsed + external; };
    const replay = async (visit: (row: GenericMessage) => void) => {
      const before = used();
      visit({ role: "user", content: "older-1" });
      visit({ role: "assistant", content: "reading", toolCalls: Array.from({ length: results }, (_, i) => ({ id: `x${i}`, name: "read", input: {} })) });
      for (let i = 0; i < results; i++) {
        visit({ role: "tool_result", toolName: "read", toolUseId: `x${i}`, content: Buffer.alloc(1024 * 1024, 97 + i % 26).toString("latin1") });
        if (i % 10 === 9) peak = Math.max(peak, used() - before);
      }
      for (const row of recent) visit(row);
    };
    const turnStarts = [0, ...scan(recent).recentTurnStarts.map((start) => results + 2 + start)];
    await compactLargeResume(self, replay, undefined, [], { count: results + 2 + recent.length, recentTurnStarts: turnStarts });
    expect(peak).toBeLessThan(15 * 1024 * 1024);
    const bodies = review.mock.calls.slice(0, -1).map(([, prompt]) => summaryBody(prompt)).join("\n");
    // Each amount counts from the whole result, however often it was cut on the way.
    expect(bodies).toContain(`[tool_result read] [… ${1024 * 1024} characters left out …]`);
  });

  it("keeps schedule envelopes whole and marks only the archived runs", async () => {
    const records: ScheduleRunRecord[] = [2, 5].map((recordedAt) => ({
      kind: "schedule-run", id: String(recordedAt), title: "Digest", recordedAt,
      run: { routineId: "digest", firedAt: new Date(recordedAt).toISOString(), status: "done" },
    }));
    const { self, review, rows } = fixture(records);
    const history = await resume(self, rows);
    expect(history[0]?.meta?.compactedScheduleRunIds).toEqual(["2"]);
    const prompts = review.mock.calls.map(([, prompt]) => prompt);
    expect(prompts.filter((p) => p.includes('<ave-schedule-result trust="untrusted-host-data">') && p.includes("</ave-schedule-result>"))).toHaveLength(1);
    expect(projectScheduleRunHistory(history, records).flatMap((r) => r.meta?.scheduleRunId ?? [])).toEqual(["5"]);
  });

  it("uses no reviewer for short history and never summarizes a persisted boundary again", async () => {
    const { self, recent, review } = fixture();
    expect(await resume(self, recent)).toEqual(recent);
    const short = [{ role: "user", content: "prefix" } as const, ...recent];
    expect(await resume(self, short)).toEqual(short);
    const stored = withSummaryBoundary(recent, { compactNum: 1, summary: "stored" });
    await expect(resume(self, stored)).rejects.toThrow(/stored compaction boundary/);
    expect(review).not.toHaveBeenCalled();
  });

  it("fails before any call if the protected tail cannot fit, or if auto-compaction is disabled", async () => {
    const { self, rows, review } = fixture();
    await expect(resume(self, rows.slice(0, 5))).rejects.toThrow(/Recent turns/);
    self.isAutoCompactEnabled = () => false;
    await expect(resume(self, rows)).rejects.toThrow(/automatic compaction/);
    expect(review).not.toHaveBeenCalled();
  });

  it.each(["failure", "cutoff", "cancel", "switch"])("publishes no partial history on %s", async (reason) => {
    const { self, review, rows, cached } = fixture();
    const controller = new AbortController();
    review.mockResolvedValueOnce(summary(1)).mockImplementationOnce(async () => {
      if (reason === "failure") throw new Error("failed");
      if (reason === "cutoff") return "incomplete";
      if (reason === "cancel") controller.abort();
      if (reason === "switch") Object.assign(self, { sessionId: "other" });
      return summary(2);
    });
    await expect(resume(self, rows, controller.signal)).rejects.toThrow();
    expect(review).toHaveBeenCalledTimes(2);
    expect(review.mock.calls[1]?.[2]?.signal).toBe(controller.signal);
    expect(self.isCompacting).toBe(false);
    expect(self.history).toEqual([]);
    expect(self.lastCachedChatRequest).toBe(cached);
    expect(self.compactNum).toBe(0);
  });
});
