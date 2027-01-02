// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../../../test/renderer/setup.js";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { TranscriptWithView as TranscriptRenderer } from "../../../../__tests__/support/transcript-renderer.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { TerminalObservationCommands, useTerminalObservation } from "../TerminalObservationContent.js";
import { OBSERVATION_LIMITS, type AgentObservationEvent, type TerminalObservedCommand, type ObservationResponse } from "../../../../shared/agent-observation.js";
import { en } from "../../../../i18n/messages/en.js";
import type { EgressGrantScope } from "../../../../shared/egress-grant-scopes.js";
import type { EgressDecisionBasis } from "../../../../permissions/egress-observation.js";
import { windowNavigation } from "../../state/transcript-range.js";
import { handleTerminalAtRequests } from "../../utils/app-shell-requests.js";
import { ko } from "../../../../i18n/messages/ko.js";

function TerminalObservationHarness({ sessionId, observe, retryKey }: { sessionId?: string; observe: boolean; retryKey?: number }) {
  const observation = useTerminalObservation(sessionId, observe, retryKey);
  return <TerminalObservationCommands observation={observation} />;
}

const SESSION = "terminal-agent-session";
const TARGET = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_TARGET = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
let listeners: Set<(events: AgentObservationEvent[]) => void>;
let acknowledge: ReturnType<typeof vi.fn>;
let previousAve: unknown;

function command(overrides: Partial<TerminalObservedCommand> = {}): TerminalObservedCommand {
  return { id: "command-one", toolUseId: "tool-one", turnId: "turn-one", kind: "shell", command: "bun test", cwd: "/workspace/project",
    startedAt: Date.now() - 12_000, finishedAt: null, durationMs: 0, status: "running", exitCode: null,
    outputTail: "first passing assertion\n", outputTruncated: false, sandbox: { mode: "isolated", detail: "filesystem and process confinement" },
    outputAvailability: "streaming", decisions: [], ...overrides };
}
function snapshot(seq: number, commands: TerminalObservedCommand[] = [command()], overrides: Partial<AgentObservationEvent> = {}): AgentObservationEvent {
  return { source: "terminal", actor: "agent", sessionId: SESSION, target: { id: TARGET, path: "agent-terminal" }, seq,
    ts: Date.now(), kind: "snapshot", before: null, after: { commands }, ...overrides } as AgentObservationEvent;
}
async function emit(...events: AgentObservationEvent[]) {
  await act(async () => { listeners.forEach((listener) => listener(events)); });
}
async function open() {
  const result = render(<TerminalObservationHarness sessionId={SESSION} observe />);
  await waitFor(() => expect(acknowledge).toHaveBeenCalledWith({ action: "subscribe-terminal", sessionId: SESSION }));
  return result;
}

beforeEach(() => {
  listeners = new Set();
  acknowledge = vi.fn(async (request: { action: string; sessionId: string }): Promise<ObservationResponse> =>
    request.action === "subscribe-terminal"
      ? { ok: true, observation: { targetId: TARGET, sessionId: request.sessionId, seq: 0 } } : { ok: true });
  previousAve = window.ave;
  (window as unknown as { ave: unknown }).ave = { preview: {
    onAgentObservation: (listener: (events: AgentObservationEvent[]) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    acknowledgeObservation: acknowledge,
  } };
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); (window as unknown as { ave: unknown }).ave = previousAve; });

describe("agent terminal observation view", () => {
  it("has no command list for a user-only session", async () => {
    await open();
    await emit(snapshot(1, []));
    expect(screen.queryByTestId("terminal-observation-content")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("does not subscribe without a conversation", () => {
    render(<TerminalObservationHarness observe />);
    expect(acknowledge).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it("keeps an initial host snapshot that arrives before the subscription reply", async () => {
    let finish: (response: ObservationResponse) => void = () => { throw new Error("Subscription has not started"); };
    acknowledge.mockImplementation((request: { action: string }) => request.action === "subscribe-terminal"
      ? new Promise<ObservationResponse>((resolve) => { finish = resolve; }) : Promise.resolve({ ok: true }));
    render(<TerminalObservationHarness sessionId={SESSION} observe />);
    await emit(snapshot(1));
    expect(screen.queryByTestId("terminal-observation-content")).toBeNull();
    await act(async () => { finish({ ok: true, observation: { targetId: TARGET, sessionId: SESSION, seq: 0 } }); });
    expect(screen.getByTestId("terminal-observation-status").textContent).toBe("실행 중");
    expect(screen.getAllByText("bun test")).toHaveLength(1);
    expect(screen.getByTestId("terminal-observation-duration").textContent).toBe("12초");
    expect(acknowledge).toHaveBeenCalledWith({ action: "rendered", targetId: TARGET, sessionId: SESSION, seq: 1 });
  });

  it("says an approved command that never started did not run, and why, instead of calling it finished", async () => {
    await open();
    await emit(snapshot(1, [command({ status: "not-run", outputTail: "", finishedAt: Date.now(), durationMs: 0,
      route: { kind: "not-run", reason: "container-runtime-unavailable", selectedRoute: { kind: "contained", backend: "seatbelt" } } })]));
    expect(screen.getByTestId("terminal-isolated-identity").textContent).toContain("실행 안 됨");
    expect(screen.getByTestId("terminal-isolated-identity").textContent).toContain("격리 실행 폴더를 쓸 수 없음 · 다시 시작하면 대개 해결됩니다");
  });

  it.each([
    [{ unansweredHost: "service.example.test" }, "service.example.test 연결을 묻는 질문에 아무도 답하지 않았습니다."],
    [{ unaskedHost: "service.example.test" }, "이 명령은 이미 답을 15분 동안 기다렸으므로 Ave가 service.example.test 연결을 묻지 않았습니다."],
  ])("says in the person's language why nobody gave an answer, in place of the reason the command was given (%o)", async (without, sentence) => {
    await open();
    await emit(snapshot(1, [command({ decisions: [{ kind: "egress", host: "other.example.test", port: 443, ...without,
      decision: "deny", basis: "prompt", scope: null, reason: "nobody answered the question about service.example.test", attribution: "command", ts: Date.now() }] })]));
    fireEvent.click(within(screen.getByTestId("terminal-observation-command-row")).getByText("bun test"));
    const decisions = screen.getByTestId("terminal-observation-decisions").textContent;
    expect(decisions).toContain(sentence);
    expect(decisions).not.toContain("nobody answered");
  });

  it("renders a bounded read-only command list with cwd, output and scoped decisions", async () => {
    await open();
    await emit(snapshot(1, [command({ outputTruncated: true, decisions: [{ kind: "egress", host: "service.example.test", port: 443,
      decision: "deny", basis: "sandbox", scope: null, reason: "destination refused", attribution: "terminal-session", ts: Date.now() }] })]));
    const row = screen.getByTestId("terminal-observation-command-row");
    fireEvent.click(within(row).getByText("bun test"));
    expect(within(row).getByTestId("terminal-observation-cwd").textContent).toBe("/workspace/project");
    expect(within(row).getByTestId("terminal-observation-output").textContent).toBe("first passing assertion\n");
    expect(row.textContent).toContain("샌드박스 격리");
    expect(row.textContent).toContain("종료 코드 알 수 없음");
    expect(row.textContent).toContain("한도 내 최근 출력만 표시합니다.");
    expect(screen.getByTestId("terminal-observation-decisions").textContent).toContain("service.example.test:443");
    expect(screen.getByTestId("terminal-observation-decisions").textContent).toContain("터미널 세션 · 하위 프로세스가 공유");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says why a command in a terminal the user typed into shows no output or network decisions", async () => {
    await open();
    await emit(snapshot(1, [command({ kind: "terminal", tabId: "tab", terminalSessionId: "terminal-session", outputTail: "",
      outputAvailability: "withheld-user-input" })]));
    const row = screen.getByTestId("terminal-observation-command-row");
    // Visible on the collapsed row, before the details are opened.
    expect(within(row).getByTestId("terminal-observation-withheld-marker").textContent).toBe("출력 숨김");
    fireEvent.click(within(row).getByText("bun test"));
    expect(within(row).getByTestId("terminal-observation-withheld").textContent).toBe("이 터미널에 직접 입력한 적이 있어 출력과 네트워크 판정을 표시하지 않습니다. 직접 시작한 프로세스가 이 터미널에 출력하거나 네트워크를 쓸 수 있기 때문입니다.");
    expect(within(row).queryByTestId("terminal-observation-output")).toBeNull();
    expect(within(row).queryByTestId("terminal-observation-decisions")).toBeNull();
    expect(en["terminalObservation.outputWithheldUserInput"]).toContain("you typed in this terminal");
  });

  it.each<{ scope: EgressGrantScope; label: string }>([
    { scope: "once", label: "한 번" },
    { scope: "session", label: "이 대화" },
    { scope: "project", label: "이 프로젝트" },
    { scope: "always", label: "항상" },
  ])("shows the actual $scope permission separately from command correlation", async ({ scope, label }) => {
    await open();
    await emit(snapshot(1, [command({ decisions: [{ kind: "egress", host: "allowed.example.test", port: 443,
      decision: "allow", basis: "grant", scope, reason: null, attribution: "command", ts: Date.now() }] })]));
    expect(screen.getByTestId("terminal-observation-decisions").textContent).toContain("이 명령");
    expect(screen.getByTestId("terminal-observation-decision-scope").textContent).toBe(`허용 범위: ${label}`);
    expect(screen.getByTestId("terminal-observation-decision-basis").textContent).toBe("결정 근거: 기존 허용");
  });

  it.each<{ basis: EgressDecisionBasis; label: string }>([
    { basis: "extension-allowlist", label: "선언된 네트워크 접근" },
    { basis: "grant", label: "기존 허용" },
    { basis: "rule", label: "네트워크 규칙" },
    { basis: "prompt", label: "승인 결정" },
    { basis: "policy", label: "호스트 정책" },
    { basis: "sandbox", label: "샌드박스 거부" },
  ])("localizes the $basis decision basis independently of terminal correlation", async ({ basis, label }) => {
    await open();
    await emit(snapshot(1, [command({ decisions: [{ kind: "egress", host: "denied.example.test", port: 443,
      decision: "deny", basis, scope: null, reason: "refused", attribution: "terminal-session", ts: Date.now() }] })]));
    expect(screen.getByTestId("terminal-observation-decisions").textContent).toContain("터미널 세션 · 하위 프로세스가 공유");
    expect(screen.getByTestId("terminal-observation-decision-basis").textContent).toBe(`결정 근거: ${label}`);
    expect(screen.getByTestId("terminal-observation-decision-scope").textContent).toBe("허용 범위: 허용 없음");
  });

  it("ignores documents, other sessions, other targets, duplicates and reordered snapshots", async () => {
    await open();
    await emit(snapshot(2, [command({ command: "approved command" })]));
    await emit(snapshot(1, [command({ command: "old command" })]), snapshot(2, [command({ command: "duplicate command" })]),
      snapshot(3, [command({ command: "foreign target" })], { target: { id: OTHER_TARGET, path: "other" } }),
      snapshot(4, [command({ command: "foreign session" })], { sessionId: "other-session" }),
      { source: "document", actor: "agent", sessionId: SESSION, target: { id: TARGET, path: "document" },
        seq: 5, ts: Date.now(), kind: "status", before: null, after: { code: "live" } });
    expect(screen.getByTestId("terminal-observation-command-row").querySelector("summary")?.textContent).toContain("approved command");
    expect(acknowledge.mock.calls.filter(([request]) => request.action === "rendered").map(([request]) => request.seq)).toEqual([2]);
  });

  it("ticks a running duration and pins the final exit code and duration", async () => {
    vi.useFakeTimers();
    const start = Date.now() - 12_000;
    render(<TerminalObservationHarness sessionId={SESSION} observe />);
    await act(async () => {});
    await emit(snapshot(1, [command({ startedAt: start })]));
    expect(screen.getByTestId("terminal-observation-duration").textContent).toBe("12초");
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.getByTestId("terminal-observation-duration").textContent).toBe("14초");
    await emit(snapshot(2, [command({ startedAt: start, status: "failed", exitCode: 7, finishedAt: Date.now(), durationMs: 14_200 })]));
    expect(screen.getByTestId("terminal-observation-status").textContent).toBe("실패");
    expect(screen.getByTestId("terminal-observation-command-row").textContent).toContain("종료 코드 7");
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByTestId("terminal-observation-duration").textContent).toBe("14초");
  });

  it.each([["failed", "실패"], ["cancelled", "취소됨"], ["interrupted", "관찰 중지"]] as const)(
    "says %s once, on the command's own row", async (status, words) => {
      await open();
      await emit(snapshot(1, [command({ status, exitCode: null, finishedAt: Date.now(), durationMs: 10 })]));
      const state = screen.getByTestId("terminal-observation-status");
      expect(state.textContent).toBe(words);
      expect(state.querySelector("svg")).toBeInstanceOf(SVGElement);
      expect(screen.getByTestId("terminal-observation-content").textContent?.split(words)).toHaveLength(2);
    });

  it("releases and immediately hides the previous conversation when the session changes", async () => {
    const result = await open();
    await emit(snapshot(1));
    result.rerender(<TerminalObservationHarness sessionId="new-session" observe />);
    expect(screen.queryByTestId("terminal-observation-content")).toBeNull();
    expect(acknowledge).toHaveBeenCalledWith({ action: "release", targetId: TARGET, sessionId: SESSION, seq: 0 });
    await emit(snapshot(2));
    expect(screen.queryByTestId("terminal-observation-content")).toBeNull();
    result.unmount();
    expect(listeners.size).toBe(0);
  });

  it("releases a late subscription reply after unmount", async () => {
    let finish: (response: ObservationResponse) => void = () => { throw new Error("Subscription has not started"); };
    acknowledge.mockImplementation((request: { action: string }) => request.action === "subscribe-terminal"
      ? new Promise<ObservationResponse>((resolve) => { finish = resolve; }) : Promise.resolve({ ok: true }));
    const result = render(<TerminalObservationHarness sessionId={SESSION} observe />);
    result.unmount();
    await act(async () => { finish({ ok: true, observation: { targetId: TARGET, sessionId: SESSION, seq: 0 } }); });
    expect(acknowledge).toHaveBeenLastCalledWith({ action: "release", targetId: TARGET, sessionId: SESSION, seq: 0 });
    expect(listeners.size).toBe(0);
  });

  it("shows nothing, not an error, while main does not yet host the conversation, and subscribes once the transcript moves on", async () => {
    acknowledge.mockResolvedValueOnce({ ok: false, error: "unauthorized" });
    const restored = render(<TerminalObservationHarness sessionId={SESSION} observe retryKey={0} />);
    await waitFor(() => expect(acknowledge).toHaveBeenCalledWith({ action: "subscribe-terminal", sessionId: SESSION }));
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("terminal-observation-content")).toBeNull();
    const subscribes = (): number => acknowledge.mock.calls.filter(([request]) => (request as { action: string }).action === "subscribe-terminal").length;
    expect(subscribes()).toBe(1);
    restored.rerender(<TerminalObservationHarness sessionId={SESSION} observe retryKey={1} />);
    await waitFor(() => expect(subscribes()).toBe(2));
    // Once hosted, transcript growth never tears the subscription down.
    restored.rerender(<TerminalObservationHarness sessionId={SESSION} observe retryKey={2} />);
    await act(async () => {});
    expect(subscribes()).toBe(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows localized subscription, host status and render acknowledgement failures in the same slot", async () => {
    acknowledge.mockResolvedValueOnce({ ok: false, error: "bad-request" });
    const failed = render(<TerminalObservationHarness sessionId={SESSION} observe />);
    await screen.findByRole("alert");
    expect(screen.getByRole("alert").textContent).toBe("에이전트 터미널 활동을 표시하지 못했습니다");
    failed.unmount();
    await open();
    await emit({ source: "terminal", actor: "agent", sessionId: SESSION, target: { id: TARGET, path: "agent-terminal" },
      seq: 1, ts: Date.now(), kind: "status", before: null, after: { code: "resync-required" } });
    expect(screen.getAllByTestId("terminal-observation-content")).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toBe("에이전트 터미널 활동을 다시 연결해야 합니다");
    acknowledge.mockResolvedValueOnce({ ok: false, error: "bad-request" });
    await emit(snapshot(2));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("에이전트 터미널 활동을 표시하지 못했습니다"));
    expect(screen.queryByTestId("terminal-observation-commands")).toBeNull();
  });

  it("rebinds a restored pane whose initial snapshot was revoked before it could be acknowledged", async () => {
    await open();
    acknowledge.mockResolvedValueOnce({ ok: false, error: "unauthorized" });
    acknowledge.mockImplementation(async (request: { action: string }): Promise<ObservationResponse> =>
      request.action === "subscribe-terminal"
        ? { ok: true, observation: { targetId: OTHER_TARGET, sessionId: SESSION, seq: 0 } }
        : { ok: true });
    await emit(snapshot(1, []));

    expect(screen.queryByRole("alert")).toBeNull();
    expect(acknowledge.mock.calls.filter(([request]) => request.action === "subscribe-terminal")).toHaveLength(2);
    await emit(snapshot(2, [command({ command: "retired snapshot" })]));
    expect(screen.queryByTestId("terminal-observation-content")).toBeNull();
    await emit(snapshot(1, [command()], { target: { id: OTHER_TARGET, path: "agent-terminal" } }));
    expect(screen.getAllByText("bun test")).toHaveLength(1);
    expect(acknowledge).toHaveBeenLastCalledWith({ action: "rendered", targetId: OTHER_TARGET, sessionId: SESSION, seq: 1 });
  });

  it("bounds snapshots waiting for the subscription reply and reports overload", async () => {
    acknowledge.mockImplementation(() => new Promise<ObservationResponse>(() => {}));
    render(<TerminalObservationHarness sessionId={SESSION} observe />);
    await emit(...Array.from({ length: OBSERVATION_LIMITS.maxViews + 1 }, (_, index) => snapshot(index + 1, [command()], { target: { id: `pending-${index}`, path: "agent-terminal" } })));
    expect(screen.getByRole("alert").textContent).toBe("에이전트 터미널 활동을 다시 연결해야 합니다");
  });

  it("marks transports that provide output only at completion without claiming streaming", async () => {
    await open();
    await emit(snapshot(1, [command({ outputAvailability: "on-completion" })]));
    expect(screen.getByTestId("terminal-observation-command-row").textContent).toContain("완료 시 출력 제공");
  });

  it("ignores a synthetic click on the command handoff button", async () => {
    const openTerminal = vi.fn();
    const unregister = handleTerminalAtRequests(openTerminal);
    try {
      await open();
      await emit(snapshot(1, [command({ canPrefill: true, status: "completed" })]));
      fireEvent.click(screen.getByRole("button", { name: ko["terminalObservation.openInTerminal"] }));
      expect(openTerminal).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });
});


describe("conversation-owned inline terminal commands", () => {
  const entries: ChatEntry[] = [
    { kind: "user", text: "first turn", createdAt: 100 },
    { kind: "tool_group", groupId: "first-group", groupIds: ["first-group"], status: "done", tools: [{ toolUseId: "tool-one", name: "bash", displayOrder: 0, status: "done" }] },
    { kind: "assistant", text: "first answer", phase: "final", createdAt: 200 },
    { kind: "user", text: "second turn", createdAt: 400 },
    { kind: "tool_group", groupId: "second-group", groupIds: ["second-group"], status: "done", tools: [{ toolUseId: "tool-two", name: "bash", displayOrder: 0, status: "done" }] },
    { kind: "assistant", text: "second answer", phase: "final", createdAt: 450 },
  ];
  const openWork = () => {
    for (const group of screen.getAllByTestId("work-group")) fireEvent.click(within(group).getAllByRole("button")[0]!);
  };
  const shownCommands = () => screen.queryAllByTestId("terminal-observation-command-row").map((row) => row.getAttribute("data-command-id"));

  describe("folding with the turn's work", () => {
    const turn = (done: boolean): ChatEntry[] => [
      { kind: "user", text: "build it", createdAt: 100 },
      { kind: "tool_group", groupId: "g", groupIds: ["g"], status: done ? "done" : "running",
        tools: [{ toolUseId: "tool-one", name: "bash", displayOrder: 0, status: done ? "done" : "running" }] },
      ...(done ? [{ kind: "assistant", text: "built", phase: "final", createdAt: 200 } as ChatEntry] : []),
    ];
    const chat = (done: boolean) => <TooltipProvider><TranscriptRenderer entries={turn(done)} streaming={!done} currentSessionId={SESSION} observeTerminal /></TooltipProvider>;
    const start = async () => {
      const view = render(chat(false));
      await waitFor(() => expect(acknowledge).toHaveBeenCalledWith({ action: "subscribe-terminal", sessionId: SESSION }));
      await emit(snapshot(1));
      expect(shownCommands()).toEqual(["command-one"]);
      return view;
    };
    const done = { status: "completed", exitCode: 0, finishedAt: Date.now(), durationMs: 900, canPrefill: true } as const;

    it("keeps a finished command while the turn runs, folds it with the work and shows it again with the work", async () => {
      const view = await start();
      await emit(snapshot(2, [command(done)]));
      expect(shownCommands()).toEqual(["command-one"]);
      view.rerender(chat(true));
      expect(screen.queryByTestId("terminal-observation-content")).toBeNull();
      openWork();
      expect(shownCommands()).toEqual(["command-one"]);
      expect(screen.getByRole("button", { name: ko["terminalObservation.openInTerminal"] })).toBeTruthy();
      openWork();
      expect(shownCommands()).toEqual([]);
    });

    it("keeps a background command and folds it when it finishes after the turn", async () => {
      const view = await start();
      await emit(snapshot(2, [command({ backgroundShellId: "shell-one" })]));
      view.rerender(chat(true));
      expect(shownCommands()).toEqual(["command-one"]);
      expect(screen.getByTestId("terminal-observation-status").textContent).toBe(ko["terminalObservation.backgroundRunning"]);
      await emit(snapshot(3, [command(done)]));
      expect(shownCommands()).toEqual([]);
    });

    it.each([
      ["failed", { status: "failed", exitCode: 1 }],
      ["cancelled", { status: "cancelled" }],
      ["interrupted", { status: "interrupted" }],
      ["not known to have stopped", { status: "completed", cleanupUnverified: true }],
    ] as const)("keeps a command that is %s", async (_name, end) => {
      const view = await start();
      await emit(snapshot(2, [command({ ...done, ...end }), command({ ...done, id: "fine" })]));
      view.rerender(chat(true));
      expect(shownCommands()).toEqual(["command-one"]);
    });

    it("leaves a command whose details the person opened until they fold the work themselves", async () => {
      const view = await start();
      const row = screen.getByTestId<HTMLDetailsElement>("terminal-observation-command-row");
      row.open = true;
      fireEvent(row, new Event("toggle"));
      await emit(snapshot(2, [command(done)]));
      view.rerender(chat(true));
      expect(shownCommands()).toEqual(["command-one"]);
      row.open = false;
      fireEvent(row, new Event("toggle"));
      expect(shownCommands()).toEqual(["command-one"]);
      openWork();
      openWork();
      expect(shownCommands()).toEqual([]);
    });
  });

  it("places commands beside their turns and schedule records between turns", async () => {
    render(<TooltipProvider><TranscriptRenderer
      entries={entries}
      streaming={false}
      currentSessionId={SESSION}
      observeTerminal
      onOpenRoutine={vi.fn()}
      scheduleRunRecords={[{
        kind: "schedule-run", id: "record", title: "Daily digest", recordedAt: 300,
        run: { routineId: "digest", firedAt: "2026-12-04T00:00:00.000Z", status: "done" },
      }, {
        kind: "schedule-run", id: "latest", title: "Latest digest", recordedAt: 500,
        run: { routineId: "digest", firedAt: "2026-12-04T00:01:00.000Z", status: "done" },
      }]}
    /></TooltipProvider>);
    await waitFor(() => expect(acknowledge).toHaveBeenCalledWith({ action: "subscribe-terminal", sessionId: SESSION }));
    await emit(snapshot(1, [
      command({ command: "first-command", status: "completed", exitCode: 0 }),
      command({ id: "second", toolUseId: "tool-two", turnId: "turn-two", command: "second-command", status: "failed", exitCode: 7,
        route: { kind: "host", reason: "explicit-host" }, canPrefill: true }),
      command({ id: "refused", toolUseId: "refused-tool", command: "refused-command", status: "not-run",
        route: { kind: "not-run", reason: "denied" } }),
      command({ id: "foreign", toolUseId: "not-in-transcript", command: "foreign-command" }),
    ]));
    expect(shownCommands()).toEqual(["second", "refused"]);
    openWork();
    const rows = screen.getAllByTestId("terminal-observation-command-row");
    expect(rows).toHaveLength(3);
    const [first, second, refused] = rows;
    expect(first?.textContent).toContain("first-command");
    expect(second?.textContent).toContain("second-command");
    expect(refused?.textContent).toContain("refused-command");
    const record = screen.getByText(/Daily digest/);
    const latestRecord = screen.getByText(/Latest digest/);
    expect(first && first.compareDocumentPosition(record) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("first answer").compareDocumentPosition(record) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(record.compareDocumentPosition(screen.getByText("second turn")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("second answer").compareDocumentPosition(latestRecord) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("foreign-command")).toBeNull();
    expect(acknowledge.mock.calls.filter(([request]) => request.action === "subscribe-terminal")).toHaveLength(1);
    const summary = second?.querySelector("summary");
    expect(summary?.textContent).toContain("7");
    expect(summary?.textContent).toContain("/workspace/project");
    if (!second?.parentElement) throw new Error("Missing second command block");
    const secondBlock = within(second.parentElement);
    expect(secondBlock.getByText(`${ko["commandRoute.host"]} · ${ko["commandRoute.reason.explicit-host"]}`)).toBeTruthy();
    expect(secondBlock.getByRole("button", { name: ko["terminalObservation.openInTerminal"] })).toBeTruthy();
  });

  it("says how a command ran on the command, not again on its tool row", async () => {
    render(<TooltipProvider><TranscriptRenderer entries={entries} streaming={false} currentSessionId={SESSION} observeTerminal /></TooltipProvider>);
    await waitFor(() => expect(acknowledge).toHaveBeenCalledWith({ action: "subscribe-terminal", sessionId: SESSION }));
    expect(screen.queryByTestId("tool-sandbox")).toBeNull();
    await emit(snapshot(1, [
      command({ status: "completed", exitCode: 0 }),
      command({ id: "second", toolUseId: "tool-two", turnId: "turn-two", status: "completed", exitCode: 0, sandbox: { mode: "unconfined", detail: "explicit-host" } }),
    ]));
    openWork();
    expect(screen.getAllByTestId("tool-row-header")).toHaveLength(2);
    expect(screen.queryByTestId("tool-sandbox")).toBeNull();
    expect(screen.getAllByTestId("terminal-isolated-identity")).toHaveLength(1);
    expect(screen.getAllByTestId("terminal-approved-host-identity")).toHaveLength(1);
  });

  it("keeps the output of a command open while its row is out of the page", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const later: ChatEntry[] = Array.from({ length: 100 }, (_, i) => ({ kind: "user", text: `later ${i}`, messageId: `l${i}` }));
    const { unmount } = render(<TooltipProvider><TranscriptRenderer entries={[...entries, ...later]} streaming={false} currentSessionId={SESSION}
      observeTerminal windowing={{ viewport: { current: host }, hidden: false }} /></TooltipProvider>, { container: host });
    try {
      await waitFor(() => expect(acknowledge).toHaveBeenCalledWith({ action: "subscribe-terminal", sessionId: SESSION }));
      await emit(snapshot(1, [command({ status: "completed", exitCode: 0 })]));
      const row = () => screen.queryByTestId<HTMLDetailsElement>("terminal-observation-command-row");
      act(() => windowNavigation(host)?.around(1));
      openWork();
      await act(async () => {
        row()?.querySelector("summary")?.click();
        await new Promise((done) => setTimeout(done)); // The details element reports its change in a later task.
      });
      act(() => windowNavigation(host)?.latest());
      expect(row()).toBeNull();
      act(() => windowNavigation(host)?.around(1));
      expect(row()?.open).toBe(true);
    } finally {
      unmount();
      host.remove();
    }
  });

  it("releases while hidden, subscribes afresh when shown again and keeps expanded rows", async () => {
    const view = (observe: boolean) => <TooltipProvider><TranscriptRenderer entries={entries} streaming={false} currentSessionId={SESSION} observeTerminal={observe} /></TooltipProvider>;
    const subscriptions = () => acknowledge.mock.calls.filter(([request]) => request.action === "subscribe-terminal").length;
    const { rerender } = render(view(true));
    await waitFor(() => expect(subscriptions()).toBe(1));
    await emit(snapshot(1, [command({ command: "first-command", status: "completed", exitCode: 0, outputTail: "kept output\n" })]));
    openWork();
    const row = screen.getByTestId("terminal-observation-command-row") as HTMLDetailsElement;
    fireEvent.click(row.querySelector("summary")!);
    expect(row.open).toBe(true);
    rerender(view(false));
    await waitFor(() => expect(acknowledge).toHaveBeenCalledWith({ action: "release", targetId: TARGET, sessionId: SESSION, seq: 0 }));
    expect(listeners.size).toBe(0);
    rerender(view(true));
    await waitFor(() => expect(subscriptions()).toBe(2));
    await emit(snapshot(2, [command({ command: "first-command", status: "completed", exitCode: 0, outputTail: "kept output\n" })]));
    const shown = screen.getByTestId("terminal-observation-command-row") as HTMLDetailsElement;
    expect(shown).toBe(row);
    expect(shown.open).toBe(true);
    expect(within(shown).getByTestId("terminal-observation-output").textContent).toContain("kept output");
  });

  it("labels confined and explicitly approved host commands with their actual execution domain", async () => {
    await open();
    await emit(snapshot(1, [command(), command({ id: "host", toolUseId: "host-tool", command: "approved-host-command", sandbox: { mode: "unconfined", detail: "approved host execution" } })]));
    expect(screen.getByTestId("terminal-isolated-identity").textContent).toBe("에이전트 (격리)");
    expect(screen.getByTestId("terminal-approved-host-identity").textContent).toBe("에이전트 (승인된 호스트 명령)");
    // The domain is carried by the labelled chip in its own colour, not a 4px side bar on the row.
    expect(screen.getByTestId("terminal-isolated-identity").className).toContain("text-agent");
    expect(screen.getByTestId("terminal-approved-host-identity").className).toContain("text-primary");
    expect(screen.getByTestId("terminal-isolated-identity").closest("li")!.className).not.toContain("border-l-");
  });
});
