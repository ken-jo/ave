import { describe, expect, it, vi } from "vitest";
import { requiredFixture } from "../../../__tests__/support/required-fixture.js";
import type { ScheduleRunRecord } from "../../../shared/routines-types.js";
import { estimateTokens } from "../../auto-compact.js";
import { streamBackgroundCall } from "../../background-usage.js";
import type { ConversationLoop } from "../../conversation-loop.js";
import type { GenericMessage, LLMProvider, StreamTurnParams } from "../../llm/types.js";
import { FallbackProvider } from "../../llm/vercel/fallback-chain.js";
import { SUMMARY_TEMPLATE_HEADERS_V1, withSummaryBoundary, type CompactRecapReviewer } from "../../structured-compact.js";
import { compactLargeResume } from "../resume-compaction.js";
import { projectScheduleRunHistory } from "../schedule-run-context.js";

vi.mock("../compaction.js", () => ({
  contextBudgetForCurrentRuntime: () => ({ preflight: 12_000 }),
  wireEstimateRoute: () => undefined,
  compactionInputBudget: () => ({ summaryInputTokens: 5_000, summaryMaxTokens: 1_000 }),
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
  return { self, cached, review, recent, rows, source: () => stream(rows) };
}

async function* stream(rows: GenericMessage[]) {
  yield* rows;
}

describe("first send after opening a large session without a summary", () => {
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
    const { self, cached, review, rows, source, recent } = fixture();
    const original = structuredClone(rows);
    const history = await compactLargeResume(self, source);
    expect(review).toHaveBeenCalledTimes(4);
    const pieces = review.mock.calls.map(([task, prompt, options]) => {
      expect(task).toBe("recap");
      expect(options).toMatchObject({ rejectCutOff: true, maxTokens: 1_000, systemPrompt: expect.any(String) });
      expect(options?.cachedPrefix).toBeUndefined();
      expect(estimateTokens(prompt)).toBeLessThanOrEqual(4_500);
      const body = summaryBody(prompt);
      expect(body).not.toContain("recent-");
      expect(body).not.toContain("older-4");
      return body;
    });
    expect(pieces[0]).toContain("older-7");
    expect(pieces[0]).toContain(`before-tool\n[tool_result read] ${requiredFixture(rows[9]).content}`);
    expect(pieces[1]).toContain("older-6");
    expect(pieces[2]).toContain("older-5");
    expect(pieces.slice(0, 3).join("")).not.toContain("recap-");
    expect(pieces[3]).toContain([summary(3), summary(2), summary(1)].join("\n\n"));
    const stub = requiredFixture(history[0]);
    expect(stub.content).toContain("recap-4");
    expect(stub.meta).toMatchObject({
      compactBoundary: true, compactNum: 1, checkpointMeta: { summaryCounts: { summarized: 5, dropped: 5 } },
    });
    expect(stub.meta?.checkpointMeta?.summary).toContain("5");
    expect(stub.content).toContain(requiredFixture(stub.meta?.checkpointMeta?.summary));
    expect(history.slice(1)).toEqual(recent);
    expect(withSummaryBoundary(history, { compactNum: 1, summary: "stored" })).toBe(history);
    expect(self.lastCachedChatRequest).toBe(cached);
    expect(self.history).toEqual([]);
    expect(self.compactNum).toBe(0);
    expect(rows).toEqual(original);
    expect(Object.isFrozen(recent[0])).toBe(false);
  });

  it("can carry a complete long row across requests without tearing a surrogate pair", async () => {
    const { self, rows, recent, review } = fixture();
    const long = `first${"가".repeat(7_000)}${"🚲".repeat(5_000)}last`;
    const history = await compactLargeResume(self, () => stream([...rows.slice(0, 7), { role: "user", content: long }, ...recent]));
    const notice = requiredFixture(history[0]?.meta?.checkpointMeta?.summary);
    const parts = review.mock.calls.slice(0, -1).map(([, prompt]) => {
      const body = summaryBody(prompt);
      expect(body).not.toMatch(/[\uD800-\uDFFF]/u);
      return body.replace(`${notice}\n`, "");
    });
    expect(parts.reverse().join("")).toBe(`[user] ${long}\n`);
  });

  it("keeps schedule envelopes whole and marks only the archived runs", async () => {
    const records: ScheduleRunRecord[] = [2, 5].map((recordedAt) => ({
      kind: "schedule-run", id: String(recordedAt), title: "Digest", recordedAt,
      run: { routineId: "digest", firedAt: new Date(recordedAt).toISOString(), status: "done" },
    }));
    const { self, review, source } = fixture(records);
    const history = await compactLargeResume(self, source);
    expect(history[0]?.meta?.compactedScheduleRunIds).toEqual(["2"]);
    const prompts = review.mock.calls.map(([, prompt]) => prompt);
    expect(prompts.filter((p) => p.includes('<ave-schedule-result trust="untrusted-host-data">') && p.includes("</ave-schedule-result>"))).toHaveLength(1);
    expect(projectScheduleRunHistory(history, records).flatMap((r) => r.meta?.scheduleRunId ?? [])).toEqual(["5"]);
  });

  it("uses no reviewer for short history and never summarizes a persisted boundary again", async () => {
    const { self, recent, review } = fixture();
    expect(await compactLargeResume(self, () => stream(recent))).toEqual(recent);
    const stored = withSummaryBoundary(recent, { compactNum: 1, summary: "stored" });
    await expect(compactLargeResume(self, () => stream(stored))).rejects.toThrow(/stored compaction boundary/);
    expect(review).not.toHaveBeenCalled();
  });

  it("fails before any call if the protected tail cannot fit, or if auto-compaction is disabled", async () => {
    const { self, rows, source, review } = fixture();
    await expect(compactLargeResume(self, () => stream(rows.slice(0, 5)))).rejects.toThrow(/Recent turns/);
    self.isAutoCompactEnabled = () => false;
    await expect(compactLargeResume(self, source)).rejects.toThrow(/automatic compaction/);
    expect(review).not.toHaveBeenCalled();
  });

  it.each(["failure", "cutoff", "cancel", "switch"])("publishes no partial history on %s", async (reason) => {
    const { self, review, source, cached } = fixture();
    const controller = new AbortController();
    review.mockResolvedValueOnce(summary(1)).mockImplementationOnce(async () => {
      if (reason === "failure") throw new Error("failed");
      if (reason === "cutoff") return "incomplete";
      if (reason === "cancel") controller.abort();
      if (reason === "switch") Object.assign(self, { sessionId: "other" });
      return summary(2);
    });
    await expect(compactLargeResume(self, source, controller.signal)).rejects.toThrow();
    expect(review).toHaveBeenCalledTimes(2);
    expect(review.mock.calls[1]?.[2]?.signal).toBe(controller.signal);
    expect(self.isCompacting).toBe(false);
    expect(self.history).toEqual([]);
    expect(self.lastCachedChatRequest).toBe(cached);
    expect(self.compactNum).toBe(0);
  });
});
