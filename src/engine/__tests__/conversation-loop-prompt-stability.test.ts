// Keep the cached prompt stable; varying turn facts are written into the turn's user message once and repeated.
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConversationLoop } from "../conversation-loop.js";
import type { GenericMessage, LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { ToolRegistry } from "../../tools/registry.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { makeBasicConversationLoopDeps } from "./support/conversation-loop-fixtures.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";

class RecordingProvider implements LLMProvider {
  readonly vendor = "claude" as const;
  readonly requests: StreamTurnParams[] = [];

  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.requests.push(input);
    yield { type: "text_delta", text: `answer ${this.requests.length}` };
    yield { type: "message_complete", stopReason: "end_turn" };
  }
}

function makeLoop(provider: LLMProvider): { loop: ConversationLoop; builder: SystemPromptBuilder } {
  const builder = new SystemPromptBuilder({
    memoryManager: makePromptMemorySource({
      getAgentsMd: () => "# Project rules",
      getPromptMemoryIndex: () => "- [Release](./release.md)",
      selectRelevantMemories: (query: string) => ({
        entries: [],
        context: query.length > 0 ? `note ranked for: ${query}` : "",
        usedTokens: 0,
      }),
    }),
    toolRegistry: new ToolRegistry(),
  });
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    systemPromptBuilder: builder,
    disableSessionPersistence: true,
  }));
  (loop as { provider: LLMProvider | null }).provider = provider;
  return { loop, builder };
}

// Host text a request carries after the user's own words (the projection puts it after the row's first part).
function hostText(row: GenericMessage): string {
  if (row.role !== "user" || typeof row.content === "string") return "";
  return row.content.slice(1).map((p) => (p.type === "text" ? p.text : "")).join("\n");
}

function expectAlternatingUserRows(messages: GenericMessage[]): void {
  for (let i = 1; i < messages.length; i++) {
    expect(messages[i - 1]!.role === "user" && messages[i]!.role === "user").toBe(false);
  }
}

describe("system prompt stability across turns", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends identical system prompt bytes on two consecutive turns of one session", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-15T09:30:05Z"));
    const provider = new RecordingProvider();
    const { loop } = makeLoop(provider);

    await loop.runTurn("plan the release budget", undefined, undefined, { ...userKeyboardTurn() });
    vi.setSystemTime(new Date("2026-10-15T09:41:47Z"));
    await loop.runTurn("now draft the changelog", undefined, undefined, { ...userKeyboardTurn() });

    expect(provider.requests).toHaveLength(2);
    const [first, second] = provider.requests as [StreamTurnParams, StreamTurnParams];
    expect(Buffer.from(second.systemPrompt, "utf8").equals(Buffer.from(first.systemPrompt, "utf8"))).toBe(true);
    expect(first.systemPrompt).not.toContain("Date:");
    expect(first.systemPrompt).not.toContain("note ranked for");
    expect(first.systemPrompt).toContain("<environment>");
  });

  it("keeps the prompt identical when the title is set mid-session and on a staged-origin turn", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-15T09:30:05Z"));
    const provider = new RecordingProvider();
    const { loop, builder } = makeLoop(provider);

    await loop.runTurn("plan the release budget", undefined, undefined, { ...userKeyboardTurn() });
    builder.setSessionTitle("Release planning");
    await loop.runTurn("now draft the changelog", undefined, undefined, { ...userKeyboardTurn() });
    await loop.runTurn("check the reminder", undefined, undefined, {
      ...userKeyboardTurn(),
      originSource: "overlay:test",
    });

    const [first, second, staged] = provider.requests as [StreamTurnParams, StreamTurnParams, StreamTurnParams];
    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(staged.systemPrompt).toBe(first.systemPrompt);
    expect(first.systemPrompt).not.toContain("Release planning");
    expect(first.systemPrompt).not.toContain("overlay-trigger-origin-guidance");
    expect(hostText(second.messages.at(-1)!)).toContain("Release planning");
    expect(hostText(second.messages.at(-1)!)).not.toContain("overlay-trigger-origin-guidance");
    expect(hostText(staged.messages.at(-1)!)).toContain("<overlay-trigger-origin-guidance");
    for (const request of provider.requests) expectAlternatingUserRows(request.messages);
  });

  it("writes the date and ranked notes into the user message once and repeats them unchanged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-15T09:30:05Z"));
    const provider = new RecordingProvider();
    const { loop } = makeLoop(provider);

    await loop.runTurn("plan the release budget", undefined, undefined, { ...userKeyboardTurn() });
    vi.setSystemTime(new Date("2026-10-15T09:41:47Z"));
    await loop.runTurn("now draft the changelog", undefined, undefined, { ...userKeyboardTurn() });

    const [first, second] = provider.requests as [StreamTurnParams, StreamTurnParams];
    const firstUser = first.messages.at(-1)!;
    const secondUser = second.messages.at(-1)!;
    // Turn context belongs inside its user message, never in a separate user row.
    expect(hostText(firstUser)).toMatch(/Date: \d{4}-\d{2}-\d{2} \(UTC[+-]\d{2}:\d{2}, /);
    expect(hostText(firstUser)).not.toMatch(/T\d{2}:\d{2}/);
    expect(hostText(firstUser)).toContain("note ranked for: plan the release budget");
    // The next turn sends only what changed: the notes, not the date.
    expect(hostText(secondUser)).toContain("note ranked for: now draft the changelog");
    expect(hostText(secondUser)).not.toContain("Date:");
    expectAlternatingUserRows(first.messages);
    expectAlternatingUserRows(second.messages);

    // The first request is an exact prefix of the second, turn context included.
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
    const stored = loop.history.getMessages().filter((m) => m.role === "user");
    expect(stored.map((m) => m.meta?.hostParts?.length)).toEqual([1, 1]);
    expect(stored[0]!.content).toBe("plan the release budget");
  });
});
