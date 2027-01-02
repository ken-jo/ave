import { trackPermissionEvents } from "../../__tests__/support/permission-events.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PostTurnHookChain } from "../post-turn-hook-chain.js";
import type { GenericMessage } from "../../engine/llm/types.js";
import type { MemoryManager } from "../../memory/memory-manager.js";
import type { SettingsService } from "../../data/settings-store.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { EMPTY_ASSISTANT_RESPONSE_TEXT } from "../../lib/chat-stream-state.js";
import { activeModelCatalog, installModelCatalog } from "../../shared/model-catalog/active.js";
import { storedMetadata } from "../../__tests__/support/stored-metadata.js";

function createMessages(): GenericMessage[] {
  // Use more than preserveRecentMessages=12 messages so compaction actually runs.
  const out: GenericMessage[] = [];
  for (let i = 1; i <= 8; i++) {
    out.push({ role: "user", content: `${i}번째 요청입니다.` });
    out.push({ role: "assistant", content: `${i}번째 응답입니다.` });
  }
  return out;
}

describe("PostTurnHookChain", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips auto-compact when chat.autoCompact is disabled", async () => {
    const saveSession = vi.fn();
    const memoryManager = { sessions: { saveSession } } as unknown as MemoryManager;
    const settingsService = {
      get: vi.fn((key: string) => {
        if (key === "llm") return fakeLlmSettings();
        return { systemPrompt: "", autoCompact: false };
      }),
    } as unknown as SettingsService;
    const chain = new PostTurnHookChain({ memoryManager, settingsService });
    const messages = createMessages();

    const result = await chain.run({
      sessionId: "session-disabled",
      messages,
      input: "긴 대화를 이어가자",
      output: "좋아요",
      toolCalls: [],
      route: "chat",
    });

    expect(result.messagesForPersistence).toBe(messages);
    expect(saveSession).toHaveBeenCalledWith("session-disabled", messages);
  });

  // Compaction boundary coverage belongs to runPreflightGuard; see structured-compact.test.ts:compactWithBoundary.

  it("leaves earlier tool results untouched after a turn", async () => {
    // Rewriting an earlier row after the turn would change the prefix the next request repeats. Stubbing belongs to compaction, not to the turn's end.
    const saveSession = vi.fn();
    const memoryManager = {
      sessions: {
        saveSession,
        listSessions: vi.fn().mockReturnValue([]),
        readSessionMetadataStrict: vi.fn().mockReturnValue(storedMetadata(null)),
      },
    } as unknown as MemoryManager;
    const settingsService = {
      get: vi.fn((key: string) => {
        if (key === "llm") return fakeLlmSettings();
        return { systemPrompt: "", autoCompact: true };
      }),
    } as unknown as SettingsService;
    const chain = new PostTurnHookChain({ memoryManager, settingsService });

    const messages: GenericMessage[] = [{ role: "user", content: "시작" }];
    for (let i = 0; i < 10; i++) {
      const id = `t${i}`;
      messages.push({
        role: "assistant",
        content: `s${i}`,
        toolCalls: [{ id, name: "search", input: { q: `q${i}` } }],
      });
      messages.push({
        role: "tool_result",
        toolUseId: id,
        toolName: "search",
        content: "y".repeat(3000),
      });
    }
    const before = structuredClone(messages);

    const result = await chain.run({
      sessionId: "session-micro",
      messages,
      input: "검색",
      output: "ok",
      toolCalls: [],
      route: "chat",
    });

    expect(result.messagesForPersistence).toEqual(before);
    expect(result.messagesForPersistence.some((m) => m.meta?.compactedAt !== undefined)).toBe(false);
    expect(saveSession).toHaveBeenCalledWith("session-micro", messages);
  });

  it("detect-checkpoint: returns detector result with newTitle and checkpointSuggested", async () => {
    const saveSession = vi.fn();
    const updateSessionMetadata = vi.fn<MemoryManager["sessions"]["updateSessionMetadata"]>();
    const memoryManager = {
      sessions: {
        saveSession,
        updateSessionMetadata,
      },
    } as unknown as MemoryManager;
    const settingsService = {
      get: vi.fn((key: string) => {
        if (key === "llm") return fakeLlmSettings();
        return { systemPrompt: "", autoCompact: false };
      }),
    } as unknown as SettingsService;
    const chain = new PostTurnHookChain({ memoryManager, settingsService });

    const rawOutput =
      "정리 완료입니다.<title>회의 결과 요약 정리본</title>[checkpoint]";
    const result = await chain.run({
      sessionId: "session-detect",
      messages: [
        { role: "user", content: "회의 정리해줘" },
        { role: "assistant", content: rawOutput },
      ],
      input: "회의 정리해줘",
      output: rawOutput,
      extensionToolsHeldBack: true,
      toolCalls: [],
      route: "chat",
    });

    expect(result.detector.checkpointSuggested).toBe(true);
    expect(result.detector.newTitle).toBe("회의 결과 요약 정리본");
    const latest = { unreadSince: "2026-12-24T00:00:00Z", summaryPreamble: "saved during turn" };
    expect(updateSessionMetadata.mock.calls[0]?.[1](latest)).toEqual({
      ...latest, title: result.detector.newTitle, extensionToolsHeldBack: true,
    });
    expect(result.detector.cleanedText).not.toContain("<title>");
    expect(result.detector.cleanedText).not.toContain("[checkpoint]");
    expect(result.detector.cleanedText).toContain("정리 완료입니다.");
    const savedMessages = saveSession.mock.calls[0]?.[1] as GenericMessage[];
    expect(savedMessages.at(-1)).toMatchObject({
      role: "assistant",
      content: "정리 완료입니다.",
    });
  });

  it("detect-checkpoint: persists marker-only assistant output as an explicit empty response", async () => {
    const saveSession = vi.fn();
    const memoryManager = {
      sessions: {
        saveSession,
        updateSessionMetadata: vi.fn(),
      },
    } as unknown as MemoryManager;
    const settingsService = {
      get: vi.fn((key: string) => {
        if (key === "llm") return fakeLlmSettings();
        return { systemPrompt: "", autoCompact: false };
      }),
    } as unknown as SettingsService;
    const chain = new PostTurnHookChain({ memoryManager, settingsService });
    const rawOutput = "<title>제목만 생성</title>[checkpoint]";

    await chain.run({
      sessionId: "session-marker-only",
      messages: [
        { role: "user", content: "제목만 만들지 말고 저장해줘" },
        { role: "assistant", content: rawOutput },
      ],
      input: "제목만 만들지 말고 저장해줘",
      output: rawOutput,
      toolCalls: [],
      route: "chat",
    });

    const savedMessages = saveSession.mock.calls[0]?.[1] as GenericMessage[];
    expect(savedMessages.at(-1)).toMatchObject({
      role: "assistant",
      content: EMPTY_ASSISTANT_RESPONSE_TEXT,
    });
  });

  it("detect-checkpoint: onCheckpointSuggested callback is invoked when marker present", async () => {
    const saveSession = vi.fn();
    const updateSessionMetadata = vi.fn<MemoryManager["sessions"]["updateSessionMetadata"]>();
    const onCheckpointSuggested = vi.fn();
    const memoryManager = {
      sessions: {
        saveSession,
        updateSessionMetadata,
      },
    } as unknown as MemoryManager;
    const settingsService = {
      get: vi.fn((key: string) => {
        if (key === "llm") return fakeLlmSettings();
        return { systemPrompt: "", autoCompact: false };
      }),
    } as unknown as SettingsService;
    const chain = new PostTurnHookChain({
      memoryManager,
      settingsService,
      onCheckpointSuggested,
    });

    const result = await chain.run({
      sessionId: "session-checkpoint-cb",
      messages: createMessages(),
      input: "마무리",
      output: "완료.[checkpoint]",
      extensionToolsHeldBack: true,
      toolCalls: [],
      route: "chat",
    });

    expect(onCheckpointSuggested).toHaveBeenCalledOnce();
    expect(updateSessionMetadata).toHaveBeenCalledOnce();
    expect(updateSessionMetadata.mock.calls[0]?.[1]({ extensionToolsHeldBack: true })).toBeUndefined();
    expect(onCheckpointSuggested).toHaveBeenCalledWith(
      "session-checkpoint-cb",
      result.detector.cleanedText,
    );
  });

  it("detect-checkpoint: checkpointSuggested is false and cleanedText unchanged when no markers", async () => {
    const saveSession = vi.fn();
    const memoryManager = {
      sessions: {
        saveSession,
        readSessionMetadataStrict: vi.fn().mockReturnValue(storedMetadata(null)),
      },
    } as unknown as MemoryManager;
    const settingsService = {
      get: vi.fn((key: string) => {
        if (key === "llm") return fakeLlmSettings();
        return { systemPrompt: "", autoCompact: false };
      }),
    } as unknown as SettingsService;
    const chain = new PostTurnHookChain({ memoryManager, settingsService });

    const output = "일반 응답입니다.";
    const result = await chain.run({
      sessionId: "session-no-markers",
      messages: createMessages(),
      input: "질문",
      output,
      toolCalls: [],
      route: "chat",
    });

    expect(result.detector.checkpointSuggested).toBe(false);
    expect(result.detector.newTitle).toBeNull();
    expect(result.detector.cleanedText).toBe(output);
  });

  it("queues trusted input only after session persistence and never writes automatic memory directly", async () => {
    const order: string[] = [];
    const saveSession = vi.fn(async () => {
      order.push("session");
    });
    const saveMemory = vi.fn();
    const memoryManager = {
      sessions: { saveSession },
      saveMemory,
    } as unknown as MemoryManager;
    const settingsService = {
      get: vi.fn((key: string) => {
        if (key === "llm") return fakeLlmSettings();
        return { systemPrompt: "", autoCompact: false };
      }),
    } as unknown as SettingsService;
    const enqueueAutomatic = vi.fn(() => {
      order.push("capture");
    });
    const scheduleFallbackDrain = vi.fn();
    const chain = new PostTurnHookChain({
      memoryManager,
      settingsService,
      memoryCaptureService: { enqueueAutomatic, scheduleFallbackDrain },
    });

    await chain.run({
      sessionId: "session-memory",
      turnMessageId: "turn-row-1",
      messages: createMessages(),
      input: "상태 업데이트는 간결하게 유지해줘.",
      inputOrigin: "user-keyboard",
      output: "알겠습니다.",
      toolCalls: [],
      route: "chat",
      stopReason: "end_turn",
      projectRoot: "C:\\workspace\\alpha",
      projectName: "alpha",
    });

    expect(order).toEqual(["session", "capture"]);
    expect(saveMemory).not.toHaveBeenCalled();
    expect(enqueueAutomatic).toHaveBeenCalledWith({
      sessionId: "session-memory",
      turnMessageId: "turn-row-1",
      input: "상태 업데이트는 간결하게 유지해줘.",
      inputOrigin: "user-keyboard",
      projectRoot: "C:\\workspace\\alpha",
      projectName: "alpha",
      stopReason: "end_turn",
    });
    expect(scheduleFallbackDrain).toHaveBeenCalledOnce();
  });

  it("hands capture the question a short reply answers, with the row that opened the question's turn", async () => {
    const enqueueAutomatic = vi.fn();
    const memoryManager = { sessions: { saveSession: vi.fn() }, saveMemory: vi.fn() } as unknown as MemoryManager;
    const settingsService = {
      get: vi.fn((key: string) => (key === "llm" ? fakeLlmSettings() : { systemPrompt: "", autoCompact: false })),
    } as unknown as SettingsService;
    const chain = new PostTurnHookChain({ memoryManager, settingsService, memoryCaptureService: { enqueueAutomatic, scheduleFallbackDrain: vi.fn() } });
    const question = "pnpm 을 계속 쓸까요, bun 으로 바꿀까요?";
    await chain.run({
      sessionId: "session-pair",
      turnMessageId: "turn-row-2",
      messages: [
        { role: "user", content: "저장소 설정해줘", meta: { messageId: "turn-row-1" } },
        { role: "assistant", content: question },
        { role: "user", content: "bun", meta: { messageId: "turn-row-2" } },
        { role: "assistant", content: "바꿨어요." },
      ],
      findTool: () => ({ source: "builtin" }) as never,
      input: "bun",
      inputOrigin: "user-keyboard",
      output: "바꿨어요.",
      toolCalls: [],
      route: "chat",
      stopReason: "end_turn",
    });
    expect(enqueueAutomatic).toHaveBeenCalledWith(expect.objectContaining({
      precedingAssistantText: question,
      precedingTurnMessageId: "turn-row-1",
    }));
  });

  it("forwards untrusted-turn taint to the reviewer queue without a raw memory write", async () => {
    const enqueueAutomatic = vi.fn();
    const scheduleFallbackDrain = vi.fn();
    const saveMemory = vi.fn();
    const memoryManager = {
      sessions: { saveSession: vi.fn() },
      saveMemory,
    } as unknown as MemoryManager;
    const settingsService = {
      get: vi.fn((key: string) => {
        if (key === "llm") return fakeLlmSettings();
        return { systemPrompt: "", autoCompact: false };
      }),
    } as unknown as SettingsService;
    const chain = new PostTurnHookChain({
      memoryManager,
      settingsService,
      memoryCaptureService: { enqueueAutomatic, scheduleFallbackDrain },
    });

    await chain.run({
      sessionId: "session-memory-tainted",
      messages: createMessages(),
      input: "도구가 전달한 기억 후보",
      inputOrigin: "agent-message",
      memoryCaptureTaint: ["non-keyboard-origin", "staged-guidance"],
      output: "처리했습니다.",
      toolCalls: [],
      route: "chat",
      stopReason: "end_turn",
    });

    expect(saveMemory).not.toHaveBeenCalled();
    expect(enqueueAutomatic).toHaveBeenCalledWith({
      sessionId: "session-memory-tainted",
      input: "도구가 전달한 기억 후보",
      inputOrigin: "agent-message",
      taintReasons: ["non-keyboard-origin", "staged-guidance"],
      stopReason: "end_turn",
    });
    expect(scheduleFallbackDrain).toHaveBeenCalledOnce();
  });

  it("fails closed for automatic capture when input provenance is absent", async () => {
    const enqueueAutomatic = vi.fn();
    const scheduleFallbackDrain = vi.fn();
    const memoryManager = {
      sessions: {
        saveSession: vi.fn(),
      },
    } as unknown as MemoryManager;
    const settingsService = {
      get: vi.fn((key: string) => {
        if (key === "llm") return fakeLlmSettings();
        return { systemPrompt: "", autoCompact: false };
      }),
    } as unknown as SettingsService;
    const chain = new PostTurnHookChain({
      memoryManager,
      settingsService,
      memoryCaptureService: { enqueueAutomatic, scheduleFallbackDrain },
    });

    await chain.run({
      sessionId: "session-memory-no-origin",
      messages: createMessages(),
      input: "출처가 없는 텍스트",
      output: "처리했습니다.",
      toolCalls: [],
      route: "chat",
    });

    expect(enqueueAutomatic).not.toHaveBeenCalled();
    expect(scheduleFallbackDrain).not.toHaveBeenCalled();
  });

  describe("turn completion logging", () => {
    const permissionEvents = trackPermissionEvents();
    const completion = () => permissionEvents().filter((entry) => entry.event === "post_turn_hook_finished");
    function makeChain() {

      const settingsService = {
        get: vi.fn((key: string) => {
          if (key === "llm") return fakeLlmSettings({ model: "gpt-5.4-mini" });
          return { systemPrompt: "", autoCompact: false };
        }),
      } as unknown as SettingsService;
      return new PostTurnHookChain({ settingsService });
    }

    it("emits `${provider}/${model}` for llm-route turns", async () => {
      const chain = makeChain();

      await chain.run({
        sessionId: "session-llm",
        messages: createMessages(),
        input: "안녕",
        output: "반갑습니다",
        toolCalls: [],
        tokenUsage: { inputTokens: 100, outputTokens: 50 },
        route: "llm",
      });

      expect(completion()).toEqual([expect.objectContaining({ route: expect.stringMatching(/^[a-z][\w-]*\/[\w.-]+$/) })]);
    });

    it("emits the bare classification for non-llm routes", async () => {
      const chain = makeChain();

      await chain.run({
        sessionId: "session-skill",
        messages: createMessages(),
        input: "/help",
        output: "...",
        toolCalls: [],
        route: "command",
      });

      expect(completion()).toEqual([expect.objectContaining({ route: "command" })]);
    });

    it("emits serving provider/model for token-bearing skill routes", async () => {
      const chain = makeChain();

      await chain.run({
        sessionId: "session-skill-llm",
        messages: createMessages(),
        input: "메일 읽어줘",
        output: "확인했습니다",
        toolCalls: [],
        route: "legacy",
        tokenUsage: { inputTokens: 100, outputTokens: 50 },
        vendorProvider: "openai",
        vendorModel: "gpt-5.4-mini",
      });

      expect(completion()).toEqual([expect.objectContaining({ route: "openai/gpt-5.4-mini" })]);
    });

    it("prefers ctx.vendorProvider/vendorModel snapshot over current settings", async () => {
      const chain = makeChain();

      await chain.run({
        sessionId: "session-snapshot",
        messages: createMessages(),
        input: "안녕",
        output: "반갑습니다",
        toolCalls: [],
        tokenUsage: { inputTokens: 100, outputTokens: 50 },
        route: "llm",
        vendorProvider: "claude",
        vendorModel: "claude-sonnet-4-6",
      });

      expect(completion()).toEqual([expect.objectContaining({ route: "claude/claude-sonnet-4-6" })]);
    });

    it.each([
      ["a credential-shaped identifier", `sk-${"a".repeat(48)}`],
      ["an ordinary identifier", "example-active-only-model"],
    ])("logs only the route for %s found only in the active catalog", async (_label, model) => {
      const catalog = activeModelCatalog();
      const provider = catalog.providers.openai;
      installModelCatalog({
        ...catalog,
        providers: {
          ...catalog.providers,
          openai: { models: { ...provider.models, [model]: { ...provider.models["gpt-5.4-mini"], id: model } } },
        },
      });
      try {
        await makeChain().run({
          sessionId: "session-redacted-route",
          messages: createMessages(),
          input: "Ask a question",
          output: "Answer",
          toolCalls: [],
          route: "llm",
          tokenUsage: { inputTokens: 1, outputTokens: 1 },
          vendorProvider: "openai",
          vendorModel: model,
        });

        expect(completion()).toEqual([expect.objectContaining({ route: "llm" })]);
        expect(JSON.stringify(permissionEvents())).not.toContain(model);
      } finally {
        installModelCatalog(catalog);
      }
    });

    it("omits a free-form model identifier from a token-bearing custom route", async () => {
      const model = "N4v7Q2mP9xL3sT6kR8wC5hJ2dF7uV4zB";
      await makeChain().run({
        sessionId: "session-custom-route",
        messages: createMessages(),
        input: "Ask a question",
        output: "Answer",
        toolCalls: [],
        route: "llm",
        tokenUsage: { inputTokens: 1, outputTokens: 1 },
        vendorProvider: "openai-compatible",
        vendorModel: model,
      });

      expect(JSON.stringify(permissionEvents())).not.toContain(model);
      expect(completion()).toEqual([expect.objectContaining({ route: "llm" })]);
    });

    it("persists cleaned output without logging conversation text", async () => {

      const settingsService = {
        get: vi.fn((key: string) => {
          if (key === "llm") return fakeLlmSettings();
          return { systemPrompt: "", autoCompact: false };
        }),
      } as unknown as SettingsService;
      const chain = new PostTurnHookChain({ settingsService });

      const result = await chain.run({
        sessionId: "session-cleaned",
        messages: [{ role: "assistant", content: "정리 완료입니다.<title>제목</title>" }],
        input: "정리",
        output: "정리 완료입니다.<title>제목</title>",
        toolCalls: [],
        route: "chat",
      });

      expect(result.messagesForPersistence.at(-1)?.content).toBe("정리 완료입니다.");
      expect(completion()).toEqual([{ event: "post_turn_hook_finished", sessionId: "session-cleaned", route: "chat" }]);
    });
  });
});
