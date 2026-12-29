import tokenCounts from "./fixtures/token-counts.json" with { type: "json" };
import { COUNT_PER_ESTIMATE } from "../request-input-projection.js";
import { budgetTokens } from "../../shared/token-estimate.js";
import { describe, it, expect, vi } from "vitest";
import { ConversationHistory } from "../conversation-history.js";
import * as tokenEstimate from "../../shared/token-estimate.js";

import {
  dropToolResultImages,
  countRequestImages,
  projectWithheldImages,
  withholdOldestImages,
  estimateTokens,
  estimateMessageTokensForWire,
  estimateMessagesTokens,
  countHangul,
  getModelPreflightThreshold,
  setRuntimePreflightOverride,
  getRuntimePreflightOverride,
} from "../auto-compact.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { estimateUserMessageTokens } from "../../shared/multimodal-token-estimate.js";
import { MIN_TOOL_RESULT_TOKENS } from "../../shared/tool-result-trim.js";
import { serializeMessageForEstimation, type GenericMessage } from "../llm/types.js";

function makeToolUseId(i: number): string {
  return `toolu_${String(i).padStart(3, "0")}`;
}

function synth(withLargeResults = true): GenericMessage[] {
  const msgs: GenericMessage[] = [{ role: "user", content: "시작하자" }];
  for (let i = 0; i < 10; i++) {
    const id = makeToolUseId(i);
    msgs.push({
      role: "assistant",
      content: `step ${i}`,
      toolCalls: [{ id, name: "search", input: { q: `query-${i}` } }],
    });
    msgs.push({
      role: "tool_result",
      toolUseId: id,
      toolName: "search",
      content: withLargeResults ? "x".repeat(5000) + `#${i}` : `small-${i}`,
    });
  }
  msgs.push({ role: "assistant", content: "끝" });
  return msgs;
}

function imageRow(id: string, data = "QUJD"): GenericMessage {
  return {
    role: "tool_result",
    toolUseId: id,
    toolName: "view_image",
    content: "[image loaded]",
    image: { data, mimeType: "image/png" },
  };
}

describe("dropToolResultImages (turn boundary)", () => {
  it("drops every tool-result image and keeps the text", () => {
    const msgs: GenericMessage[] = [
      { role: "user", content: "hi" },
      imageRow("old", "A".repeat(100)),
      { role: "tool_result", toolUseId: "t1", toolName: "search", content: "x" },
      imageRow("recent"),
    ];
    const { messages: out, dropped } = dropToolResultImages(msgs);
    expect(dropped).toBe(2);
    for (const row of out) expect(row.role === "tool_result" && row.image).toBeFalsy();
    expect(out.find((m) => m.role === "tool_result" && m.toolUseId === "old")?.content).toBe("[image loaded]");
    expect(out[2]).toBe(msgs[2]);
  });

  it("is a no-op (same array) when no row has an image", () => {
    const msgs: GenericMessage[] = [{ role: "tool_result", toolUseId: "t1", toolName: "search", content: "x" }];
    const { messages: out, dropped } = dropToolResultImages(msgs);
    expect(dropped).toBe(0);
    expect(out).toBe(msgs);
  });
});

describe("withholdOldestImages (request image bound)", () => {
  const image = { type: "image" as const, image: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" };
  it("replaces the oldest images first, user parts by count and tool results by dropping the image", () => {
    const msgs: GenericMessage[] = [
      { role: "user", content: [{ type: "text", text: "compare" }, image, image, image] },
      imageRow("old"),
      imageRow("recent"),
    ];
    const { messages: out, withheld } = withholdOldestImages(msgs, 4);
    expect(withheld).toBe(4);
    // The user row keeps its parts; only the count is recorded.
    expect(out[0]?.content).toEqual(msgs[0]?.content);
    expect(out[0]?.meta?.withheldImages).toBe(3);
    expect(out[1]?.role === "tool_result" && out[1].image).toBeFalsy();
    expect(out[2]).toBe(msgs[2]);

    const projected = projectWithheldImages(out);
    expect(countRequestImages(projected)).toBe(1);
    expect(JSON.stringify(projected[0]?.content).match(/previously shown/g)).toHaveLength(3);
    // A second projection keeps the request array and the remaining image.
    expect(projectWithheldImages(projected)).toBe(projected);
    expect(countRequestImages(projected)).toBe(1);
  });

  it("adds to a count a row already carries", () => {
    const msgs: GenericMessage[] = [{ role: "user", content: [image, image, image], meta: { withheldImages: 1 } }];
    const { messages: out, withheld } = withholdOldestImages(msgs, 5);
    expect(withheld).toBe(2);
    expect(out[0]?.meta?.withheldImages).toBe(3);
  });
});

describe("countRequestImages", () => {
  it("counts tool-result images and user image parts, not text or non-image files", () => {
    const msgs: GenericMessage[] = [
      { role: "user", content: [
        { type: "text", text: "look" },
        { type: "image", image: "data:image/png;base64,AA==", mimeType: "image/png" },
        { type: "file", data: "AA==", mimeType: "image/jpeg" },
        { type: "file", data: "AA==", mimeType: "application/pdf" },
      ] },
      imageRow("shot"),
      { role: "tool_result", toolUseId: "t1", toolName: "search", content: "x" },
    ];
    expect(countRequestImages(msgs)).toBe(3);
  });
});

describe("countHangul", () => {
  it("counts 가-힣 characters only", () => {
    expect(countHangul("안녕하세요")).toBe(5);
    expect(countHangul("hello")).toBe(0);
    expect(countHangul("안녕 hello 세계")).toBe(4);
  });

  it("ignores hangul jamo (ㄱ-ㅎ, ㅏ-ㅣ outside 가-힣 syllable block)", () => {
    // U+3131 is outside the Hangul syllable range and gets no weight increase.
    expect(countHangul("ㄱㄴㄷ")).toBe(0);
  });

  it("returns 0 for empty string", () => {
    expect(countHangul("")).toBe(0);
  });
});

describe("estimateTokens — by kind of character", () => {
  // Made-up texts, each with the fewest and the most tokens that two providers counted for it.
  it.each(tokenCounts)("lies between two providers' counts: $kind", ({ text, fewest, most }) => {
    expect(estimateTokens(text)).toBeGreaterThan(fewest);
    expect(estimateTokens(text)).toBeLessThan(most);
    // Neither count may pass for an incomplete one, also in the serialized form that a request is estimated in.
    const wire = estimateTokens(JSON.stringify({ role: "user", content: text }));
    expect(fewest / wire).toBeGreaterThan(COUNT_PER_ESTIMATE.min);
    expect(most / wire).toBeLessThan(COUNT_PER_ESTIMATE.max);
  });

  it("counts Latin letters and spaces four to a token, digits and signs higher, and an empty text as one", () => {
    expect(estimateTokens("hello you")).toBe(4);
    expect(estimateTokens("{\"a\": 12}")).toBe(7);
    expect(estimateTokens("")).toBe(1);
  });

  it("grows with every Korean character, without a step at one half", () => {
    const at = (hangul: number) => estimateTokens("가".repeat(hangul) + "a".repeat(1_000 - hangul));
    expect(at(500) - at(499)).toBeLessThanOrEqual(1);
    expect(at(499)).toBeGreaterThan(at(100));
  });
});

describe("budgetTokens — the measure of fixed budgets", () => {
  it("keeps the amount of Korean text the budgets were chosen for", () => {
    expect(budgetTokens("a".repeat(1_000))).toBe(251);
    expect(budgetTokens("가".repeat(1_000))).toBe(326);
    expect(budgetTokens("漢".repeat(1_000))).toBe(251);
  });
});

describe("estimateMessagesTokens — provider-wire shape", () => {
  it("counts edits through the original parts array after append", () => {
    const history = new ConversationHistory();
    const parts = [{ type: "text" as const, text: "short" }];
    const row = history.append({ role: "user", content: parts });
    expect(estimateMessagesTokens(history.getMessages())).toBe(16);
    parts[0].text = "x".repeat(1200);
    expect(estimateMessageTokensForWire(row)).toBe(314);
    expect(estimateMessagesTokens(history.getMessages())).toBe(314);
  });

  it("tracks live text, image dimensions, signed reasoning and nested call arguments", () => {
    const history = new ConversationHistory();
    const image = { data: "QUJD", mimeType: "image/png" as const, width: 100, height: 100 };
    const block = { thinking: "short", signature: "signed" };
    const input = { nested: { value: "short" } };
    const reply = history.append({ role: "assistant", content: "reply", thinkingBlocks: [block],
      toolCalls: [{ name: "read", id: "call", input }] });
    const result = history.append({ role: "tool_result", toolUseId: "call", content: "output", image });
    const text = history.append({ role: "user", content: "short" });
    const plain = history.append({ role: "tool_result", toolUseId: "plain", content: "short" });
    function edit(row: GenericMessage, change: () => void) {
      const before = estimateMessagesTokens([row]);
      change();
      const fresh = estimateMessageTokensForWire(row);
      expect(fresh).not.toBe(before);
      expect.soft(estimateMessagesTokens([row])).toBe(fresh);
    }
    edit(reply, () => { block.thinking = "long".repeat(100); });
    edit(reply, () => { input.nested.value = "long".repeat(200); });
    edit(result, () => { image.width = 2400; });
    edit(text, () => { text.content = "long".repeat(100); });
    edit(plain, () => { plain.content = "long".repeat(100); });
    edit(plain, () => { plain.meta.compactedAt = "2026-01-01T00:00:00.000Z"; });
  });

  it("reuses committed estimates across appends and interleaved diagnostic recounts", () => {
    const history = new ConversationHistory();
    const result = history.append({ role: "tool_result", toolUseId: "read", content: "unchanged" });
    const route = { vendor: "claude", imageRoute: { kind: "anthropic", tier: "standard" } } as const;
    const estimate = vi.spyOn(tokenEstimate, "estimateTokens");
    try {
      estimateMessagesTokens(history.getMessages(), route);
      estimateMessagesTokens([result]);
      history.append({ role: "user", content: "next" });
      estimate.mockClear();
      estimateMessagesTokens(history.getMessages(), structuredClone(route));
      estimateMessagesTokens([result]);
      expect(estimate).toHaveBeenCalledTimes(1);
      expect(estimate).toHaveBeenCalledWith(expect.stringContaining("next"));
    } finally {
      estimate.mockRestore();
    }
  });

  it("keys assistant estimates by the reasoning replayed on the current route", () => {
    const row: GenericMessage = {
      role: "assistant", content: "answer", thought: "reasoning ".repeat(500), thoughtVendor: "deepseek",
    };
    const estimate = vi.spyOn(tokenEstimate, "estimateTokens");
    try {
      const check = (vendor: "claude" | "deepseek" | "moonshot" | undefined, recount: boolean) => {
        const route = { vendor, imageRoute: { kind: "conservative" } } as const;
        const fresh = estimateMessageTokensForWire(row, route);
        estimate.mockClear();
        expect(estimateMessagesTokens([row], route)).toBe(fresh);
        expect(estimateMessagesTokens([row], route)).toBe(fresh);
        expect(estimate).toHaveBeenCalledTimes(recount ? 1 : 0);
      };
      check("claude", true);
      check(undefined, false);
      check("deepseek", true);
      row.thought = "edited ".repeat(120);
      check("deepseek", true);
      row.thoughtVendor = "moonshot";
      check("deepseek", true);
      check("moonshot", true);
      check("claude", true);
      delete row.thought;
      check("moonshot", false);
    } finally {
      estimate.mockRestore();
    }
  });

  it("reuses tool previews across routes but recounts edits to live truncation fields and stub mode", () => {
    const truncated = { originalLines: 4, originalBytes: 5000, originalTokens: 1250, trimmedAt: "2026-01-01" };
    const row: GenericMessage = {
      role: "tool_result", toolUseId: "id", content: "가나다 🌿".repeat(2000),
      meta: { truncated, compactedAt: "2026-01-02" },
    };
    const estimate = vi.spyOn(tokenEstimate, "estimateTokens");
    try {
      const check = () => {
        const fresh = estimateMessageTokensForWire(row);
        expect(estimateMessagesTokens([row])).toBe(fresh);
        estimate.mockClear();
        expect(estimateMessagesTokens([row], { vendor: "claude", imageRoute: { kind: "conservative" } })).toBe(fresh);
        expect(estimate).not.toHaveBeenCalled();
      };
      check();
      truncated.originalLines = -1;
      check();
      truncated.originalTokens = 123456789;
      check();
      truncated.originalBytes = 123456789;
      check();
      if (!row.meta) throw new Error("Expected tool result metadata");
      row.meta.serializedStub = true;
      check();
      row.meta = { compactedAt: "2026-01-02" };
      check();
      row.meta = {};
      check();
    } finally {
      estimate.mockRestore();
    }
  });

  it("matches fresh wire totals across edits, route changes, image eviction, stubbing and compaction", () => {
    const history = new ConversationHistory();
    function check() {
      const messages = history.getMessages();
      for (const route of [
        undefined,
        { vendor: "claude", imageRoute: { kind: "anthropic", tier: "standard" } },
        { vendor: "claude", imageRoute: { kind: "anthropic", tier: "high-resolution" } },
        { vendor: "openai-compatible", imageRoute: { kind: "openai" } },
        { vendor: "openai-compatible", imageRoute: { kind: "conservative" } },
      ] as const) {
        const fresh = messages.reduce((n, row) => n + estimateMessageTokensForWire(row, route), 0);
        expect(estimateMessagesTokens(messages, route)).toBe(fresh);
        expect(estimateMessagesTokens(messages, route)).toBe(fresh);
      }
    }
    const question = history.append({ role: "user", content: "inspect" });
    const assistant = history.append({
      role: "assistant", content: "opening", thinkingBlocks: [{ thinking: "reasoning".repeat(60), signature: "signed" }],
      toolCalls: [{ id: "view", name: "view_image", input: {} }],
    });
    check();
    const image = history.append({
      role: "tool_result", toolUseId: "view", toolName: "view_image", content: "result".repeat(400),
      image: { data: "QUJD", mimeType: "image/png", width: 2400, height: 2400 },
    });
    check();
    history.updateRowMeta(assistant, { replayedThinkingWithheld: true });
    check();
    history.restore(dropToolResultImages(history.getMessages()).messages, "image-placeholder");
    check();
    const result = history.getMessages().find(row => row.meta?.messageId === image.meta.messageId);
    if (!result) throw new Error("Image placeholder missing");
    history.updateRowMeta(result, { compactedAt: "2026-01-01T00:00:00.000Z" });
    check();
    history.restore([{ ...question, content: "edited".repeat(100) }, ...history.getMessages().slice(1)]);
    check();
    history.clear();
    history.restore([{ role: "user", content: "summary", meta: { ...question.meta, compactBoundary: true } }]);
    check();
    history.append({ role: "user", content: [{ type: "image", image: "data:image/png;base64,QUJD", mimeType: "image/png",
      width: 2400, height: 2400, bytes: 3 }] });
    check();
  });

  it("delegates user text, resource parts, and image overhead to the shared estimator", () => {
    const content = [
      { type: "text" as const, text: "한글 user body" },
      { type: "text" as const, text: "<resource>server text</resource>" },
      {
        type: "image" as const,
        image: "data:image/png;base64,abc",
        mimeType: "image/png",
        width: 2048,
        height: 512,
      },
    ];
    const message: GenericMessage = { role: "user", content };
    // A caller that names no route counts images conservatively: the larger of Claude patches and OpenAI tiles.
    const expected = estimateUserMessageTokens(content, { kind: "conservative" });

    expect(estimateMessageTokensForWire(message)).toBe(expected);
    expect(estimateMessagesTokens([message])).toBe(expected);
  });

  it("counts images with the route's own tokenizer", () => {
    const content = [{ type: "image" as const, image: "data:image/png;base64,abc", mimeType: "image/png", width: 1024, height: 1024 }];
    const message: GenericMessage = { role: "user", content };
    const claude = { vendor: "claude", imageRoute: { kind: "anthropic", tier: "high-resolution" } } as const;
    const openai = { vendor: "openai", imageRoute: { kind: "openai" } } as const;
    expect(estimateMessageTokensForWire(message, claude)).toBe(estimateUserMessageTokens(content, claude.imageRoute));
    expect(estimateMessageTokensForWire(message, openai)).toBe(estimateUserMessageTokens(content, openai.imageRoute));
    // 37 x 37 Claude patches against 4 OpenAI tiles.
    expect(estimateMessageTokensForWire(message, claude) - estimateMessageTokensForWire(message, openai)).toBe(37 * 37 - 765);
  });

  it("counts legacy stripped tool_results as serialization stubs, not verbatim memory", () => {
    const messages = synth();
    const rawEstimate = estimateMessagesTokens(messages);
    // Sessions saved before in-turn stubbing was removed still hold compactedAt rows.
    const toolRows = messages.flatMap((m, i) => (m.role === "tool_result" ? [i] : []));
    const legacy = new Set(toolRows.slice(0, -4));
    const marked = messages.map((m, i) =>
      legacy.has(i) ? { ...m, meta: { ...(m.meta ?? {}), compactedAt: "2026-01-01T00:00:00.000Z" } } as GenericMessage : m);

    const wireEstimate = estimateMessagesTokens(marked);

    expect(wireEstimate).toBeLessThan(rawEstimate);
    expect(wireEstimate).toBeLessThan(rawEstimate - 5_000);
    const firstMarked = marked.find((m) => m.role === "tool_result" && m.meta?.compactedAt !== undefined);
    expect(firstMarked?.role).toBe("tool_result");
    if (firstMarked?.role === "tool_result") {
      expect(firstMarked.content.length).toBeGreaterThan(1_000);
      expect(estimateMessagesTokens([firstMarked])).toBeLessThan(150);
    }
  });

  it("counts host-truncated tool_results from the exact bounded wire projection", () => {
    const verbatim = "x".repeat(20_000);
    const msg: GenericMessage = {
      role: "tool_result",
      toolUseId: "toolu_big",
      toolName: "search",
      content: verbatim,
      meta: {
        truncated: {
          originalLines: 1,
          originalTokens: 5_001,
          originalBytes: verbatim.length,
          trimmedAt: "2026-05-20T00:00:00.000Z",
        },
      },
    };

    const rawEquivalent = estimateTokens(JSON.stringify({
      role: "tool_result",
      toolUseId: "toolu_big",
      toolName: "search",
      content: verbatim,
      isError: false,
    }));
    const wireEstimate = estimateMessagesTokens([msg]);
    const [projected] = prepareMarkedToolResultsForWire([msg]);
    const projectedEstimate = estimateTokens(serializeMessageForEstimation(projected));

    expect(wireEstimate).toBe(projectedEstimate);
    expect(wireEstimate).toBeLessThanOrEqual(MIN_TOOL_RESULT_TOKENS);
    expect(wireEstimate).toBeLessThan(rawEquivalent);
    expect(msg.content).toBe(verbatim);
  });

  it("adds multimodal image token overhead beyond the text marker", () => {
    const textOnly: GenericMessage = {
      role: "user",
      content: "[Image #1]",
    };
    const withImage: GenericMessage = {
      role: "user",
      content: [
        { type: "text", text: "[Image #1]" },
        {
          type: "image",
          image: "data:image/png;base64,abc",
          mimeType: "image/png",
          width: 1024,
          height: 1024,
          bytes: 4096,
        },
      ],
    };

    expect(estimateMessagesTokens([withImage]))
      .toBeGreaterThan(estimateMessagesTokens([textOnly]) + 700);
  });
});

describe("getModelPreflightThreshold — AVE_DEV_PREFLIGHT_OVERRIDE", () => {
  const origOverride = process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
  const origNodeEnv = process.env.NODE_ENV;

  function restore(): void {
    if (origOverride === undefined) delete process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
    else process.env.AVE_DEV_PREFLIGHT_OVERRIDE = origOverride;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
  }

  it("returns computed threshold when override is unset", () => {
    delete process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
    delete process.env.NODE_ENV;
    const t = getModelPreflightThreshold("claude", "claude-sonnet-4-5");
    expect(t).toBeGreaterThan(0);
    expect(t).not.toBe(5000);
    restore();
  });

  it("returns override value when AVE_DEV_PREFLIGHT_OVERRIDE is set in non-prod", () => {
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "5000";
    delete process.env.NODE_ENV;
    expect(getModelPreflightThreshold("claude", "claude-sonnet-4-5")).toBe(5000);
    restore();
  });

  it("ignores override in production NODE_ENV", () => {
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "5000";
    process.env.NODE_ENV = "production";
    const t = getModelPreflightThreshold("claude", "claude-sonnet-4-5");
    expect(t).not.toBe(5000);
    expect(t).toBeGreaterThan(50_000);
    restore();
  });

  it("ignores malformed override values", () => {
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "not-a-number";
    delete process.env.NODE_ENV;
    const t = getModelPreflightThreshold("claude", "claude-sonnet-4-5");
    expect(t).toBeGreaterThan(50_000);
    restore();
  });

  it("ignores zero and negative override values", () => {
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "0";
    delete process.env.NODE_ENV;
    expect(getModelPreflightThreshold("claude", "claude-sonnet-4-5")).toBeGreaterThan(50_000);
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "-100";
    expect(getModelPreflightThreshold("claude", "claude-sonnet-4-5")).toBeGreaterThan(50_000);
    restore();
  });
});

describe("getModelPreflightThreshold — setRuntimePreflightOverride (Dev Tools panel)", () => {
  const origOverride = process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
  const origNodeEnv = process.env.NODE_ENV;

  function restore(): void {
    setRuntimePreflightOverride(null);
    if (origOverride === undefined) delete process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
    else process.env.AVE_DEV_PREFLIGHT_OVERRIDE = origOverride;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
  }

  it("runtime override takes priority over env override", () => {
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "1000";
    delete process.env.NODE_ENV;
    setRuntimePreflightOverride(7500);
    expect(getModelPreflightThreshold("claude", "claude-sonnet-4-5")).toBe(7500);
    expect(getRuntimePreflightOverride()).toBe(7500);
    restore();
  });

  it("setRuntimePreflightOverride is a no-op in production NODE_ENV", () => {
    process.env.NODE_ENV = "production";
    setRuntimePreflightOverride(7500);
    expect(getRuntimePreflightOverride()).toBeNull();
    expect(getModelPreflightThreshold("claude", "claude-sonnet-4-5")).toBeGreaterThan(50_000);
    restore();
  });

  it("setRuntimePreflightOverride(null) clears runtime override and falls back to env/computed", () => {
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "3000";
    delete process.env.NODE_ENV;
    setRuntimePreflightOverride(7500);
    expect(getModelPreflightThreshold("claude", "claude-sonnet-4-5")).toBe(7500);
    setRuntimePreflightOverride(null);
    expect(getRuntimePreflightOverride()).toBeNull();
    expect(getModelPreflightThreshold("claude", "claude-sonnet-4-5")).toBe(3000);
    delete process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
    expect(getModelPreflightThreshold("claude", "claude-sonnet-4-5")).toBeGreaterThan(50_000);
    restore();
  });

  it("setRuntimePreflightOverride rejects malformed values (no state change)", () => {
    delete process.env.NODE_ENV;
    setRuntimePreflightOverride(7500);
    setRuntimePreflightOverride(Number.NaN);
    expect(getRuntimePreflightOverride()).toBe(7500);
    setRuntimePreflightOverride(0);
    expect(getRuntimePreflightOverride()).toBe(7500);
    setRuntimePreflightOverride(-100);
    expect(getRuntimePreflightOverride()).toBe(7500);
    restore();
  });
});

describe("getModelPreflightThreshold — TPM-aware preflight (issue #900 #3)", () => {
  it("gpt-5.4-nano — TPM 200K × 0.8 = 160K 가 window 기반 threshold 보다 작음 → tpm 채택", () => {
    // The 200K TPM limit is tighter than the usable context window.
    const t = getModelPreflightThreshold("openai", "gpt-5.4-nano");
    expect(t).toBe(160_000);
  });

  it("gpt-5.4-mini — TPM 200K × 0.8 = 160K < window threshold 288K → tpm 채택 (인덱서 turn 사고 prevention)", () => {
    // Compaction must trigger before the 200K TPM limit, even with a larger context window.
    const t = getModelPreflightThreshold("openai", "gpt-5.4-mini");
    expect(t).toBe(160_000);
  });

  it("gpt-5.4 — host TPM default 없음 → window 채택", () => {
    const t = getModelPreflightThreshold("openai", "gpt-5.4");
    expect(t).toBeLessThan(1_000_000);
    expect(t).toBeGreaterThan(400_000);
  });

  it("host TPM default 없는 모델 — 기존 동작 유지 (window-based threshold)", () => {
    const t = getModelPreflightThreshold("claude", "claude-sonnet-4-6");
    expect(t).toBeGreaterThan(50_000);
  });
});
