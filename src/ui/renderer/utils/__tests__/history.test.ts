import { describe, expect, it } from "vitest";

import { historyToEntries, toolArrivalId } from "../history.js";
import { sessionHistoryToEntries } from "../../hooks/use-sessions.js";
import { EMPTY_ASSISTANT_RESPONSE_TEXT, applyTranscriptFrame, applyUserMessageFrame } from "../../../../lib/chat-stream-state.js";
import { formatStagedEnvelope, stagedOriginFor } from "../../../../shared/staged-origins.js";
import { serializeHistoryMessage } from "../../../../shared/chat-history.js";

type HistoryMessage = Parameters<typeof historyToEntries>[0][number];

function historyMessage(role: HistoryMessage["role"], index: number, content: string, overrides: Partial<HistoryMessage> = {}): HistoryMessage {
  return { index, role, content, ...overrides };
}

function compactBoundary(): HistoryMessage {
  return historyMessage("user", 0, "[compact boundary]", {
    createdAt: 2_000,
    checkpointMeta: {
      removedMessages: 10, freedTokens: 90_000, compactNum: 1,
      trigger: "auto-compact", contextTokensAfter: 40_000,
    },
  });
}

describe("historyToEntries", () => {
  it("does not show the host's stored reasoning re-prompt as a user bubble on reload", () => {
    const entries = historyToEntries([
      serializeHistoryMessage({ role: "user", content: "install it" }, 0),
      serializeHistoryMessage({ role: "assistant", content: "", thought: "plan the install" }, 1),
      serializeHistoryMessage({
        role: "user",
        content: "host re-prompt",
        meta: { hostInjectionId: "nudge-1", reasoningNudge: true },
      }, 2),
      serializeHistoryMessage({ role: "assistant", content: "Installed." }, 3),
    ]);

    const userTexts = entries.flatMap((entry) => entry.kind === "user" ? [entry.text] : []);
    expect(userTexts).toEqual(["install it"]);
    expect(JSON.stringify(entries)).not.toContain("host re-prompt");
  });

  it("keeps consecutive rounds separate when a host exits after reasoning but before any answer", () => {
    const entries = historyToEntries([
      historyMessage("user", 0, "Start"),
      historyMessage("assistant", 1, "First answer", { thought: "First plan", createdAt: 1_000 }),
      historyMessage("assistant", 2, "", {
        thought: "Next plan", interrupted: true, interruptedBy: "host-exit", createdAt: 2_000,
      }),
    ]);

    expect(entries).toMatchObject([
      { kind: "user", text: "Start" },
      { kind: "reasoning", text: "First plan", streaming: false },
      { kind: "assistant", text: "First answer", createdAt: 1_000 },
      { kind: "reasoning", text: "Next plan", streaming: false },
      { kind: "assistant", text: "", createdAt: 2_000, interrupted: true, interruptedBy: "host-exit" },
    ]);
  });

  it("replays persisted assistant rounds with the same turn/work shape as live streaming", () => {
    const entries = historyToEntries([
      { index: 0, role: "user", content: "검색해서 정리해줘" },
      historyMessage("assistant", 1, "", {
        thought: "검색 계획을 세웁니다.",
        toolCalls: [{ id: "t1", name: "web_search", input: { q: "Ave" } }],
      }),
      { index: 2, role: "tool_result", toolUseId: "t1", toolName: "web_search", content: "검색 결과",
      },
      historyMessage("assistant", 3, "", {
        thought: "결과를 검증합니다.",
        toolCalls: [{ id: "t2", name: "web_fetch", input: { url: "https://example.com" },
          },
        ],
      }),
      { index: 4, role: "tool_result", toolUseId: "t2", toolName: "web_fetch", content: "본문",
      },
      { index: 5, role: "assistant", content: "최종 답변입니다." },
    ]);

    expect(entries.map((entry) => entry.kind)).toEqual([
      "user",
      "reasoning",
      "tool_group",
      "reasoning",
      "tool_group",
      "assistant",
    ]);
    expect(entries[1]).toMatchObject({ kind: "reasoning", text: "검색 계획을 세웁니다.", streaming: false,
    });
    expect(entries[2]).toMatchObject({
      kind: "tool_group",
      status: "done",
      tools: [{ toolUseId: "t1", name: "web_search", status: "done", result: "검색 결과",
        },
      ],
    });
    expect(entries[5]).toMatchObject({ kind: "assistant", text: "최종 답변입니다.", streaming: false,
    });
  });

  it("does not create blank assistant bubbles for structural empty tool-use rounds", () => {
    const entries = historyToEntries([
      { index: 0, role: "user", content: "도구만 먼저 써줘" },
      historyMessage("assistant", 1, "", {
        toolCalls: [{ id: "t1", name: "calendar_list", input: {} }],
      }),
      { index: 2, role: "tool_result", toolUseId: "t1", toolName: "calendar_list", content: "[]",
      },
      { index: 3, role: "assistant", content: "일정이 없습니다." },
    ]);

    expect(entries.filter((entry) => entry.kind === "assistant")).toHaveLength(1,
    );
    expect(entries.at(-1)).toMatchObject({ kind: "assistant", text: "일정이 없습니다.",
    });
  });

  it("preserves persisted tool routing metadata for activity panels", () => {
    const entries = historyToEntries([
      { index: 0, role: "user", content: "플러그인으로 찾아줘" },
      historyMessage("assistant", 1, "", {
        toolCalls: [
          {
            id: "t1",
            name: "meeting_lookup",
            input: { query: "standup" },
            source: "plugin",
            category: "network",
            pluginId: "meeting",
          },
        ],
      }),
      { index: 2, role: "tool_result", toolUseId: "t1", toolName: "meeting_lookup", content: "https://example.com/meeting",
      },
    ]);

    expect(entries[1]).toMatchObject({
      kind: "tool_group",
      tools: [
        {
          toolUseId: "t1",
          name: "meeting_lookup",
          source: "plugin",
          category: "network",
          pluginId: "meeting",
        },
      ],
    });
  });

  it("does not create blank assistant bubbles for whitespace-only structural rounds", () => {
    const entries = historyToEntries([
      { index: 0, role: "user", content: "도구만 먼저 써줘" },
      historyMessage("assistant", 1, "\n  ", {
        toolCalls: [{ id: "t1", name: "calendar_list", input: {} }],
      }),
      { index: 2, role: "tool_result", toolUseId: "t1", toolName: "calendar_list", content: "[]",
      },
      { index: 3, role: "assistant", content: "일정이 없습니다." },
    ]);

    expect(entries.filter((entry) => entry.kind === "assistant")).toHaveLength(1,
    );
    expect(entries.map((entry) => entry.kind)).toEqual(["user", "tool_group", "assistant",
    ]);
  });

  it("strips persisted assistant meta markers during replay", () => {
    const entries = historyToEntries([
      { index: 0, role: "user", content: "제목 마커 확인" },
      historyMessage("assistant", 1, "결과는 **정상**입니다.<title>히스토리 마커 제거</title>[checkpoint]"),
    ]);

    expect(entries.at(-1)).toMatchObject({
      kind: "assistant",
      text: "결과는 **정상**입니다.",
    });
  });

  it("shows an explicit empty response when persisted assistant text only contains meta markers", () => {
    const entries = historyToEntries([
      { index: 0, role: "user", content: "제목만 생성" },
      historyMessage("assistant", 1, "<title>제목만 생성</title>[checkpoint]"),
    ]);

    expect(entries.at(-1)).toMatchObject({
      kind: "assistant",
      text: EMPTY_ASSISTANT_RESPONSE_TEXT,
    });
  });

  it("preserves old consecutive tool_result history as one work group", () => {
    const entries = historyToEntries([
      { index: 0, role: "user", content: "두 도구 결과" },
      { index: 1, role: "tool_result", toolUseId: "t1", toolName: "a", content: "A",
      },
      { index: 2, role: "tool_result", toolUseId: "t2", toolName: "b", content: "B",
      },
      { index: 3, role: "assistant", content: "완료" },
    ]);

    const group = entries.find((entry) => entry.kind === "tool_group");
    expect(group).toMatchObject({
      kind: "tool_group",
      tools: [
        { toolUseId: "t1", name: "a", result: "A" },
        { toolUseId: "t2", name: "b", result: "B" },
      ],
    });
  });

  it("replays imported proactive envelopes as imported_trigger cards", () => {
    const entries = historyToEntries([
      historyMessage("user", 0, '<imported-from-proactive source="overlay:sampleassistant">오늘 일정 브리핑</imported-from-proactive>', {
        importedTrigger: {
          sessionId: "trigger-1",
          source: "overlay:sampleassistant",
          prompt: '<imported-from-proactive source="overlay:sampleassistant">오늘 일정 브리핑</imported-from-proactive>',
          summary: "오늘 일정 브리핑",
          toolCallCount: 0,
          importedAt: "2026-05-20T00:00:00.000Z",
        },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "imported_trigger",
      sessionId: "trigger-1",
      source: "overlay:sampleassistant",
      summary: "오늘 일정 브리핑",
    });
  });

  it("migrates full legacy proactive envelopes into imported_trigger cards", () => {
    const entries = historyToEntries([
      historyMessage("user", 0, '<imported-from-proactive source="overlay:daily-briefing">\n오늘 데일리 브리핑\n</imported-from-proactive>', {
        createdAt: 1_700_000_000_000,
      }),
    ]);

    expect(entries[0]).toMatchObject({
      kind: "imported_trigger",
      sessionId: "history-imported-0",
      source: "overlay:daily-briefing",
      summary: "오늘 데일리 브리핑",
      importedAt: "2023-11-14T22:13:20.000Z",
    });
  });

  it("does not treat partial proactive-looking user text as imported trigger provenance", () => {
    const entries = historyToEntries([
      historyMessage("user", 0, '<imported-from-proactive source="overlay:daily-briefing">사용자가 직접 입력한 텍스트'),
    ]);

    expect(entries[0]).toMatchObject({
      kind: "user",
      text: '<imported-from-proactive source="overlay:daily-briefing">사용자가 직접 입력한 텍스트',
    });
  });

  it("uses persisted displayText for wrapped user messages", () => {
    const entries = historyToEntries([
      historyMessage("user", 0, "prompt-bearing wrapper", {
        displayText: "지금 메일 읽어줘",
      }),
    ]);

    expect(entries[0]).toMatchObject({ kind: "user", text: "지금 메일 읽어줘",
    });
  });

  it("replays inert tool result display metadata onto tool rows", () => {
    const entries = historyToEntries([
      historyMessage("assistant", 0, "", {
        toolCalls: [{ id: "t1", name: "read_tool_result_chunk", input: { toolUseId: "long-1" },
          },
        ],
      }),
      historyMessage("tool_result", 1, "chunk", {
        toolUseId: "t1",
        toolName: "read_tool_result_chunk",
        toolDisplay: {
          durationMs: 456,
          source: "plugin",
          category: "read",
          pluginId: "com.example.meeting",
          uiPayload: {
            serverId: "srv",
            resourceUri: "ui://result",
          },
        } as never,
      }),
    ]);

    const group = entries.find((entry) => entry.kind === "tool_group");
    expect(group).toMatchObject({
      kind: "tool_group",
      tools: [
        {
          toolUseId: "t1",
          name: "read_tool_result_chunk",
          durationMs: 456,
        },
      ],
    });
    const tool = group?.kind === "tool_group" ? group.tools[0] : undefined;
    expect(tool).not.toHaveProperty("source");
    expect(tool).not.toHaveProperty("category");
    expect(tool).not.toHaveProperty("pluginId");
    expect(tool).not.toHaveProperty("uiPayload");
  });

  it("keeps replayed tools and reviews out of the lifetime arrival set without hiding live arrivals", () => {
    const arrivals = new Set<string>();
    for (let i = 0; i < 48 * 16; i++) {
      const entries = historyToEntries([
        historyMessage("assistant", 2 * i, "", { toolCalls: [{ id: String(i), name: "read_file", input: {} }] }),
        historyMessage("tool_result", 2 * i + 1, "text", {
          toolUseId: String(i), toolName: "read_file", permissionReview: { status: "auto_approved", reason: "read" },
        }),
      ]);
      for (const entry of entries) {
        const id = toolArrivalId(entry);
        if (id) arrivals.add(id);
      }
    }
    expect(arrivals.size).toBe(0);
    expect(toolArrivalId({ kind: "tool_group", groupId: "live", groupIds: ["live"], status: "running", tools: [] })).toBe("tool:live");
  });

  it("replays the persisted permission review verdict onto its tool call", () => {
    const entries = historyToEntries([
      { index: 0, role: "user", content: "규정 찾아줘" },
      historyMessage("assistant", 1, "", {
        toolCalls: [{ id: "t1", name: "internal_kb_query", input: { q: "규정" } }],
      }),
      historyMessage("tool_result", 2, "결과", {
        toolUseId: "t1",
        toolName: "internal_kb_query",
        permissionReview: {
          status: "auto_approved",
          verdictLevel: "low",
          reason: "read-only lookup",
        },
      }),
    ]);

    const review = entries.find((entry) => entry.kind === "permission_review");
    expect(review).toMatchObject({
      kind: "permission_review",
      status: "auto_approved",
      verdictLevel: "low",
      reason: "read-only lookup",
      toolUseId: "t1",
      toolName: "internal_kb_query",
    });
    const group = entries.find((entry) => entry.kind === "tool_group");
    expect(review?.kind === "permission_review" ? review.groupId : null).toBe(
      group?.kind === "tool_group" ? group.groupId : undefined,
    );
  });

  it("replays ask_user_question answers as a visible answer recap bubble", () => {
    const entries = historyToEntries([
      { index: 0, role: "user", content: "뉴스 정리해줘" },
      historyMessage("assistant", 1, "", {
        toolCalls: [
          {
            id: "ask-1",
            name: "ask_user_question",
            input: {
              questions: [
                {
                  question: "헤드라인 범위는요?",
                  summaryHint: "범위",
                  choices: ["국내", "국제", "IT/경제"],
                },
              ],
            },
          },
        ],
      }),
      historyMessage("tool_result", 2, JSON.stringify({ answers: [{ choice: "IT/경제" }] }), {
        toolUseId: "ask-1",
        toolName: "ask_user_question",
      }),
      { index: 3, role: "assistant", content: "IT/경제 기준으로 정리하겠습니다.",
      },
    ]);

    expect(entries.map((entry) => entry.kind)).toEqual(["user", "tool_group", "ask_user_answer", "assistant",
    ]);
    expect(entries[2]).toMatchObject({
      kind: "ask_user_answer",
      sourceToolUseId: "ask-1",
      rows: [{ label: "범위", value: "선택: IT/경제" }],
    });
  });

  describe("createdAt propagation", () => {
    it("propagates createdAt from SerializedHistoryMessage to assistant ChatEntry", () => {
      const ts = 1_700_000_000_000;
      const entries = historyToEntries([
        { index: 0, role: "user", content: "q", createdAt: ts },
        { index: 1, role: "assistant", content: "a", createdAt: ts + 500 },
      ]);
      const user = entries.find((e) => e.kind === "user");
      const assistant = entries.find((e) => e.kind === "assistant");
      expect(user?.kind === "user" ? user.createdAt : undefined).toBe(ts);
      expect(assistant?.kind === "assistant" ? assistant.createdAt : undefined,
      ).toBe(ts + 500);
    });

    it("leaves createdAt undefined for legacy messages without it", () => {
      const entries = historyToEntries([
        { index: 0, role: "user", content: "old q" },
        { index: 1, role: "assistant", content: "old a" },
      ]);
      const assistant = entries.find((e) => e.kind === "assistant");
      expect(assistant?.kind === "assistant" ? assistant.createdAt : undefined,
      ).toBeUndefined();
    });
  });

  describe("turnSummary reconstruction", () => {
    it("emits a turn_summary ChatEntry after assistant when meta.turnSummary present", () => {
      const entries = historyToEntries([
        { index: 0, role: "user", content: "q" },
        historyMessage("assistant", 1, "a", {
          createdAt: 1_700_000_000_000,
          turnSummary: {
            endedByEndTurn: true,
            turnDurationMs: 3500,
            toolCount: 1,
            cumulativeToolMs: 800,
            tokensIn: 1450,
            freshInputTokens: 1000,
            tokensOut: 250,
            cacheReadTokens: 200,
            vendorProvider: "claude",
            vendorModel: "claude-opus-4-6",
          },
        }),
      ]);
      const summary = entries.find((e) => e.kind === "turn_summary");
      expect(summary).toBeDefined();
      if (summary?.kind === "turn_summary") {
        expect(summary.endedByEndTurn).toBe(true);
        expect(summary.turnDurationMs).toBe(3500);
        expect(summary.tokensIn).toBe(1450);
        expect(summary.tokensOut).toBe(250);
        expect(summary.cacheReadTokens).toBe(200);
        expect(summary.vendorProvider).toBe("claude");
        expect(summary.vendorModel).toBe("claude-opus-4-6");
      }
    });

    it("replays normalized non-billable subscription usage without API pricing fields", () => {
      const entries = historyToEntries([
        { index: 0, role: "user", content: "q" },
        historyMessage("assistant", 1, "a", {
          turnSummary: {
            turnDurationMs: 100,
            toolCount: 0,
            cumulativeToolMs: 0,
            tokensIn: 900,
            freshInputTokens: 700,
            tokensOut: 50,
            subscriptionUsage: [{
              provider: "kimi-code",
              model: "default",
              source: "local-estimate",
              billable: false,
              inputTokens: 700,
              outputTokens: 50,
              totalTokens: 750,
            }],
          },
        }),
      ]);

      const summary = entries.find((entry) => entry.kind === "turn_summary");
      expect(summary).toMatchObject({
        kind: "turn_summary",
        subscriptionUsage: [{
          provider: "kimi-code",
          source: "local-estimate",
          billable: false,
          totalTokens: 750,
        }],
      });
      expect(summary?.kind === "turn_summary" ? summary.vendorProvider : undefined).toBeUndefined();
      expect(summary?.kind === "turn_summary" ? summary.usageByModel : undefined).toBeUndefined();
    });

    it("does NOT emit a turn_summary entry when meta.turnSummary is absent (legacy)", () => {
      const entries = historyToEntries([
        { index: 0, role: "user", content: "q" },
        { index: 1, role: "assistant", content: "a" },
      ]);
      expect(entries.find((e) => e.kind === "turn_summary")).toBeUndefined();
    });

    it("does not append a context_usage carrier when persisted turnSummary exists", () => {
      const entries = sessionHistoryToEntries({
        messages: [
          { index: 0, role: "user", content: "q" },
          historyMessage("assistant", 1, "a", {
            turnSummary: {
              turnDurationMs: 3500,
              toolCount: 1,
              cumulativeToolMs: 800,
              tokensIn: 1450,
              freshInputTokens: 1000,
              tokensOut: 250,
            },
          }),
        ],
      });

      expect(entries.filter((e) => e.kind === "turn_summary")).toHaveLength(1);
      expect(entries.find((e) => e.kind === "context_usage")).toBeUndefined();
    });

    it("reconstructs post-compact context_usage from checkpoint metadata before preserved turns", () => {
      const entries = historyToEntries([
        compactBoundary(),
        historyMessage("assistant", 1, "preserved answer"),
      ]);

      expect(entries[0]).toMatchObject({ kind: "checkpoint", compactNum: 1 });
      expect(entries[1]).toMatchObject({
        kind: "context_usage",
        tokensIn: 40_000,
        source: "compact-estimate",
      });
    });

    it("suppresses preserved pre-compact turn summaries after a checkpoint carrier", () => {
      const entries = historyToEntries([
        compactBoundary(),
        historyMessage("assistant", 1, "preserved answer", {
          createdAt: 1_000,
          turnSummary: {
            turnDurationMs: 1_000,
            toolCount: 0,
            cumulativeToolMs: 0,
            tokensIn: 120_000,
            freshInputTokens: 10_000,
            tokensOut: 100,
          },
        }),
      ]);

      expect(entries.filter((entry) => entry.kind === "context_usage"),
      ).toHaveLength(1);
      expect(entries.find((entry) => entry.kind === "turn_summary"),
      ).toBeUndefined();
    });

    it("keeps post-compact turn summaries newer than the checkpoint carrier", () => {
      const entries = historyToEntries([
        compactBoundary(),
        historyMessage("assistant", 1, "new answer", {
          createdAt: 3_000,
          turnSummary: {
            turnDurationMs: 1_000,
            toolCount: 0,
            cumulativeToolMs: 0,
            tokensIn: 45_000,
            freshInputTokens: 12_000,
            tokensOut: 100,
          },
        }),
      ]);

      expect(entries.find((entry) => entry.kind === "context_usage"),
      ).toMatchObject({
        tokensIn: 40_000,
      });
      expect(entries.find((entry) => entry.kind === "turn_summary"),
      ).toMatchObject({
        tokensIn: 45_000,
      });
    });
  });

  describe("checkpointMeta reconstruction", () => {
    it("emits a checkpoint ChatEntry when the user message carries meta.checkpointMeta", () => {
      const entries = historyToEntries([
        { index: 0, role: "user", content: "[compact stub]" },
        historyMessage("user", 1, "[Boundary marker]", {
          checkpointMeta: {
            removedMessages: 5,
            freedTokens: 1200,
            trigger: "auto-compact",
            summary: "summarized 5 messages",
          },
        }),
      ]);
      const checkpoint = entries.find((e) => e.kind === "checkpoint");
      expect(checkpoint).toBeDefined();
      if (checkpoint?.kind === "checkpoint") {
        expect(checkpoint.removedMessages).toBe(5);
        expect(checkpoint.freedTokens).toBe(1200);
        expect(checkpoint.trigger).toBe("auto-compact");
        expect(checkpoint.summary).toBe("summarized 5 messages");
      }
    });

    it("preserves content-truncated checkpoint status and archive path on replay", () => {
      const entries = historyToEntries([
        historyMessage("user", 0, "[compact #2: content truncated]", {
          checkpointMeta: {
            removedMessages: 4,
            freedTokens: 800,
            compactNum: 2,
            trigger: "manual",
            compactStatus: "content_truncated",
            truncatedDir: "/tmp/ave-truncated",
            contextTokensAfter: 7_000,
          },
        }),
      ]);
      expect(entries[0]).toMatchObject({
        kind: "checkpoint",
        compactNum: 2,
        compactStatus: "content_truncated",
        truncatedDir: "/tmp/ave-truncated",
      });
      expect(entries[1]).toMatchObject({
        kind: "context_usage",
        tokensIn: 7_000,
        source: "compact-estimate",
      });
    });

    it("renders a normal user bubble when checkpointMeta is absent (legacy boundary)", () => {
      const entries = historyToEntries([
        { index: 0, role: "user", content: "old boundary stub" },
      ]);
      expect(entries[0]?.kind).toBe("user");
      expect(entries.find((e) => e.kind === "checkpoint")).toBeUndefined();
    });
  });

  describe("sub-agent report replay", () => {
    it("rebuilds the sub-agent box from persisted provenance, matching the live frame", () => {
      const entries = historyToEntries([
        historyMessage("user", 0, "[Sub-Agent: Contract audit] (task child-1, message m-1)\nfound 3 issues", {
          subAgentReport: { title: "Contract audit" },
        }),
      ]);
      expect(entries[0]).toMatchObject({
        kind: "user",
        injectHint: "sub-agent",
        subAgentTitle: "Contract audit",
      });
    });

    it("leaves an ordinary user message unmarked", () => {
      const entries = historyToEntries([
        { index: 0, role: "user", content: "직접 쓴 메시지" },
      ]);
      expect(entries[0]).toMatchObject({ kind: "user" });
      expect((entries[0] as { injectHint?: string }).injectHint).toBeUndefined();
    });
  });
});

describe("host-injected rows after reload", () => {
  const reload = (meta: Record<string, unknown>, content = "host row") =>
    historyToEntries([serializeHistoryMessage({ role: "user", content, meta } as never, 0)])[0];

  it.each([
    { kind: "initial guidance", meta: { hostInjectionId: "g", withinTurn: true, hostInputKind: "guidance" },
      expected: { injectHint: "queue" } },
    { kind: "steering guidance", meta: { hostInjectionId: "g", withinTurn: true, steering: true, hostInputKind: "guidance" },
      expected: { steering: true } },
    { kind: "an agent's turn input", meta: { hostInjectionId: "a", hostInputKind: "agent-message" },
      expected: { origin: "agent-message" } },
    { kind: "a goal that goes on", meta: { hostInjectionId: "a", continuesGoal: true }, expected: { origin: "agent-message" } },
    { kind: "a sub-agent report",
      meta: { hostInjectionId: "r", withinTurn: true, hostInputKind: "guidance", subAgentReport: { title: "Auditor" } },
      expected: { injectHint: "sub-agent", subAgentTitle: "Auditor" } },
  ])("renders $kind like its live frame, never as a plain user bubble", ({ meta, expected }) => {
    expect(reload(meta)).toMatchObject({ kind: "user", ...expected });
    expect(reload(meta)).not.toHaveProperty("failedTurn");
    // The same row kept by a failed turn carries the failed mark.
    expect(reload({ ...meta, failedTurn: true })).toMatchObject({ kind: "user", ...expected, failedTurn: true });
  });

  it.each([
    { kind: "delivered", failedTurn: undefined },
    { kind: "kept by a failed turn", failedTurn: true },
  ])("hides $kind stop-hook feedback, as the live view does", ({ failedTurn }) => {
    const entries = historyToEntries([
      serializeHistoryMessage({ role: "user", content: "keep going", meta: {} } as never, 0),
      serializeHistoryMessage({ role: "user", content: "[Stop hook] tests still fail", meta: {
        hostInjectionId: "h", withinTurn: true, displayText: "tests still fail", hostInputKind: "stop-hook-feedback",
        ...(failedTurn ? { failedTurn } : {}),
      } } as never, 1),
    ]);
    expect(entries.filter((entry) => entry.kind === "user").map((entry) => entry.kind === "user" && entry.text)).toEqual(["keep going"]);
  });

  it("renders a host row without a recorded kind as before, unbadged", () => {
    const entry = reload({ hostInjectionId: "legacy", withinTurn: true }, "older host row");
    expect(entry).toMatchObject({ kind: "user", text: "older host row" });
    expect(entry).not.toHaveProperty("injectHint");
    expect(entry).not.toHaveProperty("origin");
  });

  it("leaves the user's own row unmarked", () => {
    const entry = reload({}, "my own words");
    expect(entry).toMatchObject({ kind: "user", text: "my own words" });
    for (const field of ["injectHint", "origin", "failedTurn", "steering"]) expect(entry).not.toHaveProperty(field);
  });
});

describe("staged prompt turn start: live and reloaded", () => {
  const card = (entries: ReturnType<typeof historyToEntries>) => entries.map((entry) => entry.kind === "imported_trigger"
    ? { kind: entry.kind, source: entry.source, prompt: entry.prompt, summary: entry.summary, toolCallCount: entry.toolCallCount }
    : entry);

  it.each([
    ["mcp-prompt-emitted", "mcp-prompt:docs"],
    ["plugin-prompt-emitted", "plugin-prompt:notes:summarize"],
    ["app-emitted", "app:invoices"],
    ["plugin-emitted", "overlay:notes"],
  ] as const)("a live %s turn start equals the entry a reload rebuilds", (origin, source) => {
    const envelope = formatStagedEnvelope(stagedOriginFor(origin), "Summarize the open files", source);
    const live = applyUserMessageFrame([], { origin, text: envelope, messageId: "row-1" });
    // What the host writes for the same turn (run-turn importedTrigger meta), and an older row recovered from its envelope.
    const reloaded = historyToEntries([historyMessage("user", 0, envelope, { messageId: "row-1", importedTrigger: {
      sessionId: "history-imported-s-1", source, prompt: envelope, summary: "Summarize the open files", toolCallCount: 0,
      importedAt: new Date(0).toISOString() } })]);
    const legacy = historyToEntries([historyMessage("user", 0, envelope)]);
    expect(live).toHaveLength(1);
    expect(card(live)).toEqual(card(reloaded));
    expect(card(live)).toEqual(card(legacy));
  });

  it("an app message delivered during a turn is the app's card, live and after a reload", () => {
    const envelope = formatStagedEnvelope(stagedOriginFor("app-emitted"), "Review the selected item", "app:invoices");
    const live = applyTranscriptFrame([], { type: "guidance_injected", text: envelope, messageId: "row-1" });
    const reloaded = historyToEntries([historyMessage("user", 0, `[Additional input while in progress]\n${envelope}`,
      { messageId: "row-1", hostInput: "guidance", displayText: envelope })]);
    expect(live).toMatchObject([{ kind: "imported_trigger", source: "app:invoices", summary: "Review the selected item", messageId: "row-1" }]);
    expect(card(live)).toEqual(card(reloaded));
  });

  it("adds no card for a prompt frame whose envelope does not match its origin", () => {
    const envelope = formatStagedEnvelope(stagedOriginFor("mcp-prompt-emitted"), "x", "mcp-prompt:docs");
    expect(applyUserMessageFrame([], { origin: "plugin-prompt-emitted", text: envelope, messageId: "row-1" })).toEqual([]);
  });
});

describe("staged prompt turn start: a Continue replays the trailing row", () => {
  const envelope = formatStagedEnvelope(stagedOriginFor("mcp-prompt-emitted"), "Summarize the open files", "mcp-prompt:docs");
  const frame = { origin: "mcp-prompt-emitted", text: envelope, messageId: "replayed-row" };
  const cards = (entries: ReturnType<typeof historyToEntries>) => entries.filter((entry) => entry.kind === "imported_trigger");

  it("names the restored card instead of drawing a second one, before or after the continue's status", () => {
    const restored = historyToEntries([historyMessage("user", 0, "earlier"), historyMessage("assistant", 1, "answer"),
      { ...historyMessage("user", 2, envelope), messageId: "old" }]);
    const accepted = { ...frame, replayState: "accepted" as const, replacesMessageId: "old" };
    expect(cards(applyUserMessageFrame(restored, frame))).toHaveLength(2);
    expect(cards(applyUserMessageFrame(restored, accepted))).toMatchObject([{ messageId: "replayed-row" }]);
    const withStatus = [...restored, { kind: "assistant" as const, text: "Continuing", streaming: true }];
    expect(cards(applyUserMessageFrame(withStatus, accepted))).toMatchObject([{ messageId: "replayed-row" }]);
  });

  it("draws a new card when the same prompt runs again after an answered turn", () => {
    const answered = historyToEntries([historyMessage("user", 0, envelope), historyMessage("assistant", 1, "answer")]);
    expect(cards(applyUserMessageFrame(answered, frame))).toHaveLength(2);
  });
});

describe("historyToEntries tool-row replay edge cases", () => {
  it("coalesces adjacent tool rounds and splits the tail group when a sibling reuses an id", () => {
    const entries = historyToEntries([
      historyMessage("user", 0, "run"),
      historyMessage("assistant", 1, "", { toolCalls: [{ id: "same", name: "first", input: {} }] }),
      historyMessage("assistant", 2, "", {
        toolCalls: [
          { id: "other", name: "second", input: {} },
          { id: "same", name: "third", input: {} },
        ],
      }),
      historyMessage("tool_result", 3, "res-second", { toolUseId: "other", toolName: "second" }),
      historyMessage("tool_result", 4, "res-third", { toolUseId: "same", toolName: "third" }),
    ]);

    expect(entries).toMatchObject([
      { kind: "user", text: "run" },
      { kind: "tool_group", groupId: "hist-tools-1", status: "running", tools: [{ toolUseId: "same", name: "first", status: "running" }] },
      {
        kind: "tool_group",
        groupId: "hist-tools-2",
        status: "done",
        tools: [
          { toolUseId: "other", name: "second", status: "done", result: "res-second" },
          { toolUseId: "same", name: "third", status: "done", result: "res-third" },
        ],
      },
    ]);
  });

  it("updates earlier non-tail groups and deduplicates ask_user_question answers", () => {
    const entries = historyToEntries([
      historyMessage("assistant", 1, "", { toolCalls: [{ id: "early", name: "slow_op", input: {} }] }),
      historyMessage("user", 2, "follow-up"),
      historyMessage("assistant", 3, "", {
        toolCalls: [{ id: "ask-dup", name: "ask_user_question", input: { questions: [{ summaryHint: "Pick", choices: ["A", "B"] }] } }],
      }),
      historyMessage("tool_result", 4, JSON.stringify({ answers: [{ choice: "A" }] }), { toolUseId: "ask-dup", toolName: "ask_user_question" }),
      historyMessage("tool_result", 5, JSON.stringify({ answers: [{ choice: "B" }] }), { toolUseId: "ask-dup", toolName: "ask_user_question" }),
      historyMessage("tool_result", 6, "early-ok", { toolUseId: "early", toolName: "slow_op" }),
    ]);

    expect(entries[0]).toMatchObject({ groupId: "hist-tools-1", status: "done", tools: [{ toolUseId: "early", status: "done", result: "early-ok" }] });
    expect(entries.filter((e) => e.kind === "ask_user_answer")).toHaveLength(1);
    expect(entries.find((e) => e.kind === "ask_user_answer")).toMatchObject({
      sourceToolUseId: "ask-dup",
      rows: [{ label: "Pick", value: "선택: A" }],
    });
  });

  it("keeps overlapping duplicate toolUseIds separate and marks their permission review ambiguous", () => {
    const entries = historyToEntries([
      historyMessage("assistant", 1, "", { toolCalls: [{ id: "dup", name: "read_file", input: { n: 1 } }] }),
      historyMessage("assistant", 2, "", { toolCalls: [{ id: "dup", name: "read_file", input: { n: 2 } }] }),
      historyMessage("tool_result", 3, "first-out", { toolUseId: "dup", toolName: "read_file", permissionReview: { status: "reviewing", reason: "first" } }),
      historyMessage("tool_result", 4, "second-out", { toolUseId: "dup", toolName: "read_file", permissionReview: { status: "auto_approved", reason: "second" } }),
    ]);

    expect(entries.filter((e) => e.kind === "tool_group")).toHaveLength(2);
    expect(entries.filter((e) => e.kind === "permission_review")).toMatchObject([
      { groupId: "", toolUseId: "dup", status: "auto_approved", reason: "second" },
    ]);
  });
});
