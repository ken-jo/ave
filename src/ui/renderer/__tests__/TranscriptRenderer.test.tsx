/** Render with only required props to verify optional interaction clusters have safe defaults. */
import { getLocale, setLocale, t as translate } from "../../../i18n/runtime.js";
import "../../../../test/renderer/setup.js";
import { describe, it, expect, onTestFinished, vi } from "vitest";
import { deferred, withTz, userEntry } from "../../../__tests__/test-helpers.js";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import type React from "react";
import { TooltipProvider } from "../../../components/ui/tooltip.js";
import { TranscriptWithView as TranscriptRenderer } from "../../../__tests__/support/transcript-renderer.js";
import type { TurnSummary } from "../components/TranscriptRenderer.js";
import { appendUserEntry, applyReasoningDelta, applyToolStart, applyUserMessageFrame, commitAssistantRound, type ChatEntry } from "../../../lib/chat-stream-state.js";
import * as browserControl from "../preview/agent-browser-bridge.js";
import type { ScheduleRunRecord } from "../../../shared/routines-types.js";
import { TEST_IDS } from "../../../shared/test-ids.js";
import { formatFileMentionReference } from "../../../shared/file-mention-reference.js";
import { serializeHistoryMessage } from "../../../shared/chat-history.js";
import { useStarred, type StarredItem } from "../hooks/use-starred.js";
import type { AveApi } from "../types.js";
import { historyToEntries } from "../utils/history.js";
import { indexTurnSummaries } from "../utils/index-turn-summaries.js";
import * as sentMessage from "../utils/sent-message.js";

// Radix Tooltip (used by WorkGroup / TurnActionBar primitives) requires a provider in the tree — the real app mounts it in
// App.tsx. Wrap the isolated core the same way so these unit renders mirror production context.
const renderCore = (ui: React.ReactElement) =>
  render(<TooltipProvider>{ui}</TooltipProvider>);

const assistant = (
  text: string,
  extra: Partial<Extract<ChatEntry, { kind: "assistant" }>> = {},
): ChatEntry => ({ kind: "assistant", text, ...extra });
const toolGroup = (toolUseId = "t1"): ChatEntry => ({
  kind: "tool_group",
  groupId: "g",
  groupIds: ["g"],
  status: "done",
  tools: [{ toolUseId, name: "x", displayOrder: 0, status: "done" }],
});

// Korean labels — the jsdom vitest project pins the runtime locale to ko.
const RETRY_TITLE = "다시 시도 (깊이: high)";
const EDIT_TITLE = "편집"; // chatView.editButtonTitle
const RETURN_HERE_TITLE = "여기로 되돌아가기"; // chatView.returnHereButtonTitle

it("updates the expanded work message after replacing equal-length text with a matching fingerprint", () => {
  const prompt = userEntry("plan");
  const group = toolGroup();
  const answer = assistant("finished");
  const show = (text: string) => (
    <TooltipProvider>
      <TranscriptRenderer entries={[prompt, assistant(text, { phase: "work" }), group, answer]}
        streaming={false} currentSessionId="s" processingDisplayLevel="full" workGroupsForceOpen />
    </TooltipProvider>
  );
  const view = render(show("02z777m"));
  expect(view.getByText("02z777m")).toBeVisible();
  view.rerender(show("0muarvc"));
  expect(view.getByText("0muarvc")).toBeVisible();
  expect(view.queryByText("02z777m")).toBeNull();
});

it("updates notices independently of cached messages and keeps actions current across streaming", () => {
  const controls = vi.spyOn(sentMessage, "sentMessageControls");
  onTestFinished(() => controls.mockRestore());
  const entries: ChatEntry[] = [
    { kind: "user", text: "First", messageId: "a" }, assistant("Answer"),
    { kind: "user", text: "Next", messageId: "b" },
  ];
  const fork = vi.fn();
  const latestFork = vi.fn();
  const show = (id: string | undefined, onFork: () => void, streaming = false) => (
    <TooltipProvider>
      <TranscriptRenderer entries={entries} streaming={streaming} currentSessionId="s"
        actions={{ onFork, onReturnHere: vi.fn(), onRetryEffort: vi.fn() }}
        renderAfterUserMessage={id ? key => key === id ? <span>Notice {key}</span> : null : undefined} />
    </TooltipProvider>
  );
  const view = render(show("a", fork));
  expect(view.getByText("Notice a")).toBeVisible();
  const button = view.getAllByTitle(translate("chatView.forkButtonTitle"))[0];
  button.focus();
  controls.mockClear();
  view.rerender(show("b", latestFork));
  expect(view.queryByText("Notice a")).toBeNull();
  expect(view.getByText("Notice b")).toBeVisible();
  expect(controls).not.toHaveBeenCalled();
  expect(button).toHaveFocus();
  fireEvent.click(button);
  expect(latestFork).toHaveBeenCalledWith(0);
  expect(fork).not.toHaveBeenCalled();

  // Keep the same history and notice capability when the next turn starts and finishes.
  const retry = translate("turnActionBar.retryButton");
  const rewindButton = view.getAllByTitle(RETURN_HERE_TITLE)[0];
  expect(view.getByTitle(retry)).toBeVisible();
  view.rerender(show("b", latestFork, true));
  expect(view.queryByTitle(retry)).toBeNull();
  expect(rewindButton).toBeDisabled();
  view.rerender(show("b", latestFork));
  expect(view.getByTitle(retry)).toBeVisible();
  expect(rewindButton).toBeEnabled();
  expect(controls.mock.calls.map(([, text]) => text)).toEqual(["Next", "Next"]);
  expect(button).toHaveFocus();

  view.rerender(show(undefined, latestFork, true));
  expect(view.queryByText("Notice b")).toBeNull();
  const rewind = view.getAllByTitle(RETURN_HERE_TITLE)[0];
  expect(rewind).toBeDisabled();
  expect(rewind).toHaveAttribute("aria-haspopup", "dialog");
  view.rerender(show("a", latestFork));
  expect(view.getByText("Notice a")).toBeVisible();
  expect(rewind).toBeEnabled();
});

const completedTurnSummary = (): Map<number, TurnSummary> => new Map([[
  0,
  {
    endedByEndTurn: true,
    turnDurationMs: 250,
    toolCount: 0,
    cumulativeToolMs: 0,
    tokensIn: 120,
    freshInputTokens: 100,
    tokensOut: 20,
  },
]]);

describe("transcript file locations", () => {
  const reference = { path: "src/example.ts", startLine: 3, endLine: 5, turnId: "source-turn", hunkId: "change" };
  const text = `Please inspect ${formatFileMentionReference(1, reference)} next.`;

  const show = (entries: ChatEntry[]) => <TooltipProvider>
    <TranscriptRenderer entries={entries} streaming currentSessionId="s1" onPreviewTarget={vi.fn()} />
  </TooltipProvider>;
  const pending = appendUserEntry([], text);
  const saved = applyUserMessageFrame(pending, { text, messageId: "saved" });
  const earlier = [userEntry("Earlier"), assistant("Reply")];
  const append = (rows: ChatEntry[], copy = rows) => [...rows, assistant("Reply"), ...structuredClone(copy)];

  it.each([
    { change: "acknowledgement", before: pending, steps: [saved] },
    { change: "pending append", before: pending, steps: [append(pending)] },
    { change: "saved append", before: saved, steps: [append(saved)] },
    { change: "acknowledgement and pending append", before: pending, steps: [append(saved, pending)] },
    { change: "acknowledgement and prepend", before: pending,
      steps: [[...earlier, ...saved], [...earlier, ...append(structuredClone(saved))]] },
  ])("keeps the same focused file location through $change", ({ before, steps }) => {
    const view = render(show(before));
    const location = { name: "src/example.ts:3-5" };
    const first = view.getByRole("button", location);
    first.focus();
    for (const rows of steps) {
      view.rerender(show(rows));
      const locations = view.getAllByRole("button", location);
      expect(locations).toHaveLength(rows.filter(row => row.kind === "user" && row.text === text).length);
      expect(locations[0]).toBe(first);
      expect(first).toHaveFocus();
    }
  });

  it("keeps the original bubble when a cloned prompt and a fingerprint collision arrive together", () => {
    const row = { kind: "user", text: "02z777m", createdAt: 10, awaitingHostId: true } as const;
    const view = render(show([row]));
    const original = view.getByTestId("user-message-bubble");
    view.rerender(show([{ ...row }, { ...row, text: "0muarvc" }]));
    expect(view.getAllByTestId("user-message-bubble")[0]).toBe(original);
  });

  it("opens a persisted location through the preview callback after reload", () => {
    const onPreviewTarget = vi.fn();
    const view = renderCore(<TranscriptRenderer entries={[userEntry(text)]} streaming={false} currentSessionId="s1" onPreviewTarget={onPreviewTarget} />);
    fireEvent.click(view.getByRole("button", { name: "src/example.ts:3-5" }));
    expect(onPreviewTarget).toHaveBeenCalledWith(expect.objectContaining({
      kind: "file", path: reference.path, startLine: 3, endLine: 5, sourceTurnId: "source-turn",
    }));
    expect(view.getByTestId("user-message-bubble").textContent).toContain("Please inspect src/example.ts:3-5 next.");
  });

  it("retains search highlights around locations and on their visible labels", () => {
    const view = renderCore(<TranscriptRenderer entries={[userEntry(text)]} streaming={false} currentSessionId="s1"
      onPreviewTarget={vi.fn()} search={{ searchOpen: true, searchMatches: [0], searchMatchSet: new Set([0]), searchIdx: 0, searchHighlight: "src" }} />);
    expect(view.getByRole("button", { name: "src/example.ts:3-5" }).querySelector("mark")).toBeTruthy();
  });

  it("leaves ordinary and malformed markers as plain text", () => {
    const plain = "inspect [File #1] [File #2 — path: invalid]";
    const view = renderCore(<TranscriptRenderer entries={[userEntry(plain)]} streaming={false} currentSessionId="s1" onPreviewTarget={vi.fn()} />);
    expect(view.getByTestId("user-message-bubble").textContent).toContain(plain);
    expect(view.queryByRole("button", { name: "invalid" })).toBeNull();
  });
});

describe("TranscriptRenderer — minimal (required-only) contract", () => {
  const minimal = [userEntry("q"), assistant("a")];

  it("renders without crashing when only entries/streaming/currentSessionId are passed", () => {
    const { container } = renderCore(
      <TranscriptRenderer entries={minimal} streaming={false} currentSessionId="s1" />,
    );
    expect(container.textContent).toContain("q");
    expect(container.textContent).toContain("a");
  });

  it("omits edit / fork / star hover actions when the action clusters are absent", () => {
    const { queryByTitle } = renderCore(
      <TranscriptRenderer entries={minimal} streaming={false} currentSessionId="s1" />,
    );
    // The user-bubble hover actions (edit) are gated on callback presence.
    expect(queryByTitle(EDIT_TITLE)).toBeNull();
  });

  it("omits the TurnActionBar retry footer button when actions cluster is absent", () => {
    const { queryByTitle } = renderCore(
      <TranscriptRenderer entries={minimal} streaming={false} currentSessionId="s1" />,
    );
    expect(queryByTitle(RETRY_TITLE)).toBeNull();
  });

  it("still collapses mid-turn work into a WorkGroup", () => {
    const entries = [userEntry("q"), toolGroup(), assistant("done")];
    const { getAllByTestId } = renderCore(
      <TranscriptRenderer entries={entries} streaming={false} currentSessionId="s1" />,
    );
    // The intermediate tool_group collapses into exactly one work-group; the final assistant renders outside it. This is the
    // heart of the unified render and must survive extraction unchanged.
    expect(getAllByTestId("work-group").length).toBe(1);
  });

  it("keeps a clean final answer's completion label when invisible metadata precedes it", () => {
    const { getByTestId, getByText } = renderCore(
      <TranscriptRenderer
        entries={[
          userEntry("q"),
          toolGroup(),
          { kind: "context_usage", tokensIn: 120, source: "compact-estimate" },
          assistant("final answer"),
        ]}
        streaming={false}
        currentSessionId="s1"
      />,
    );

    expect(getByTestId("work-group").textContent).toContain("작업 완료");
    expect(getByText("final answer")).toBeTruthy();
  });

  it("keeps one live thinking status, then folds non-final work under the completed-turn summary", () => {
    const thought = "답변 전에 필요한 정보를 확인합니다.";
    const liveEntries: ChatEntry[] = [
      userEntry("q"),
      { kind: "reasoning", text: thought, streaming: true },
    ];
    const view = renderCore(
      <TranscriptRenderer entries={liveEntries} streaming currentSessionId="s1" />,
    );

    const liveGroup = view.getByTestId("work-group");
    expect(liveGroup.textContent).toContain("생각 중...");
    expect(liveGroup.textContent).not.toContain(thought);
    expect(view.getAllByText("생각 중...")).toHaveLength(1);

    const summary = completedTurnSummary();
    const completed = summary.get(0);
    if (!completed) throw new Error("test turn summary missing");
    completed.turnDurationMs = 72_000;
    const completedEntries: ChatEntry[] = [
      userEntry("q"),
      { kind: "reasoning", text: thought },
      toolGroup("completed-tool"),
      assistant("final answer"),
    ];
    view.rerender(
      <TooltipProvider>
        <TranscriptRenderer
          entries={completedEntries}
          streaming={false}
          currentSessionId="s1"
          turnSummaryByTurnStart={summary}
        />
      </TooltipProvider>,
    );

    const completedGroup = view.getByTestId("work-group");
    expect(completedGroup.textContent).toContain("작업 완료 1분 12초");
    expect(completedGroup.textContent).not.toContain(thought);
    expect(view.getByText("final answer")).toBeTruthy();

    fireEvent.click(completedGroup.querySelector("button")!);
    expect(completedGroup.textContent).toContain("생각 완료");
    expect(completedGroup.textContent).toContain("x");
    const reasoningButton = Array.from(completedGroup.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("생각 완료"),
    );
    expect(reasoningButton).toBeTruthy();
    fireEvent.click(reasoningButton!);
    expect(completedGroup.textContent).toContain(thought);
  });

  it("uses the WorkGroup header for a provider-status placeholder", () => {
    const status = "생각 중... 모델 응답을 다시 기다리는 중입니다. (2/5)";
    const { getByTestId, queryByTestId } = renderCore(
      <TranscriptRenderer
        entries={[
          userEntry("q"),
          { kind: "assistant", text: status, streaming: true, phase: "status" },
        ]}
        streaming
        currentSessionId="s1"
      />,
    );

    expect(getByTestId("work-group").textContent).toContain(status);
    expect(queryByTestId("assistant-message-body")).toBeNull();
  });

  it("folds a reasoning-only turn after its authoritative summary arrives", () => {
    const thought = "결과를 확인합니다.";
    const summary = completedTurnSummary();
    const current = summary.get(0);
    if (!current) throw new Error("test turn summary missing");
    current.turnDurationMs = 0;

    const { getByTestId } = renderCore(
      <TranscriptRenderer
        entries={[
          userEntry("q"),
          { kind: "reasoning", text: thought },
          {
            kind: "turn_summary",
            endedByEndTurn: true,
            turnDurationMs: 0,
            toolCount: 0,
            cumulativeToolMs: 0,
            tokensIn: 120,
            freshInputTokens: 100,
            tokensOut: 20,
          },
        ]}
        streaming={false}
        currentSessionId="s1"
        turnSummaryByTurnStart={summary}
      />,
    );

    const group = getByTestId("work-group");
    expect(group.textContent).toContain("작업 완료 0초");
    expect(group.textContent).not.toContain(thought);
  });

  const terminalStates: Array<[string, Partial<Extract<ChatEntry, { kind: "assistant" }>>]> = [
    ["ordinary error", { terminalError: true }],
    ["stream error", { systemNotice: "stream-error" as const }],
    ["interrupted turn", { interrupted: true }],
  ];

  it.each(terminalStates)("does not call a settled %s work group complete", (_case, terminalState) => {
    const { getByTestId } = renderCore(
      <TranscriptRenderer
        entries={[userEntry("q"), toolGroup(), assistant("terminal state", terminalState)]}
        streaming={false}
        currentSessionId="s1"
      />,
    );

    expect(getByTestId("work-group").textContent).not.toContain("작업 완료");
  });

  it("does not call an input-required summary completed work", () => {
    const { getByTestId } = renderCore(
      <TranscriptRenderer
        entries={[
          userEntry("q"),
          { kind: "reasoning", text: "추가 정보를 기다립니다." },
          assistant("질문을 보냈습니다.", { phase: "work" }),
          {
            kind: "turn_summary",
            turnDurationMs: 1250,
            toolCount: 1,
            cumulativeToolMs: 400,
            tokensIn: 120,
            freshInputTokens: 100,
            tokensOut: 20,
          },
        ]}
        streaming={false}
        currentSessionId="s1"
      />,
    );

    expect(getByTestId("work-group").textContent).not.toContain("작업 완료");
  });

  it("reads each work group's duration from its own turn's carried summary", () => {
    const summary = (seconds: number): ChatEntry => ({
      kind: "turn_summary",
      endedByEndTurn: true,
      turnDurationMs: seconds * 1000,
      toolCount: 1,
      cumulativeToolMs: 10,
      tokensIn: 1,
      freshInputTokens: 1,
      tokensOut: 1,
    });
    const { getAllByTestId } = renderCore(
      <TranscriptRenderer
        entries={[
          userEntry("q1"), toolGroup("a"), summary(7), assistant("done1"),
          userEntry("q2"), toolGroup("b"), summary(3), assistant("done2"),
          userEntry("q3"), toolGroup("c"), assistant("done3"),
        ]}
        streaming={false}
        currentSessionId="s1"
      />,
    );
    const groups = getAllByTestId("work-group").map((g) => g.textContent ?? "");
    expect(groups).toHaveLength(3);
    expect(groups[0]).toContain("7.0");
    expect(groups[1]).toContain("3.0");
    // The third turn carries no summary: it must not borrow the second's.
    expect(groups[2]).not.toContain("3.0");
  });

  it("can force historical WorkGroups open for read-only companion surfaces", () => {
    const entries = [userEntry("q"), toolGroup("forced-tool"), assistant("done")];
    const { getByTestId } = renderCore(
      <TranscriptRenderer
        entries={entries}
        streaming={false}
        currentSessionId="s1"
        workGroupsForceOpen
      />,
    );
    expect(getByTestId("work-group").textContent).toContain("x");
  });

  it("shows the missing-route reason for a label-only transcript summary", () => {
    const summary = completedTurnSummary();
    const current = summary.get(0);
    if (!current) throw new Error("test turn summary missing");
    current.vendorProvider = "openai";
    current.vendorModel = "gpt-5.4";

    const { getByTestId } = renderCore(
      <TranscriptRenderer
        entries={[userEntry("q"), assistant("a")]}
        streaming={false}
        currentSessionId="s1"
        turnSummaryByTurnStart={summary}
      />,
    );

    const badge = getByTestId("token-cost-badge");
    expect(badge).toHaveAttribute("aria-disabled", "true");
    expect(badge).toHaveAttribute("aria-description", "이 요청에 사용된 경로가 기록되지 않았습니다.");
    expect(badge).not.toHaveTextContent("$");
  });

  it.each([
    { vendor: "openai", cacheRead: 0, shown: "$0.0020" },
    // 1,000 fresh at $2 plus 500 cached at $1 per million, for both ways vendors count cache.
    { vendor: "openai", cacheRead: 500, shown: "$0.0025" },
    { vendor: "claude", cacheRead: 500, shown: "$0.0025" },
  ] as const)("prices a historical $vendor turn recorded without request segments from its own price snapshot (cache $cacheRead)", ({ vendor, cacheRead, shown }) => {
    const turn = (pricing: unknown) => historyToEntries([
      serializeHistoryMessage({ role: "user", content: "q" }, 0),
      serializeHistoryMessage({
        role: "assistant", content: "a",
        meta: { turnSummary: {
          endedByEndTurn: true, turnDurationMs: 100, toolCount: 0, cumulativeToolMs: 0,
          tokensIn: 1_000, freshInputTokens: 1_000, tokensOut: 0,
          ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
          vendorProvider: vendor, vendorModel: "fixture-model",
          ...(pricing === undefined ? {} : { modelSettings: {
            modelCatalogSha256: "fixture",
            contextWindow: { tokens: 128_000, source: "fallback" },
            output: { requested: 32_000, requestedSource: "host-default", effective: 32_000, effectiveSource: "host-default" },
            pricing,
          } }),
        } as never },
      }, 1),
    ]);
    const badgeFor = (entries: ReturnType<typeof historyToEntries>) => {
      const summary = entries.find((entry) => entry.kind === "turn_summary");
      if (!summary) throw new Error("Historical turn summary missing");
      const view = renderCore(
        <TranscriptRenderer entries={entries} streaming={false} currentSessionId="s1"
          turnSummaryByTurnStart={new Map([[0, summary]])} />,
      );
      return { badge: view.getByTestId("token-cost-badge"), unmount: view.unmount };
    };
    const priced = badgeFor(turn({ source: "user", rates: { inputPer1M: 2, outputPer1M: 0, cacheReadPer1M: 1 } }));
    expect(priced.badge).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(priced.badge);
    expect(priced.badge).toHaveTextContent(shown);
    priced.unmount();
    // A label with no recorded price stays unknown, and a recorded unknown keeps its reason.
    const labelOnly = badgeFor(turn(undefined));
    expect(labelOnly.badge).toHaveAttribute("aria-disabled", "true");
    labelOnly.unmount();
    const unknown = badgeFor(turn({ source: "unknown", reason: "endpoint-price-unavailable" }));
    expect(unknown.badge).toHaveAttribute("aria-disabled", "true");
    expect(unknown.badge).toHaveAttribute("aria-description", translate("pricing.endpointPriceUnavailable"));
  });

  it("reuses the recorded primary price for a matching historical segment", () => {
    const entries = historyToEntries([
      serializeHistoryMessage({ role: "user", content: "q" }, 0),
      serializeHistoryMessage({
        role: "assistant", content: "a",
        meta: { turnSummary: {
          endedByEndTurn: true, turnDurationMs: 100, toolCount: 0, cumulativeToolMs: 0,
          tokensIn: 1_000, freshInputTokens: 1_000, tokensOut: 0,
          vendorProvider: "openai", vendorModel: "gpt-5.4",
          modelSettings: {
            modelCatalogSha256: "fixture",
            contextWindow: { tokens: 128_000, source: "fallback" },
            output: { requested: 32_000, requestedSource: "host-default", effective: 32_000, effectiveSource: "host-default" },
            pricing: { source: "user", rates: { inputPer1M: 2, outputPer1M: 0 } },
          },
          usageByModel: [{
            vendorProvider: "openai", vendorModel: "gpt-5.4", tokenUsage: { inputTokens: 1_000, outputTokens: 0 },
          }],
        } },
      }, 1),
    ]);
    const summary = entries.find((entry) => entry.kind === "turn_summary");
    if (!summary) throw new Error("Historical turn summary missing");
    const { getByTestId } = renderCore(
      <TranscriptRenderer entries={entries} streaming={false} currentSessionId="s1"
        turnSummaryByTurnStart={new Map([[0, summary]])} />,
    );
    const badge = getByTestId("token-cost-badge");
    expect(badge).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(badge);
    expect(badge).toHaveTextContent("$0.0020");
  });

  it("hides token and cost estimates when the active runtime has no verified usage contract", () => {
    const { queryByTestId } = renderCore(
      <TranscriptRenderer
        entries={[userEntry("q"), assistant("a")]}
        streaming={false}
        currentSessionId="s1"
        turnSummaryByTurnStart={completedTurnSummary()}
        showTokenCostBadge={false}
      />,
    );
    expect(queryByTestId(TEST_IDS.tokenCostBadge)).toBeNull();
  });

  it("keeps non-billable subscription telemetry visible when API pricing is gated off", () => {
    const summary = completedTurnSummary();
    const current = summary.get(0);
    if (!current) throw new Error("test turn summary missing");
    current.subscriptionUsage = [{
      provider: "codex",
      model: "gpt-5.4",
      source: "provider-reported",
      billable: false,
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
    }];

    const { getByTestId } = renderCore(
      <TranscriptRenderer
        entries={[userEntry("q"), assistant("a")]}
        streaming={false}
        currentSessionId="s1"
        turnSummaryByTurnStart={summary}
        showTokenCostBadge={false}
      />,
    );
    expect(getByTestId(TEST_IDS.tokenCostBadge).getAttribute("data-usage-kind")).toBe("subscription");
  });

  it("continues to show token and cost estimates by default for runtimes with a usage contract", () => {
    const { getByTestId } = renderCore(
      <TranscriptRenderer entries={[userEntry("q"), assistant("a")]} streaming={false} currentSessionId="s1" turnSummaryByTurnStart={completedTurnSummary()} />,
    );
    expect(getByTestId(TEST_IDS.tokenCostBadge)).toBeTruthy();
  });
});

describe("TranscriptRenderer — processing detail", () => {
  const processingEntries: ChatEntry[] = [
    userEntry("question"),
    { kind: "reasoning", text: "private reasoning", streaming: false },
    assistant("intermediate narration", { phase: "work" }),
    toolGroup("matrix-tool"),
    assistant("final answer", { phase: "final" }),
  ];

  for (const [level, showsReasoning, showsIntermediate] of [
    ["tools", false, false],
    ["reasoning", true, false],
    ["full", true, true],
  ] as const) {
    it(`${level} renders the exact work-item matrix`, () => {
      const { container, getByTestId } = renderCore(
        <TranscriptRenderer
          entries={processingEntries}
          streaming={false}
          currentSessionId={`matrix-${level}`}
          processingDisplayLevel={level}
          workGroupsForceOpen
        />,
      );

      const workGroup = getByTestId("work-group");
      expect(workGroup.textContent).toContain("x");
      expect(workGroup.textContent?.includes("생각 완료")).toBe(showsReasoning);
      expect(workGroup.textContent?.includes("intermediate narration")).toBe(showsIntermediate);
      expect(container.textContent).toContain("final answer");
    });
  }

  it("opens only the completed work group containing the current reasoning search match", () => {
    const entries: ChatEntry[] = [
      userEntry("first question"),
      { kind: "reasoning", text: "first reasoning", streaming: false },
      assistant("first final", { phase: "final" }),
      userEntry("second question"),
      { kind: "reasoning", text: "second reasoning", streaming: false },
      assistant("second final", { phase: "final" }),
    ];
    const { container } = renderCore(
      <TranscriptRenderer
        entries={entries}
        streaming={false}
        currentSessionId="grouped-reasoning-search"
        processingDisplayLevel="reasoning"
        search={{
          searchOpen: true,
          searchMatches: [1],
          searchMatchSet: new Set([1]),
          searchIdx: 0,
          searchHighlight: "reasoning",
        }}
      />,
    );

    const target = container.querySelector<HTMLElement>('[data-chat-entry-index="1"]');
    expect(target).toBeTruthy();
    expect(target?.className).toContain("from-primary/(--opacity-light)");
    expect(container.querySelector('[data-chat-entry-index="4"]')).toBeNull();
  });

  it("moves the current search ring between reasoning entries in the same work group", () => {
    const entries: ChatEntry[] = [
      userEntry("question"),
      { kind: "reasoning", text: "first reasoning", streaming: false },
      { kind: "reasoning", text: "second reasoning", streaming: false },
      assistant("final", { phase: "final" }),
    ];
    const renderWithSearchIndex = (searchIdx: number) => (
      <TooltipProvider>
        <TranscriptRenderer
          entries={entries}
          streaming={false}
          currentSessionId="same-group-reasoning-search"
          processingDisplayLevel="reasoning"
          search={{
            searchOpen: true,
            searchMatches: [1, 2],
            searchMatchSet: new Set([1, 2]),
            searchIdx,
            searchHighlight: "reasoning",
          }}
        />
      </TooltipProvider>
    );
    const { container, rerender } = render(renderWithSearchIndex(0));

    const first = container.querySelector<HTMLElement>('[data-chat-entry-index="1"]');
    const second = container.querySelector<HTMLElement>('[data-chat-entry-index="2"]');
    expect(first?.className).toContain("from-primary/(--opacity-light)");
    expect(second?.className).toContain("from-primary/(--opacity-subtle)");

    rerender(renderWithSearchIndex(1));

    const updatedFirst = container.querySelector<HTMLElement>('[data-chat-entry-index="1"]');
    const updatedSecond = container.querySelector<HTMLElement>('[data-chat-entry-index="2"]');
    expect(updatedFirst?.className).toContain("from-primary/(--opacity-subtle)");
    expect(updatedFirst?.className).not.toContain("from-primary/(--opacity-light)");
    expect(updatedSecond?.className).toContain("from-primary/(--opacity-light)");
  });

  it.each(["reasoning", "full"] as const)(
    "exposes standalone reasoning for navigation at %s detail",
    (processingDisplayLevel) => {
      const { container } = renderCore(
        <TranscriptRenderer
          entries={[
            { kind: "reasoning", text: "standalone reasoning", streaming: true },
          ]}
          streaming
          currentSessionId={`standalone-reasoning-${processingDisplayLevel}`}
          processingDisplayLevel={processingDisplayLevel}
          search={{
            searchOpen: true,
            searchMatches: [0],
            searchMatchSet: new Set([0]),
            searchIdx: 0,
            searchHighlight: "reasoning",
          }}
        />,
      );

      const target = container.querySelector<HTMLElement>('[data-chat-entry-index="0"]');
      expect(target).toBeTruthy();
      expect(target?.className).toContain("from-primary/(--opacity-light)");
    },
  );

  it("treats a phase-less persisted assistant before a tool as intermediate work", () => {
    const entries: ChatEntry[] = [
      userEntry("question"),
      assistant("persisted intermediate"),
      toolGroup("persisted-tool"),
      assistant("persisted final"),
    ];
    const { queryByText, rerender } = renderCore(
      <TranscriptRenderer
        entries={entries}
        streaming={false}
        currentSessionId="persisted"
        processingDisplayLevel="reasoning"
        workGroupsForceOpen
      />,
    );
    expect(queryByText("persisted intermediate")).toBeNull();
    expect(queryByText("persisted final")).toBeTruthy();

    rerender(
      <TooltipProvider>
        <TranscriptRenderer
          entries={entries}
          streaming={false}
          currentSessionId="persisted"
          processingDisplayLevel="full"
          workGroupsForceOpen
        />
      </TooltipProvider>,
    );
    expect(queryByText("persisted intermediate")).toBeTruthy();
  });

  it("keeps final, error, interrupted, and provider-status assistant rows visible at tools level", () => {
    const entries: ChatEntry[] = [
      userEntry("question"),
      assistant("retrying provider", { phase: "status", streaming: true }),
      assistant("visible ordinary error", { phase: "work", terminalError: true }),
      assistant("visible stream error", { phase: "work", systemNotice: "stream-error" }),
      assistant("visible interrupted work", { phase: "work", interrupted: true }),
      toolGroup("required-tool"),
      assistant("always visible final", { phase: "final" }),
    ];
    const { container } = renderCore(
      <TranscriptRenderer
        entries={entries}
        streaming={false}
        currentSessionId="required-status"
        processingDisplayLevel="tools"
        workGroupsForceOpen
      />,
    );

    expect(container.textContent).toContain("retrying provider");
    expect(container.textContent).toContain("visible ordinary error");
    expect(container.textContent).toContain("visible stream error");
    expect(container.textContent).toContain("visible interrupted work");
    expect(container.textContent).toContain("always visible final");
  });

  it("withholds ambiguous live text until assistant_round identifies it as final", () => {
    const { queryByText, rerender } = renderCore(
      <TranscriptRenderer
        entries={[userEntry("question"), assistant("ambiguous stream", { streaming: true })]}
        streaming
        currentSessionId="ambiguous"
        processingDisplayLevel="reasoning"
      />,
    );
    expect(queryByText("ambiguous stream")).toBeNull();

    rerender(
      <TooltipProvider>
        <TranscriptRenderer
          entries={[userEntry("question"), assistant("final stream", { phase: "final" })]}
          streaming
          currentSessionId="ambiguous"
          processingDisplayLevel="reasoning"
          workGroupsForceOpen
        />
      </TooltipProvider>,
    );
    expect(queryByText("final stream")).toBeTruthy();
  });

  it("omits a completed WorkGroup when every intermediate row is hidden", () => {
    const { queryByTestId, getByText } = renderCore(
      <TranscriptRenderer
        entries={[
          userEntry("question"),
          { kind: "reasoning", text: "hidden reasoning", streaming: false },
          assistant("hidden narration", { phase: "work" }),
          assistant("final answer", { phase: "final" }),
        ]}
        streaming={false}
        currentSessionId="hidden-only"
        processingDisplayLevel="tools"
      />,
    );

    expect(queryByTestId("work-group")).toBeNull();
    expect(getByText("final answer")).toBeTruthy();
  });
});

describe("TranscriptRenderer — permission review attaches to its tool row", () => {
  const review = (
    toolUseId: string,
    extra: Partial<Extract<ChatEntry, { kind: "permission_review" }>> = {},
  ): ChatEntry => ({
    kind: "permission_review",
    status: "auto_approved",
    toolName: "x",
    groupId: "g",
    toolUseId,
    displayOrder: 0,
    verdictLevel: "low",
    ...extra,
  });

  it("refreshes a completed call's tooltip on a colliding rationale in another turn", async () => {
    const entries = [userEntry("first"), toolGroup(), assistant("done"), userEntry("next")];
    const show = (reason: string) => <TooltipProvider><TranscriptRenderer currentSessionId="s1"
      entries={[...entries, review("t1", { reason })]} streaming={false} workGroupsForceOpen /></TooltipProvider>;
    const view = render(show("02z777m"));
    const chip = view.getByTestId("permission-review-status-card");
    fireEvent.focus(chip);
    await waitFor(() => expect(view.getByRole("tooltip").textContent).toMatch(/ — 02z777m$/));
    view.rerender(show("0muarvc"));
    expect(view.getByTestId("permission-review-status-card")).toBe(chip);
    await waitFor(() => expect(view.getByRole("tooltip").textContent).toMatch(/ — 0muarvc$/));
  });

  it.each([true, false])("attributes a historical result when calls with a repeated id overlap: %s", overlap => {
    const toolCalls = [{ id: "t1", name: "x", input: {} }];
    const entries = historyToEntries([
      { index: 0, role: "user", content: "first" },
      { index: 1, role: "assistant", content: "working", toolCalls },
      ...(overlap ? [] : [{ index: 2, role: "tool_result" as const, content: "done", toolUseId: "t1" }]),
      { index: 3, role: "user", content: "second" },
      { index: 4, role: "assistant", content: "again", toolCalls },
      { index: 5, role: "tool_result", content: "ok", toolUseId: "t1", toolName: "x",
        permissionReview: { status: "auto_approved", verdictLevel: "low" } },
      { index: 6, role: "assistant", content: "done" },
    ]);
    const view = renderCore(<TranscriptRenderer currentSessionId="s1"
      entries={entries} streaming={false} workGroupsForceOpen />);
    const chips = view.getAllByTestId("permission-review-status-card");
    expect(chips.map(chip => chip.dataset.variant)).toEqual([overlap ? "standalone" : "attached"]);
  });

  it("moves an unaddressed verdict off the call when a second turn reuses its id", () => {
    const first = [userEntry("first"), toolGroup(), review("t1", { groupId: "" }), assistant("done")];
    const show = (entries: ChatEntry[]) => <TooltipProvider><TranscriptRenderer currentSessionId="s1"
      entries={entries} streaming={false} workGroupsForceOpen /></TooltipProvider>;
    const view = render(show(first));
    const chip = () => view.getByTestId("permission-review-status-card");
    expect(chip()).toHaveAttribute("data-variant", "attached");
    const next = applyToolStart([...first, userEntry("next")], { groupId: "later", toolUseId: "t1", name: "x" });
    view.rerender(show([...next, assistant("done")]));
    expect(chip()).toHaveAttribute("data-variant", "standalone");
  });

  it("checks the original group of each call in a merged display row", () => {
    let entries = applyToolStart([userEntry("first")], { groupId: "a", toolUseId: "t1", name: "first" });
    entries = applyToolStart(entries, { groupId: "b", toolUseId: "t2", name: "second" });
    expect(entries).toHaveLength(2);
    const view = renderCore(<TranscriptRenderer currentSessionId="s1"
      entries={[...entries, review("t1", { groupId: "b" })]} streaming={false} workGroupsForceOpen />);
    expect(view.getByTestId("permission-review-status-card")).toHaveAttribute("data-variant", "standalone");
  });

  it("keeps the verdict standalone until its own group appears", () => {
    const entries = [userEntry("first"), toolGroup(), assistant("done"), userEntry("next")];
    const verdict = review("t1", { groupId: "other" });
    const show = (tail: ChatEntry[]) => <TooltipProvider><TranscriptRenderer currentSessionId="s1"
      entries={[...entries, verdict, ...tail]} streaming={false} workGroupsForceOpen /></TooltipProvider>;
    const view = render(show([]));
    expect(view.getByTestId("permission-review-status-card")).toHaveAttribute("data-variant", "standalone");
    const group = toolGroup();
    if (group.kind !== "tool_group") throw new Error("Missing tool");
    view.rerender(show([{ ...group, groupId: "other", groupIds: ["other"] }, assistant("done")]));
    const chip = view.getByTestId("permission-review-status-card");
    expect(chip).toHaveAttribute("data-variant", "attached");
    expect(chip.closest("[data-chat-entry-index]")).toHaveAttribute("data-chat-entry-index", "5");
  });

  it("renders the verdict inside the tool row when the tool call exists", () => {
    const entries = [userEntry("q"), review("t1"), toolGroup("t1"), assistant("done")];
    const { getByTestId } = renderCore(
      <TranscriptRenderer
        entries={entries}
        streaming={false}
        currentSessionId="s1"
        workGroupsForceOpen
      />,
    );
    const card = getByTestId("permission-review-status-card");
    expect(card.getAttribute("data-variant")).toBe("attached");
    // The chip lives inside the tool_group entry (index 2), not as its sibling.
    expect(getByTestId("work-group").contains(card)).toBe(true);
    expect(card.closest("[data-chat-entry-index]")?.getAttribute("data-chat-entry-index")).toBe("2");
  });

  it("updates an expanded earlier tool row when its review arrives in another turn", () => {
    const entries = [userEntry("first"), toolGroup(), assistant("done"), userEntry("next")];
    const show = (tail: ChatEntry[]) => (
      <TooltipProvider>
        <TranscriptRenderer entries={[...entries, ...tail]} streaming={false} currentSessionId="s1" />
      </TooltipProvider>
    );
    const view = render(show([]));
    const group = within(view.getByTestId("work-group"));
    fireEvent.click(group.getByRole("button"));
    expect(group.queryByTestId("permission-review-status-card")).toBeNull();

    view.rerender(show([review("t1", { status: "reviewing" })]));
    expect(group.getByTestId("permission-review-status-card")).toHaveAttribute("data-status", "reviewing");
    view.rerender(show([review("t1")]));
    const verdict = group.getByTestId("permission-review-status-card");
    expect(verdict).toHaveAttribute("data-status", "auto_approved");
    expect(verdict.closest("[data-chat-entry-index]")).toHaveAttribute("data-chat-entry-index", "1");
    view.rerender(show([]));
    expect(group.queryByTestId("permission-review-status-card")).toBeNull();
  });

  it("keeps the standalone card while no tool row carries that tool call", () => {
    const entries = [userEntry("q"), review("pending", { status: "needs_approval" }), assistant("done")];
    const { getByTestId } = renderCore(
      <TranscriptRenderer
        entries={entries}
        streaming={false}
        currentSessionId="s1"
        workGroupsForceOpen
      />,
    );
    const card = getByTestId("permission-review-status-card");
    expect(card.getAttribute("data-variant")).toBe("standalone");
    expect(card.getAttribute("data-status")).toBe("needs_approval");
  });

  it("attaches only the verdict whose tool call is present", () => {
    const entries = [
      userEntry("q"),
      review("t1"),
      review("orphan", { status: "failed" }),
      toolGroup("t1"),
      assistant("done"),
    ];
    const { getAllByTestId } = renderCore(
      <TranscriptRenderer
        entries={entries}
        streaming={false}
        currentSessionId="s1"
        workGroupsForceOpen
      />,
    );
    const variants = getAllByTestId("permission-review-status-card").map((card) =>
      card.getAttribute("data-variant"),
    );
    expect(variants.sort()).toEqual(["attached", "standalone"]);
  });

});

function StarredTranscript({ id, api, entries }: { id: string; api: AveApi; entries: ChatEntry[] }) {
  const { starredMessages } = useStarred(api);
  return <TranscriptRenderer entries={entries} streaming={false} currentSessionId={id}
    actions={{ starredMessages: starredMessages.get(id), onToggleStar: vi.fn() }} />;
}

describe("TranscriptRenderer — saved message ranks", () => {
  it("keeps historical actions on the latest handler and position while retry toggles", () => {
    const entries = [userEntry("question"), assistant("answer")];
    const initial = vi.fn();
    const updated = vi.fn();
    const retry = vi.fn();
    const show = (streaming: boolean, onFork: (index: number) => void, rows = entries) => (
      <TooltipProvider>
        <TranscriptRenderer entries={rows} streaming={streaming} currentSessionId="s"
          actions={{ onFork, onRetryEffort: retry }} />
      </TooltipProvider>
    );
    const view = render(show(false, initial));
    const fork = () => view.getByRole("button", { name: translate("turnActionBar.forkButton") });
    const title = translate("turnActionBar.retryButton");
    fireEvent.click(view.getByTitle(title));
    expect(retry).toHaveBeenCalledExactlyOnceWith();
    view.rerender(show(true, updated, [...entries, userEntry("next")]));
    expect(view.queryByTitle(title)).toBeNull();
    fireEvent.click(fork());
    expect(initial).not.toHaveBeenCalled();
    expect(updated).toHaveBeenCalledWith(1);
    view.rerender(show(false, updated, [userEntry("prior"), assistant("first"), ...entries]));
    fireEvent.click(view.getAllByRole("button", { name: translate("turnActionBar.forkButton") })[1]);
    expect(updated).toHaveBeenLastCalledWith(3);
    expect(view.getAllByTitle(title)).toHaveLength(2);
  });

  it("names reply actions and keeps the pin name stable while its pressed state and hint change", async () => {
    const entries = [userEntry("question"), assistant("answer")];
    const onFork = vi.fn();
    const onToggleStar = vi.fn();
    const show = (pinned: boolean) => (
      <TooltipProvider delayDuration={0}>
        <TranscriptRenderer entries={entries} streaming={false} currentSessionId="s"
          actions={{ onFork, onToggleStar, starredMessages: pinned ? new Map([[1, "pin"]]) : undefined }} />
      </TooltipProvider>
    );
    const view = render(show(false));
    const fork = view.getByRole("button", { name: translate("turnActionBar.forkButton") });
    const name = translate("turnActionBar.starButton");
    const pin = view.getByRole("button", { name, pressed: false });
    fireEvent.click(fork);
    expect(onFork).toHaveBeenCalledWith(1);
    fireEvent.click(pin);
    expect(onToggleStar).toHaveBeenCalledWith(1);
    view.rerender(show(true));
    fireEvent.focus(view.getByRole("button", { name, pressed: true }));
    expect((await view.findByRole("tooltip")).textContent).toBe(translate("turnActionBar.unstarButton"));
  });

  it("tracks live stars by session and rank through edits, reordering, prepends and pruning", () => {
    const first = [userEntry("one"), toolGroup(), assistant("first")];
    const second = [userEntry("two"), assistant("second")];
    const rows = [...first, ...second];
    const toggle = vi.fn();
    const stars = new Map([[1, "a"]]);
    const show = (entries: ChatEntry[], starredMessages?: ReadonlyMap<number, string>, streaming = false) =>
      <TooltipProvider><TranscriptRenderer entries={entries} streaming={streaming} currentSessionId="s"
        actions={{ onToggleStar: toggle, starredMessages }} /></TooltipProvider>;
    const view = render(show(rows));
    const pinned = () => view.queryAllByTestId("turn-pin-button")
      .filter(button => button.querySelector(".fill-emphasis"))
      .map(button => button.closest("[data-chat-entry-index]")?.getAttribute("data-chat-entry-index"));
    expect(pinned()).toEqual([]);
    view.rerender(show(rows, stars));
    expect(pinned()).toEqual(["2"]);
    view.rerender(show([...first, second[0], assistant("live", { streaming: true })], stars, true));
    expect(pinned()).toEqual(["2"]);
    view.rerender(show([...second, ...first], stars));
    expect(pinned()).toEqual(["1"]);
    fireEvent.click(view.getAllByTestId("turn-pin-button")[0]);
    expect(toggle).toHaveBeenCalledWith(1);
    view.rerender(show([userEntry("earlier"), ...rows], stars));
    expect(pinned()).toEqual([]);
    view.rerender(show([first[0], assistant("replaced"), ...second], new Map([[3, "b"]])));
    expect(pinned()).toEqual(["3"]);
    view.rerender(show(first, new Map([[3, "b"]])));
    expect(pinned()).toEqual([]);
    view.rerender(show(rows, new Map([[1, "a"], [3, "b"]])));
    expect(pinned()).toEqual(["2", "4"]);
    view.rerender(show(rows));
    expect(pinned()).toEqual([]);
  });

  it("keeps another session's stars and a session pin out of the active rank lookup", async () => {
    const items: StarredItem[] = [
      { id: "p", sessionId: "s", messageIndex: -1, role: "session", text: "pinned", starredAt: "" },
      { id: "a", sessionId: "other", messageIndex: 1, role: "assistant", text: "reply", starredAt: "" },
    ];
    const api = { starredList: async () => items } as unknown as AveApi;
    const entries = [userEntry("hello"), assistant("reply")];
    const view = renderCore(<StarredTranscript id="other" api={api} entries={entries} />);
    await waitFor(() => expect(view.getByTestId("turn-pin-button").querySelector(".fill-emphasis")).toBeTruthy());
    view.rerender(<TooltipProvider><StarredTranscript id="s" api={api} entries={entries} /></TooltipProvider>);
    expect(view.getByTestId("turn-pin-button").querySelector(".fill-emphasis")).toBeNull();
  });
});

describe("TranscriptRenderer — action suppression keys off callback presence", () => {
  it("renders the retry footer button once the actions cluster IS supplied", () => {
    const onRetryEffort = vi.fn();
    const { queryByTitle } = renderCore(
      <TranscriptRenderer
        entries={[userEntry("q"), assistant("a")]}
        streaming={false}
        currentSessionId="s1"
        actions={{ onRetryEffort }}
      />,
    );
    expect(queryByTitle(RETRY_TITLE)).not.toBeNull();
  });

  it("offers no pin control on the user card — pinning is a conversation-level action", () => {
    const { getByTestId, queryByTitle } = renderCore(
      <TranscriptRenderer
        entries={[userEntry("question"), assistant("answer")]}
        streaming={false}
        currentSessionId="s1"
        actions={{
          starredMessages: new Map([[0, "star-1"]]),
          onToggleStar: vi.fn(),
          onReturnHere: vi.fn(),
        }}
      />,
    );

    expect(getByTestId("user-message-actions")).toBeTruthy();
    // starredView.unstar / chatView pin titles are gone from the user bubble; the assistant footer keeps its own pin control.
    expect(queryByTitle("핀 고정")).toBeNull();
  });

  it("renders the return-here control on the user card and hands it the entry index", async () => {
    const onReturnHere = vi.fn();
    const { getAllByTitle } = renderCore(
      <TranscriptRenderer
        entries={[userEntry("first"), assistant("answer"), userEntry("second")]}
        streaming={false}
        currentSessionId="s1"
        actions={{ onReturnHere }}
      />,
    );

    const buttons = getAllByTitle(RETURN_HERE_TITLE);
    expect(buttons.length).toBe(2);
    fireEvent.click(buttons[1]);
    expect(onReturnHere).toHaveBeenCalledWith(2);
  });

  it("disables return-here while a turn is streaming — the rewind would race the turn it discards", () => {
    const onReturnHere = vi.fn();
    const { getAllByTitle } = renderCore(
      <TranscriptRenderer
        entries={[userEntry("first"), assistant("answering", { streaming: true })]}
        streaming
        currentSessionId="s1"
        actions={{ onReturnHere }}
      />,
    );

    const button = getAllByTitle(RETURN_HERE_TITLE)[0] as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onReturnHere).not.toHaveBeenCalled();
  });

  it("shows the send time recorded on a user message, in the host time zone", () => {
    // `formatHhMm` renders in the host zone, so pin it — otherwise this asserts nothing more than "whatever zone the machine
    // running the suite is in".
    withTz("UTC", () => {
      const { getByTestId } = renderCore(
        <TranscriptRenderer
          entries={[{ kind: "user", text: "timed", createdAt: Date.UTC(2026, 0, 2, 4, 26) }]}
          streaming={false}
          currentSessionId="s1"
        />,
      );

      expect(getByTestId("user-message-time").textContent).toContain("04:26");
    });
  });

  it("words the send time in the app's UI locale, not the OS locale", () => {
    // The suite runs with the Korean UI locale (vitest-ambient-intl); the OS locale of the runner must not leak in.
    withTz("UTC", () => {
      const { getByTestId } = renderCore(
        <TranscriptRenderer
          entries={[{ kind: "user", text: "timed", createdAt: Date.UTC(2026, 0, 2, 4, 26) }]}
          streaming={false}
          currentSessionId="s1"
        />,
      );

      expect(getByTestId("user-message-time").textContent).toMatch(/오전/);
    });
  });

  it("shows no time on a message that never recorded one", () => {
    const { queryByTestId } = renderCore(
      <TranscriptRenderer
        entries={[userEntry("untimed")]}
        streaming={false}
        currentSessionId="s1"
      />,
    );

    expect(queryByTestId("user-message-time")).toBeNull();
  });

  it("pins the send time to the trailing edge, with the hover controls before it", () => {
    // The footer row is `justify-end`, so the LAST child owns the trailing edge. Ordering the controls first keeps the time in
    // a fixed column while they fade in on its leading side.
    const { getByTestId } = renderCore(
      <TranscriptRenderer
        entries={[{ kind: "user", text: "timed", createdAt: Date.UTC(2026, 0, 2, 4, 26) }]}
        streaming={false}
        currentSessionId="s1"
        actions={{ onReturnHere: vi.fn() }}
      />,
    );

    const actions = getByTestId("user-message-actions");
    const time = getByTestId("user-message-time");
    const footer = time.parentElement;

    expect(footer).toBe(actions.parentElement);
    expect(footer?.lastElementChild).toBe(time);
    expect(
      actions.compareDocumentPosition(time) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The reveal must stay opacity/transform-only: the row keeps its fixed height so showing the controls never reflows the
    // transcript.
    expect(footer?.className).toContain("h-7");
    expect(actions.className).toContain("opacity-0");
    expect(actions.className).not.toContain("h-");
  });
});

describe("TranscriptRenderer — sub-agent report box", () => {
  it("replays the host's display body as a report without user actions or model instructions", () => {
    const entries = historyToEntries([serializeHistoryMessage({
      role: "user", content: "Host instruction: review this report before ending the turn",
      meta: { hostInjectionId: "report-delivery", displayText: "Page inspected", subAgentReport: {} },
    }, 0)]);
    const { getByTestId, queryByTestId, queryByText } = renderCore(
      <TranscriptRenderer entries={entries} streaming={false} currentSessionId="s1"
        actions={{ onFork: vi.fn(), onReturnHere: vi.fn(), onToggleStar: vi.fn() }} />,
    );
    expect(getByTestId("subagent-report-bubble").textContent).toContain("Page inspected");
    expect(queryByTestId("user-message-actions")).toBeNull();
    expect(queryByText("Host instruction: review this report before ending the turn")).toBeNull();
  });

  const report = (extra: Partial<Extract<ChatEntry, { kind: "user" }>> = {}): ChatEntry => ({
    kind: "user",
    text: "[Sub-Agent: Contract audit] (task child-1, message m-1)\nfound 3 issues",
    injectHint: "sub-agent",
    ...extra,
  });

  it("renders a sub-agent report in its own box, not the queued-message chip", () => {
    const { getByTestId, queryByTitle } = renderCore(
      <TranscriptRenderer
        entries={[report(), assistant("ok")]}
        streaming={false}
        currentSessionId="s1"
      />,
    );

    expect(getByTestId("subagent-report-bubble")).toBeTruthy();
    // The delivery chip must not appear for a child report.
    expect(queryByTitle("메시지 큐에서 자동 인입")).toBeNull();
    expect(getByTestId("subagent-report-label").textContent).toContain("서브에이전트 보고");
  });

  it("names the reporting child when the batch came from a single sub-agent", () => {
    const { getByTestId } = renderCore(
      <TranscriptRenderer
        entries={[report({ subAgentTitle: "Contract audit" })]}
        streaming={false}
        currentSessionId="s1"
      />,
    );

    expect(getByTestId("subagent-report-label").textContent).toContain("Contract audit");
  });

  it("offers no edit affordance on text the user never wrote", () => {
    const { queryByTitle } = renderCore(
      <TranscriptRenderer
        entries={[report(), assistant("ok")]}
        streaming={false}
        currentSessionId="s1"
        edit={{
          editBusy: false,
          onEditSave: vi.fn(),
        }}
        actions={{ onFork: vi.fn(), onToggleStar: vi.fn() }}
      />,
    );

    expect(queryByTitle(EDIT_TITLE)).toBeNull();
  });
});

describe("TranscriptRenderer — external-surface origin badge", () => {
  it("labels a remote-origin user bubble with its provenance", () => {
    const { getByTestId } = renderCore(
      <TranscriptRenderer
        entries={[
          { kind: "user", text: "원격에서 온 메시지", origin: "platform-bridge" },
          assistant("답변"),
        ]}
        streaming={false}
        currentSessionId="s1"
      />,
    );

    // trustOriginLabel.platformBridge — ko locale pinned by the jsdom project.
    expect(getByTestId("user-message-origin-badge").textContent).toContain(
      "외부 채팅 플랫폼 입력",
    );
    expect(getByTestId("user-message-bubble").textContent).toContain("원격에서 온 메시지");
  });

  it("shows no origin badge on an ordinary local user bubble", () => {
    const { queryByTestId } = renderCore(
      <TranscriptRenderer entries={[userEntry("로컬 질문")]} streaming={false} currentSessionId="s1" />,
    );
    expect(queryByTestId("user-message-origin-badge")).toBeNull();
  });
});

describe("transcript row identity", () => {
  const records: ScheduleRunRecord[] = [{
    kind: "schedule-run", id: "digest", title: "Daily digest", recordedAt: 200,
    run: { routineId: "digest", firedAt: "2026-12-04T00:00:00.000Z", status: "done" },
  }];
  const entries: ChatEntry[] = [
    { kind: "user", text: "Check", messageId: "check", createdAt: 100 },
    assistant("Checking", { phase: "work", messageId: "work", createdAt: 300 }),
    toolGroup(),
    assistant("Checked", { phase: "final", messageId: "checked", createdAt: 400 }),
    { kind: "user", text: "Explain", messageId: "explain", createdAt: 500 },
    assistant("Preparing", { phase: "work", messageId: "prepare", createdAt: 600 }),
    { kind: "reasoning", text: "Details" },
    assistant("[Result](https://example.org/result)", { phase: "final", messageId: "result", createdAt: 700 }),
  ];
  const next: ChatEntry = { kind: "user", text: "Next", messageId: "next", createdAt: 800 };
  const onOpenRoutine = vi.fn();

  interface Timeline {
    rows?: ChatEntry[];
    streaming?: boolean;
    level?: "tools" | "reasoning";
    scheduled?: boolean;
  }

  function show({ rows = entries, streaming = false, level = "tools", scheduled }: Timeline) {
    return (
      <TooltipProvider>
        <TranscriptRenderer entries={rows} streaming={streaming} processingDisplayLevel={level} currentSessionId="s1"
          scheduleRunRecords={scheduled ? records : undefined} onOpenRoutine={onOpenRoutine} />
      </TooltipProvider>
    );
  }

  it("keeps the active work header when leading reasoning commits a tool round", () => {
    const live = applyReasoningDelta([next], "Looking");
    const view = render(show({ rows: live, streaming: true }));
    const header = within(view.getByTestId("work-group")).getByRole("button");
    const updated = applyReasoningDelta(live, "Looking up files");
    view.rerender(show({ rows: updated, streaming: true }));
    expect(within(view.getByTestId("work-group")).getByRole("button")).toBe(header);
    const committed = commitAssistantRound(updated, {
      type: "assistant_round", text: "Reading", hasToolCalls: true, messageId: "read",
    }, "");
    view.rerender(show({ rows: committed, streaming: true }));
    expect(within(view.getByTestId("work-group")).getByRole("button")).toBe(header);
  });

  it("reuses completed browser page lines during live updates", () => {
    const control = vi.spyOn(browserControl, "useBrowserControlState");
    try {
      const view = render(show({ streaming: true }));
      expect(control).toHaveBeenCalled();
      control.mockClear();
      view.rerender(show({ rows: applyReasoningDelta(entries, "Thinking"), streaming: true }));
      expect(control).not.toHaveBeenCalled();
    } finally {
      control.mockRestore();
    }
  });

  it("reuses settled turns across indexTurnSummaries recomputation and new turn tool updates", () => {
    const controls = vi.spyOn(sentMessage, "sentMessageControls");
    onTestFinished(() => controls.mockRestore());
    const makeSummary = (turnDurationMs: number): ChatEntry => ({
      kind: "turn_summary",
      endedByEndTurn: true,
      turnDurationMs,
      toolCount: 1,
      cumulativeToolMs: 100,
      tokensIn: 200,
      freshInputTokens: 150,
      tokensOut: 50,
    });
    const makeGroup = (groupId: string, toolUseId: string): ChatEntry => ({
      kind: "tool_group",
      groupId,
      groupIds: [groupId],
      status: "done",
      tools: [{ toolUseId, name: "read_file", displayOrder: 0, status: "done" }],
    });
    const twoTurns: ChatEntry[] = [
      { kind: "user", text: "First prompt", messageId: "u1", createdAt: 100 },
      makeGroup("g1", "t1"),
      makeSummary(420),
      assistant("First answer", { phase: "final", messageId: "a1", createdAt: 200 }),
      { kind: "user", text: "Second prompt", messageId: "u2", createdAt: 300 },
      makeGroup("g2", "t2"),
      makeSummary(510),
      assistant("Second answer", { phase: "final", messageId: "a2", createdAt: 400 }),
    ];
    const renderTimeline = (rows: ChatEntry[], streaming: boolean) => (
      <TooltipProvider>
        <TranscriptRenderer
          entries={rows}
          streaming={streaming}
          currentSessionId="s1"
          turnSummaryByTurnStart={indexTurnSummaries(rows)}
        />
      </TooltipProvider>
    );

    const view = render(renderTimeline(twoTurns, false));
    const settledWorkGroup = view.getAllByTestId("work-group")[0];
    controls.mockClear();

    const withThirdPrompt: ChatEntry[] = [
      ...twoTurns,
      { kind: "user", text: "Third prompt", messageId: "u3", createdAt: 500 },
    ];
    view.rerender(renderTimeline(withThirdPrompt, true));
    expect(controls.mock.calls.map(([, text]) => text)).toEqual(["Second prompt", "Third prompt"]);
    expect(view.getAllByTestId("work-group")[0]).toBe(settledWorkGroup);

    controls.mockClear();
    const withToolStart = applyToolStart(withThirdPrompt, {
      groupId: "g3",
      toolUseId: "t3",
      name: "read_file",
    });
    view.rerender(renderTimeline(withToolStart, true));
    expect(controls.mock.calls.map(([, text]) => text)).toEqual(["Third prompt"]);
    expect(view.getAllByTestId("work-group")[0]).toBe(settledWorkGroup);

    controls.mockClear();
    const withThirdComplete: ChatEntry[] = [
      ...withToolStart,
      makeSummary(640),
      assistant("Third answer", { phase: "final", messageId: "a3", createdAt: 600 }),
    ];
    view.rerender(renderTimeline(withThirdComplete, false));
    expect(controls.mock.calls.map(([, text]) => text)).toEqual(["Third prompt"]);
    expect(view.getAllByTestId("work-group")[0]).toBe(settledWorkGroup);
  });

  // The first turn has a manually expanded group. The second has a filterable group before its final link.
  function checkTransitions(initial: Timeline, updates: Timeline[]) {
    for (const focus of ["reply", "group"]) {
      const view = render(show(initial));
      const group = view.getAllByTestId("work-group")[0];
      const toggle = within(group).getByRole("button");
      fireEvent.click(toggle);
      const reply = view.getByRole("link", { name: "Result" });
      const target = focus === "reply" ? reply : toggle;
      const prompt = view.getByText("Check");
      const tool = group.querySelector("[data-chat-entry-index]");
      expect(tool).toBeTruthy();
      target.focus();
      expect(target).toHaveFocus();
      for (const update of updates) {
        view.rerender(show(update));
        expect(view.queryAllByTestId("schedule-run-record")).toHaveLength(update.scheduled ? 1 : 0);
        expect(view.getAllByTestId("work-group")).toHaveLength(update.streaming || update.level === "reasoning" ? 2 : 1);
        expect(target).toHaveFocus();
        expect(view.getByRole("link", { name: "Result" })).toBe(reply);
        expect(view.getByText("Check")).toBe(prompt);
        expect(view.getAllByTestId("work-group")[0]).toBe(group);
        expect(group.querySelector("[data-chat-entry-index]")).toBe(tool);
        expect(group.querySelector("button")).toBe(toggle);
        expect(toggle).toHaveAttribute("aria-expanded", "true");
      }
      view.unmount();
    }
  }

  it("keeps focus when an empty work group disappears at turn end", () => {
    checkTransitions({ streaming: true }, [{}]);
  });

  it("keeps focus when switching from Reasoning to Tools", () => {
    checkTransitions({ level: "reasoning" }, [{}]);
  });

  it.each(["insert", "remove"])("keeps focus through schedule %s with and without late work timestamps", (change) => {
    const pending = entries.map(entry => entry.kind === "assistant" && entry.phase === "work"
      ? { ...entry, createdAt: undefined } : entry);
    const scheduled = change === "remove";
    checkTransitions({ scheduled }, [{ scheduled: !scheduled }]);
    checkTransitions({ rows: pending, scheduled }, [{ scheduled: !scheduled }]);
  });

  it("keeps focus when a new prompt arrives during streaming", () => {
    checkTransitions({ streaming: true }, [{ rows: [...entries, next], streaming: true }]);
  });
});

it.each(["insert", "remove"])("keeps work expanded after an async schedule %s between the prompt and work", async (change) => {
  const entries: ChatEntry[] = [
    { kind: "user", text: "First", createdAt: 100 },
    assistant("Checking files", { phase: "work", createdAt: 300 }),
    toolGroup(),
    assistant("Done", { createdAt: 400 }),
  ];
  const records: ScheduleRunRecord[] = [{
    kind: "schedule-run", id: "result", title: "Daily digest", recordedAt: 200,
    run: { routineId: "digest", firedAt: "2026-12-04T00:00:00.000Z", status: "done" },
  }];
  const onOpenRoutine = vi.fn();
  const show = (scheduleRunRecords: ScheduleRunRecord[]) => (
    <TooltipProvider>
      <TranscriptRenderer currentSessionId="s1" streaming={false} entries={entries}
        scheduleRunRecords={scheduleRunRecords} onOpenRoutine={onOpenRoutine} />
    </TooltipProvider>
  );
  const view = render(show(change === "remove" ? records : []));
  const refresh = deferred<ScheduleRunRecord[]>();
  const updated = refresh.promise.then((next) => view.rerender(show(next)));
  const group = view.getByTestId("work-group");
  const toggle = within(group).getByRole("button");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(view.queryAllByTestId("schedule-run-record")).toHaveLength(change === "remove" ? 1 : 0);

  refresh.resolve(change === "insert" ? records : []);
  await updated;
  expect(view.queryAllByTestId("schedule-run-record")).toHaveLength(change === "insert" ? 1 : 0);
  const current = view.getByTestId("work-group");
  expect(current.querySelector("button")).toHaveAttribute("aria-expanded", "true");
  expect(current).toBe(group);
});

it("keeps a trailing schedule run pending across the next prompt and shows its eventual error", async () => {
  const run = deferred<{ ok: boolean }>();
  const onRunRoutine = vi.fn(() => run.promise);
  const show = (entries: ChatEntry[]) => (
    <TooltipProvider>
      <TranscriptRenderer currentSessionId="s1" streaming={false} entries={entries}
        scheduleRunRecords={[{
          kind: "schedule-run", id: "result", title: "Daily digest", recordedAt: 200,
          run: { routineId: "digest", firedAt: "2026-12-04T00:00:00.000Z", status: "done" },
        }]}
        onOpenRoutine={vi.fn()} onRunRoutine={onRunRoutine} runnableRoutineIds={new Set(["digest"])} />
    </TooltipProvider>
  );
  const entries: ChatEntry[] = [{ kind: "user", text: "First", createdAt: 100 }, assistant("Done", { createdAt: 150 })];
  const view = render(show(entries));
  const runNow = () => view.getByRole("button", { name: translate("schedulePanel.chipRunNow") });
  fireEvent.click(runNow());
  expect(runNow()).toBeDisabled();
  view.rerender(show([...entries, { kind: "user", text: "Next", createdAt: 300 }]));
  expect(runNow()).toBeDisabled();
  fireEvent.click(runNow());
  expect(onRunRoutine).toHaveBeenCalledExactlyOnceWith("digest", "s1");

  await act(async () => run.resolve({ ok: false }));
  expect(runNow()).toBeEnabled();
  expect(view.getByRole("alert")).toHaveTextContent(translate("schedulePanel.errorActionFailed"));
  view.rerender(show(entries));
  expect(view.getByRole("alert")).toHaveTextContent(translate("schedulePanel.errorActionFailed"));
});

it.each([150, 250])("shows one host schedule record around the original assistant reply at %d", (replyAt) => {
  const onRunRoutine = vi.fn(async () => ({ ok: true as const }));
  const onOpenRoutine = vi.fn();
  const view = renderCore(<TranscriptRenderer
    currentSessionId="s1"
    streaming={false}
    entries={[
      { kind: "user", text: "Scheduled prompt", createdAt: 100 },
      assistant("Original scheduled reply", { createdAt: replyAt }),
      { kind: "user", text: "Next question", createdAt: 300 },
    ]}
    scheduleRunRecords={[{
      kind: "schedule-run", id: "result", title: "Daily digest", recordedAt: 200,
      run: { routineId: "digest", firedAt: "2026-12-04T00:00:00.000Z", status: "done",
        metrics: { startedAt: "2026-12-04T00:00:00.000Z", durationMs: 11_000, tokens: { input: 30, output: 20, total: 50 } } },
    }]}
    onOpenRoutine={onOpenRoutine}
    onRunRoutine={onRunRoutine}
    runnableRoutineIds={new Set(replyAt === 150 ? ["digest"] : [])}
  />);
  const line = view.getByTestId("schedule-run-record");
  expect(line.textContent).toContain("Daily digest · 완료");
  expect(view.getByTestId("routine-run-metrics").textContent).toContain("50");
  const text = view.container.textContent ?? "";
  expect(text.match(/Original scheduled reply/g)).toHaveLength(1);
  const replyIndex = text.indexOf("Original scheduled reply");
  const runIndex = text.indexOf("Daily digest");
  expect(replyIndex < runIndex).toBe(replyAt < 200);
  expect(text.indexOf("Daily digest")).toBeLessThan(text.indexOf("Next question"));
  if (replyAt === 150) {
    fireEvent.click(view.getByRole("button", { name: "지금 실행" }));
    expect(onRunRoutine).toHaveBeenCalledExactlyOnceWith("digest", "s1");
  } else {
    expect(view.queryByRole("button", { name: "지금 실행" })).toBeNull();
    expect(onRunRoutine).not.toHaveBeenCalled();
  }
  fireEvent.click(view.getByRole("button", { name: "스케줄에서 보기" }));
  expect(onOpenRoutine).toHaveBeenCalledExactlyOnceWith("digest");
});

describe("TranscriptRenderer — entry motion plays only for live arrivals", () => {
  // The enter class is gated in CSS on the motion-ready root; the gate is open here so only the per-surface rule decides.
  const ENTER = "ave-anim-message-in";
  const entering = (container: HTMLElement) =>
    [...container.querySelectorAll(`.${ENTER}`)].map((node) => (node.textContent ?? "").trim().slice(0, 24));
  const saved = (tag: string): ChatEntry[] => [
    userEntry(`${tag} q1`),
    { kind: "reasoning", text: `${tag} thought` },
    assistant(`${tag} a1`),
    userEntry(`${tag} q2`),
    toolGroup(`${tag}-tool`),
    assistant(`${tag} a2`),
  ];
  const view = (entries: ChatEntry[], sessionId: string) =>
    <TranscriptRenderer entries={entries} streaming={false} currentSessionId={sessionId} />;

  it("opens a saved chat still, enters one live reply, and treats a session switch as a new population", () => {
    document.documentElement.dataset.motion = "ready";
    try {
      const first = saved("s1");
      const rendered = renderCore(view(first, "s1"));
      // A restored transcript is what was already there: none of it may play the entry animation.
      expect(entering(rendered.container)).toEqual([]);
      rendered.rerender(<TooltipProvider>{view([...first, userEntry("s1 q3"), assistant("s1 live reply")], "s1")}</TooltipProvider>);
      // Exactly the arrival enters — not every message again, and not nothing.
      expect(entering(rendered.container)).toEqual(["s1 live reply"]);
      rendered.rerender(<TooltipProvider>{view([...saved("s2"), assistant("s2 more"), assistant("s2 most")], "s2")}</TooltipProvider>);
      expect(entering(rendered.container)).toEqual([]);
    } finally {
      delete document.documentElement.dataset.motion;
    }
  });

  // A finished turn's reasoning and tools sit in a collapsed group; they were there when the chat opened.
  const restoredTurn = (tag: string): ChatEntry[] => [
    userEntry(`${tag} q1`),
    { kind: "reasoning", text: `${tag} thought` },
    toolGroup(`${tag}-tool`),
    { kind: "reasoning", text: `${tag} second thought` },
    assistant(`${tag} a1`),
  ];

  it("keeps restored entries still when their collapsed group is expanded later", () => {
    document.documentElement.dataset.motion = "ready";
    try {
      const rendered = renderCore(view(restoredTurn("s1"), "s1"));
      const toggle = rendered.getAllByTestId("work-group")[0]?.querySelector("button");
      if (!toggle) throw new Error("no work group toggle");
      fireEvent.click(toggle);
      expect(rendered.getAllByTestId("work-group")[0]?.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
      expect(entering(rendered.container)).toEqual([]);
    } finally {
      delete document.documentElement.dataset.motion;
    }
  });

  it("keeps restored entries still when a search forces their group open", () => {
    document.documentElement.dataset.motion = "ready";
    try {
      const entries = restoredTurn("s1");
      const rendered = renderCore(view(entries, "s1"));
      rendered.rerender(
        <TooltipProvider><TranscriptRenderer entries={entries} streaming={false} currentSessionId="s1" workGroupsForceOpen /></TooltipProvider>,
      );
      expect(rendered.getAllByTestId("work-group")[0]?.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
      expect(entering(rendered.container)).toEqual([]);
    } finally {
      delete document.documentElement.dataset.motion;
    }
  });
});

describe("TranscriptRenderer — the user's bubbles are shadow-only plates (owner card 2026-12-07, option A)", () => {
  const tokens = (element: Element | null) => (element?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  /** A plate: the card's `--depth-plane`, no drawn outline (an accent stripe on one side is not an outline). */
  const expectPlate = (element: Element | null, label: string) => {
    const cls = tokens(element);
    expect(cls, label).toContain("shadow-(--depth-plane)");
    expect(cls, label).not.toContain("shadow-e1");
    expect(cls.filter((token) => /^border(?:$|-(?!l-))/.test(token)), label).toEqual([]);
  };

  it("draws the sent bubble on its own fill with the plane's edge, never the full-foreground outline", () => {
    const view = renderCore(<TranscriptRenderer entries={[userEntry("Hello there")]} streaming={false} currentSessionId="s1" />);
    const bubble = view.getByTestId("user-message-bubble");
    expectPlate(bubble, "sent");
    expect(tokens(bubble)).toContain("bg-message-user");
  });

  it("draws the sub-agent report and the answered and skipped question bubbles as plates", () => {
    const entries: ChatEntry[] = [
      ...historyToEntries([serializeHistoryMessage({
        role: "user", content: "Host instruction", meta: { hostInjectionId: "report-delivery", displayText: "Page inspected", subAgentReport: {} },
      }, 0)]),
      { kind: "ask_user_answer", sourceToolUseId: "q1", rows: [{ label: "Pick", value: "A" }] },
      { kind: "ask_user_answer", sourceToolUseId: "q2", dismissed: true, rows: [] },
    ];
    const view = renderCore(<TranscriptRenderer entries={entries} streaming={false} currentSessionId="s1" />);
    expectPlate(view.getByTestId("subagent-report-bubble"), "report");
    const [answered, skipped] = view.getAllByTestId("ask-user-answer-bubble");
    expectPlate(answered ?? null, "answered");
    expectPlate(skipped ?? null, "skipped");
  });

  it("draws a file location chip inside the bubble as a tint with no outline, and focuses it with the 2px outline", () => {
    const reference = { path: "src/example.ts", startLine: 3, endLine: 5, turnId: "t", hunkId: "h" };
    const view = renderCore(<TranscriptRenderer entries={[userEntry(`See ${formatFileMentionReference(1, reference)}`)]} streaming={false}
      currentSessionId="s1" onPreviewTarget={vi.fn()} />);
    const chip = tokens(view.getByRole("button", { name: "src/example.ts:3-5" }));
    expect(chip.filter((token) => /^border/.test(token))).toEqual([]);
    expect(chip).toEqual(expect.arrayContaining(["focus-visible:outline-2", "focus-visible:outline-ring"]));
    expect(chip.filter((token) => /ring-/.test(token) && token !== "focus-visible:outline-ring")).toEqual([]);
  });
});

describe("TranscriptRenderer checkpoint divider", () => {
  const checkpoint = (removedMessages: number): ChatEntry => ({
    kind: "checkpoint", trigger: "auto-compact", removedMessages, freedTokens: 100, compactNum: 1, compactStatus: "summarized",
  });
  it("renders a checkpoint saved before summary counts were available", () => {
    const { container } = renderCore(<TranscriptRenderer entries={[checkpoint(4)]} streaming={false} currentSessionId="s1" />);
    expect(container.textContent).toContain(translate("checkpointDivider.messageCount", { count: 4 }));
    expect(container.textContent).not.toContain(translate("checkpointDivider.droppedMessages", { count: 4 }));
  });

  it.each([
    ["en", "Messages left out of this summary: 3"],
    ["ko", "요약에서 빠진 메시지 3개"],
  ])("shows the summarized count and omission notice in %s", (locale, notice) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      const row = historyToEntries([serializeHistoryMessage({
        role: "user", content: "recap", meta: {
          compactBoundary: true,
          checkpointMeta: { removedMessages: 7, freedTokens: 100, summaryCounts: { summarized: 4, dropped: 3 } },
        },
      }, 0)]);
      const { container } = renderCore(<TranscriptRenderer entries={row} streaming={false} currentSessionId="s1" />);
      expect(container.textContent).toContain(translate("checkpointDivider.summarizedMessages", { count: 4 }));
      expect(container.textContent).toContain(notice);
    } finally {
      setLocale(previous);
    }
  });

  it("omits the count when the compaction summarized only schedule runs", () => {
    const { container } = renderCore(<TranscriptRenderer entries={[checkpoint(0)]} streaming={false} currentSessionId="s1" />);
    expect(container.textContent).not.toContain(translate("checkpointDivider.messageCount", { count: 0 }));
    expect(container.textContent).toContain(translate("checkpointDivider.checkpoint"));
  });
});

describe("TranscriptRenderer failed-turn rows", () => {
  const user = (extra: Partial<Extract<ChatEntry, { kind: "user" }>>): ChatEntry => ({ kind: "user", text: "host row", ...extra });
  it.each([
    { kind: "guidance", entry: user({ injectHint: "queue", failedTurn: true }), label: translate("chatView.sentAfterResponse") },
    { kind: "an agent's turn input", entry: user({ origin: "agent-message", failedTurn: true }), label: translate("trustOriginLabel.agentMessage") },
    { kind: "a sub-agent report", entry: user({ injectHint: "sub-agent", subAgentTitle: "Auditor", failedTurn: true }),
      label: translate("chatView.subAgentReportLabelNamed", { title: "Auditor" }) },
  ])("marks $kind a failed turn kept", ({ entry, label }) => {
    const view = renderCore(<TranscriptRenderer entries={[entry]} streaming={false} currentSessionId="s1" />);
    expect(view.getByTestId("failed-turn-mark").textContent).toBe(translate("chatView.failedTurnMark"));
    expect(view.container.textContent).toContain(label);
  });

  it("shows no mark on a delivered row", () => {
    const view = renderCore(<TranscriptRenderer entries={[user({ injectHint: "queue" })]} streaming={false} currentSessionId="s1" />);
    expect(view.queryByTestId("failed-turn-mark")).toBeNull();
  });
});

describe("pages the agent opened", () => {
  // A turn the user sent in this window's run, or one from before it (an earlier run, when tab handles were others).
  const now = (text: string): ChatEntry => ({ ...userEntry(text), createdAt: Date.now() } as ChatEntry);
  const before = (text: string): ChatEntry => ({ ...userEntry(text), createdAt: performance.timeOrigin - 60_000 } as ChatEntry);

  it("stays in view below a finished turn's folded work, so the page is one click away", async () => {
    const { act } = await import("@testing-library/react");
    const { fenceBrowserContent } = await import("../../../tools/browser-tools-execute.js");
    const { registerBrowserTabHost, __resetBrowserTabBridgeForTest } = await import("../preview/agent-browser-bridge.js");
    const state = { revision: 1, tabs: [{ tabId: "tab-2", rendererTabId: "browser:7", kind: "embedded", mode: "human", url: "https://a.example/",
      owner: { sessionId: "s1" }, lease: null, generation: 1, openerTabId: null }] };
    const selectTab = vi.fn();
    registerBrowserTabHost({ browserTabs: { onTabOp: () => () => undefined, onControl: () => () => undefined, getState: async () => state } } as never,
      { sessionId: () => "s1", hasTab: (id) => id === "browser:7", selectTab, closeTab: vi.fn() });
    try {
      await act(async () => { await Promise.resolve(); });
      const opened: ChatEntry = { kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done", tools: [{ toolUseId: "t1",
        name: "browser_tab_new", displayOrder: 0, status: "done", result: fenceBrowserContent({ tabId: "tab-2", url: "https://a.example/", title: "A page" }) }] };
      const view = renderCore(<TranscriptRenderer entries={[userEntry("open it"), opened, assistant("opened")]} streaming={false} currentSessionId="s1" />);
      const group = view.getByTestId("work-group");
      expect(group.querySelector('[aria-expanded="false"]')).not.toBeNull();
      const line = view.getByTestId("browser-tool-page-line");
      expect(group.contains(line)).toBe(false);
      expect(line.textContent).toBe("A page");
      fireEvent.click(view.getByRole("button", { name: "페이지 보기" }));
      expect(selectTab).toHaveBeenCalledWith("browser:7");
    } finally {
      __resetBrowserTabBridgeForTest();
    }
  });

  it("keeps an earlier turn's page reachable after a later turn moved it", async () => {
    const { act } = await import("@testing-library/react");
    const { fenceBrowserContent } = await import("../../../tools/browser-tools-execute.js");
    const { registerBrowserTabHost, __resetBrowserTabBridgeForTest } = await import("../preview/agent-browser-bridge.js");
    // The page is now where turn 2's click took it.
    const state = { revision: 1, tabs: [{ tabId: "tab-2", rendererTabId: "browser:7", kind: "embedded", mode: "human", url: "https://a.example/next",
      owner: { sessionId: "s1" }, lease: null, generation: 1, openerTabId: null }] };
    const selectTab = vi.fn();
    registerBrowserTabHost({ browserTabs: { onTabOp: () => () => undefined, onControl: () => () => undefined, getState: async () => state } } as never,
      { sessionId: () => "s1", hasTab: (id) => id === "browser:7", selectTab, closeTab: vi.fn() });
    try {
      await act(async () => { await Promise.resolve(); });
      const call = (toolUseId: string, name: string, url: string, title?: string): ChatEntry => ({ kind: "tool_group", groupId: toolUseId,
        groupIds: [toolUseId], status: "done", tools: [{ toolUseId, name, displayOrder: 0, status: "done",
          result: fenceBrowserContent({ tabId: "tab-2", url, ...(title === undefined ? {} : { title }) }) }] });
      const view = renderCore(<TranscriptRenderer entries={[
        now("open it"), call("t1", "browser_tab_new", "https://a.example/", "A page"), assistant("opened"),
        now("click next"), call("t2", "browser_click", "https://a.example/next"), assistant("clicked"),
      ]} streaming={false} currentSessionId="s1" />);
      expect(view.getAllByTestId("browser-tool-page-line").map((line) => line.textContent)).toEqual(["A page"]);
      fireEvent.click(view.getByRole("button", { name: "페이지 보기" }));
      expect(selectTab).toHaveBeenCalledWith("browser:7");
    } finally {
      __resetBrowserTabBridgeForTest();
    }
  });

  it("never moves a line from before this run with a later call on the same handle", async () => {
    const { act } = await import("@testing-library/react");
    const { fenceBrowserContent } = await import("../../../tools/browser-tools-execute.js");
    const { registerBrowserTabHost, __resetBrowserTabBridgeForTest } = await import("../preview/agent-browser-bridge.js");
    // After a restart a restored page of this conversation got tab-2 again; turn 2 clicked it to another address.
    const state = { revision: 1, tabs: [{ tabId: "tab-2", rendererTabId: "browser:9", kind: "embedded", mode: "human", url: "https://b.example/next",
      owner: { sessionId: "s1" }, lease: null, generation: 1, openerTabId: null }] };
    registerBrowserTabHost({ browserTabs: { onTabOp: () => () => undefined, onControl: () => () => undefined, getState: async () => state } } as never,
      { sessionId: () => "s1", hasTab: (id) => id === "browser:9", selectTab: vi.fn(), closeTab: vi.fn() });
    try {
      await act(async () => { await Promise.resolve(); });
      const call = (toolUseId: string, name: string, url: string, title?: string): ChatEntry => ({ kind: "tool_group", groupId: toolUseId,
        groupIds: [toolUseId], status: "done", tools: [{ toolUseId, name, displayOrder: 0, status: "done",
          result: fenceBrowserContent({ tabId: "tab-2", url, ...(title === undefined ? {} : { title }) }) }] });
      const view = renderCore(<TranscriptRenderer entries={[
        before("open a"), call("t1", "browser_tab_new", "https://a.example/", "A page"), assistant("opened"),
        now("click it"), call("t2", "browser_click", "https://b.example/next"), assistant("clicked"),
      ]} streaming={false} currentSessionId="s1" />);
      expect(view.getAllByTestId("browser-tool-page-line").map((line) => line.textContent)).toEqual(["A page"]);
      expect(view.queryByRole("button", { name: "페이지 보기" })).toBeNull();
    } finally {
      __resetBrowserTabBridgeForTest();
    }
  });

  it("stops following a handle once a new tab reuses it", async () => {
    const { act } = await import("@testing-library/react");
    const { fenceBrowserContent } = await import("../../../tools/browser-tools-execute.js");
    const { registerBrowserTabHost, __resetBrowserTabBridgeForTest } = await import("../preview/agent-browser-bridge.js");
    const state = { revision: 1, tabs: [{ tabId: "tab-2", rendererTabId: "browser:8", kind: "embedded", mode: "human", url: "https://b.example/next",
      owner: { sessionId: "s1" }, lease: null, generation: 1, openerTabId: null }] };
    registerBrowserTabHost({ browserTabs: { onTabOp: () => () => undefined, onControl: () => () => undefined, getState: async () => state } } as never,
      { sessionId: () => "s1", hasTab: (id) => id === "browser:8", selectTab: vi.fn(), closeTab: vi.fn() });
    try {
      await act(async () => { await Promise.resolve(); });
      const call = (toolUseId: string, name: string, url: string, title?: string): ChatEntry => ({ kind: "tool_group", groupId: toolUseId,
        groupIds: [toolUseId], status: "done", tools: [{ toolUseId, name, displayOrder: 0, status: "done",
          result: fenceBrowserContent({ tabId: "tab-2", url, ...(title === undefined ? {} : { title }) }) }] });
      // After an app restart the handle tab-2 names another page; turn 1's page is gone.
      const view = renderCore(<TranscriptRenderer entries={[
        now("open a"), call("t1", "browser_tab_new", "https://a.example/", "A page"), assistant("opened"),
        now("open b"), call("t2", "browser_tab_new", "https://b.example/", "B page"), call("t3", "browser_click", "https://b.example/next"), assistant("clicked"),
      ]} streaming={false} currentSessionId="s1" />);
      const lines = view.getAllByTestId("browser-tool-page-line");
      expect(lines.map((line) => line.textContent)).toEqual(["A page", "B page"]);
      expect(view.getAllByRole("button", { name: "페이지 보기" })).toHaveLength(1);
      expect(lines[1]?.parentElement?.querySelector("button")).not.toBeNull();
    } finally {
      __resetBrowserTabBridgeForTest();
    }
  });
});
