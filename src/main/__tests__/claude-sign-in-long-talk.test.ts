import { describe, expect, it, vi } from "vitest";
import { ConversationLoop, type ConversationLoopDeps } from "../../engine/conversation-loop.js";
import type { GenericMessage, StreamEvent } from "../../engine/llm/types.js";
import { SUMMARY_TEMPLATE_HEADERS_V1 } from "../../engine/structured-compact.js";
import { contextBudgetForCurrentRuntime } from "../../engine/turn/compaction.js";
import type { TurnCallbacks } from "../../engine/turn/types.js";
import {
  makeConversationLoopDeps,
  makeConversationLoopMemoryManager,
} from "../../engine/__tests__/conversation-loop-test-helpers.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { CLAUDE_CODE_MAX_PROMPT_BYTES } from "../../shared/claude-code-subscription.js";
import type { SubscriptionChatRuntimeSelection, SubscriptionContextReport } from "../../shared/subscription-runtime.js";
import { createSubscriptionLlmProvider } from "../subscription-llm-provider.js";
import type { SubscriptionRuntimeService } from "../subscription-runtime-service.js";

const SESSION_ID = "3a0f6f0e-6d0b-4f4e-8f0c-0d7d8e0a5c41";
const MODEL = "claude-opus-5-5";
const SUMMARIZE = "Summarize this conversation.";
const SUMMARY = SUMMARY_TEMPLATE_HEADERS_V1.map((header) => `## ${header}\nThe user asked for text and got it.`).join("\n\n");

/** One conversation on the Claude sign-in: the real loop and provider over a runtime that only records what it is sent. */
async function talk(options: { history?: GenericMessage[]; system?: string; context?: (bytes: number) => SubscriptionContextReport | undefined } = {}) {
  let selection: SubscriptionChatRuntimeSelection = { kind: "subscription", provider: "claude-code", model: MODEL };
  const sent: { bytes: number; summary: boolean }[] = [];
  const service = {
    openTextSession: async () => ({
      async *streamTurn(text: string): AsyncIterable<StreamEvent> {
        const summary = text.includes(SUMMARIZE);
        sent.push({ bytes: Buffer.byteLength(text, "utf8"), summary });
        const context = options.context?.(Buffer.byteLength(text, "utf8"));
        yield { type: "text_delta", text: summary ? SUMMARY : "done" };
        yield { type: "message_complete", stopReason: "end_turn", ...(context ? { subscriptionContext: context } : {}) };
      },
      stop: async () => undefined,
    }),
  } as unknown as Pick<SubscriptionRuntimeService, "openTextSession">;
  const provider = () => createSubscriptionLlmProvider({ selection, service });
  const settings = (key: string) => key === "chat" ? { systemPrompt: "", autoCompact: true }
    : key === "llm" ? { ...fakeLlmSettings({ provider: "claude", model: "claude-sonnet-4-5" }), activeChatRuntime: selection } : {};
  const deps = makeConversationLoopDeps({
    settingsService: {
      get: settings, getSecret: () => null,
    } as unknown as ConversationLoopDeps["settingsService"],
    memoryManager: makeConversationLoopMemoryManager(options.history ?? [], SESSION_ID),
    systemPromptBuilder: { build: () => options.system ?? "system", setActiveRolePrompt: vi.fn() } as unknown as ConversationLoopDeps["systemPromptBuilder"],
    memoryReviewer: {
      review: (_task: string, prompt: string, review: { recapCaller: (text: string, generation: { systemPrompt: string }) => Promise<string> }) =>
        review.recapCaller(prompt, { systemPrompt: SUMMARIZE }),
    } as unknown as NonNullable<ConversationLoopDeps["memoryReviewer"]>,
    subscriptionProviderFactory: provider,
  } as Partial<ConversationLoopDeps>);
  const loop = new ConversationLoop(deps);
  await loop.resetAndResume(SESSION_ID);
  let started = 0;
  const errors: string[] = [];
  const callbacks: TurnCallbacks = { onCompactStarted: () => { started += 1; }, onError: (message) => errors.push(message) };
  return {
    loop, sent, errors,
    shortenings: () => started,
    changeModel: (model: string) => {
      selection = { ...selection, model };
      return loop.refreshProvider();
    },
    turn: (text: string) => loop.runTurn(text, callbacks, undefined, { ...userKeyboardTurn() }),
  };
}

const rows = (turns: number, answer: string): GenericMessage[] => Array.from({ length: turns }, (_, turn): GenericMessage[] => [
  { role: "user", content: `question ${turn}` }, { role: "assistant", content: `answer ${turn} ${answer}` },
]).flat();

describe("a long conversation on the Claude sign-in", () => {
  it("keeps what the 64,000 budget would have shortened", async () => {
    const conversation = await talk({ history: rows(20, "text ".repeat(3_200)) });
    await conversation.turn("next");
    expect(conversation.shortenings()).toBe(0);
    expect(conversation.sent).toHaveLength(1);
  });

  it.each([
    ["prose", "text ".repeat(9_000)],
    ["Korean", "한국어 문장입니다 ".repeat(1_500)],
    ["code", JSON.stringify({ path: "C:\\work\\file.ts", lines: [1, 2, 3], quote: "\"" }).repeat(300)],
  ])("sends every summary and answer request within the byte limit of the CLI (%s)", async (_name, answer) => {
    const conversation = await talk({ history: rows(24, answer) });
    const result = await conversation.turn("next");
    expect(result.stopReason).toBe("end_turn");
    expect(conversation.errors).toEqual([]);
    expect(conversation.shortenings()).toBe(1);
    expect(conversation.sent.some((request) => request.summary)).toBe(true);
    expect(Math.max(...conversation.sent.map((request) => request.bytes))).toBeLessThanOrEqual(CLAUDE_CODE_MAX_PROMPT_BYTES);
  });

  it("recovers from the byte limit below the threshold", async () => {
    // Cyrillic is estimated at half the tokens for its bytes, so the byte limit comes first.
    const conversation = await talk({ history: rows(24, "слово ".repeat(2_200)) });
    const result = await conversation.turn("next");
    expect(result.stopReason).toBe("end_turn");
    expect(conversation.errors).toEqual([]);
    expect(conversation.shortenings()).toBe(1);
    expect(Math.max(...conversation.sent.map((request) => request.bytes))).toBeLessThanOrEqual(CLAUDE_CODE_MAX_PROMPT_BYTES);
  });

  it("holds the count the CLI states against the threshold", async () => {
    let inputTokens = 100_000;
    const conversation = await talk({ history: rows(20, "text ".repeat(3_200)), context: () => ({ model: MODEL, inputTokens }) });
    await conversation.turn("first");
    expect(conversation.shortenings()).toBe(0);
    inputTokens = 110_000;
    await conversation.turn("second");
    expect(conversation.shortenings()).toBe(0);
    await conversation.turn("third");
    expect(conversation.shortenings()).toBe(1);
  });

  describe("does not start another shortening from a count that", () => {
    const history = rows(20, "text ".repeat(3_200));

    it("was measured before a shortening", async () => {
      let first = true;
      // As counted for tool-heavy talk: 1.4 tokens for each estimated one.
      const conversation = await talk({ history, context: (bytes) => {
        const inputTokens = first ? 110_000 : Math.floor(bytes / 4 * 1.4);
        first = false;
        return { model: MODEL, inputTokens };
      } });
      for (const text of ["first", "second", "third", "fourth"]) await conversation.turn(text);
      expect(conversation.shortenings()).toBe(1);
    });

    it("another model stated", async () => {
      let counted = true;
      const conversation = await talk({ history, context: () => counted ? { model: MODEL, inputTokens: 110_000 } : undefined });
      await conversation.turn("first");
      await conversation.changeModel("claude-sonnet-4-5");
      counted = false;
      await conversation.turn("second");
      await conversation.turn("third");
      expect(conversation.shortenings()).toBe(0);
    });

    it("was saved with a resumed conversation", async () => {
      const last = history.at(-1);
      const saved: GenericMessage[] = last ? [...history.slice(0, -1), { ...last, meta: { turnSummary: {
        turnDurationMs: 1, toolCount: 0, cumulativeToolMs: 0, tokensIn: 110_000, freshInputTokens: 1, tokensOut: 1,
      } } }] : [];
      const conversation = await talk({ history: saved });
      expect(conversation.loop.lastContextInputTokens).toBe(110_000);
      await conversation.turn("first");
      expect(conversation.shortenings()).toBe(0);
    });
  });

  it("takes the window the CLI stated for this model, and none stated for another", async () => {
    let context: SubscriptionContextReport = { model: "claude-haiku-4-5", inputTokens: 10, contextWindow: 64_000 };
    const conversation = await talk({ context: () => context });
    await conversation.turn("first");
    expect(contextBudgetForCurrentRuntime(conversation.loop).preflight).toBe(104_857);
    context = { ...context, model: MODEL };
    await conversation.turn("second");
    expect(contextBudgetForCurrentRuntime(conversation.loop)).toMatchObject({ preflight: 29_600, contextWindowSource: "provider-reported" });
  });
});
