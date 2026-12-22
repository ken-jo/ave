import "../../../../../../test/renderer/setup.js";
import { setLocale } from "../../../../../i18n/runtime.js";

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { deferred } from "../../../../../__tests__/support/deferred.js";
import { TranscriptView } from "../../../state/transcript-view.js";
import { ScheduleRunRecordLine } from "../ScheduleRunRecordLine.js";
import { ScheduleChatChip } from "../ScheduleChatChip.js";
import type { AveApi } from "../../../types.js";
import type { RoutineRecord } from "../../../../../shared/routines-types.js";
import { requiredFixture } from "../../../../../__tests__/support/required-fixture.js";
import { localIso } from "./schedule-test-helpers.js";

const CHAT = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaa1";
const OTHER = "bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbb2";

function routine(patch: Partial<RoutineRecord> = {}): RoutineRecord {
  return {
    id: "build",
    trigger: "schedule",
    execution: "llm-session",
    prePrompt: "check the nightly build",
    title: "빌드 상태 확인",
    schedule: { at: localIso("2026-11-05T09:00:00"), repeat: { kind: "daily" } },
    createdAt: localIso("2026-11-02T08:41:00"),
    createdBy: "agent",
    targetSessionId: CHAT,
    ...patch,
  };
}

function makeApi(routines: RoutineRecord[]) {
  const handlers: { started?: (p: { routineId: string; firedAt: string; title: string }) => void } = {};
  const api = {
    listRoutines: vi.fn(async () => ({ routines, invalid: [] })),
    updateRoutine: vi.fn(async (id: string) => ({ ok: true as const, routine: routines.find((r) => r.id === id)! })),
    pauseRoutine: vi.fn(async (id: string) => ({ ok: true as const, routine: routines.find((r) => r.id === id)! })),
    resumeRoutine: vi.fn(async (id: string) => ({ ok: true as const, routine: routines.find((r) => r.id === id)! })),
    triggerRoutineNow: vi.fn(async () => ({ ok: true })),
    removeRoutine: vi.fn(async () => ({ ok: true })),
    onRoutineFired: vi.fn(() => () => {}),
    onRoutineRunningStarted: vi.fn((handler: typeof handlers.started) => { handlers.started = handler; return () => {}; }),
    onRoutineRunningFinished: vi.fn(() => () => {}),
    onRoutineFailed: vi.fn(() => () => {}),
  };
  return { api: api as typeof api & AveApi, handlers };
}

/** Radix opens its menu on pointer down, not on click. */
function openMenu(chip: HTMLElement) {
  fireEvent.pointerDown(chip, { button: 0, ctrlKey: false, pointerType: "mouse" });
}

afterEach(() => { vi.useRealTimers(); });

describe("ScheduleChatChip", () => {
  it("shows only this chat's connected items, by repeat and time", async () => {
    const { api } = makeApi([routine(), routine({ id: "theirs", targetSessionId: OTHER }), routine({ id: "free", targetSessionId: undefined })]);
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    const chip = await view.findByTestId("schedule-chat-chip");
    expect(chip.textContent).toBe("스케줄 매일 09:00");
  });

  it("reads again when a turn ends or the chat comes back into view, so an item added meanwhile shows", async () => {
    const routines: RoutineRecord[] = [];
    const { api } = makeApi(routines);
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} refreshKey="streaming" onOpenRoutine={() => {}} />);
    await waitFor(() => expect(api.listRoutines).toHaveBeenCalledTimes(1));
    expect(view.queryByTestId("schedule-chat-chip")).toBeNull();
    routines.push(routine());
    view.rerender(<ScheduleChatChip api={api} sessionId={CHAT} refreshKey="idle" onOpenRoutine={() => {}} />);
    expect((await view.findByTestId("schedule-chat-chip")).textContent).toBe("스케줄 매일 09:00");
  });

  it("draws nothing for a chat with no connected item", async () => {
    const { api } = makeApi([routine({ targetSessionId: OTHER })]);
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    await waitFor(() => expect(api.listRoutines).toHaveBeenCalled());
    expect(view.queryByTestId("schedule-chat-chip")).toBeNull();
  });

  it("reads 스케줄 2, 멈춤, 실패 and 실행 중 for its other states", async () => {
    const two = makeApi([routine(), routine({ id: "second" })]);
    const v1 = render(<ScheduleChatChip api={two.api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    expect((await v1.findByTestId("schedule-chat-chip")).textContent).toBe("스케줄 2");
    v1.unmount();

    const paused = makeApi([routine({ pausedAt: localIso("2026-11-04T10:00:00"), pausedBy: "user" })]);
    const v2 = render(<ScheduleChatChip api={paused.api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    expect((await v2.findByTestId("schedule-chat-chip")).textContent).toBe("스케줄 멈춤");
    v2.unmount();

    const failedRun = makeApi([routine({ lastFailure: { firedAt: localIso("2026-11-04T09:00:00"), at: localIso("2026-11-04T09:01:00"), kind: "error", reason: "429" } })]);
    const v3 = render(<ScheduleChatChip api={failedRun.api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    expect((await v3.findByTestId("schedule-chat-chip")).textContent).toBe("스케줄 실패");
    v3.unmount();

    const live = makeApi([routine()]);
    const v4 = render(<ScheduleChatChip api={live.api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    await v4.findByTestId("schedule-chat-chip");
    act(() => live.handlers.started?.({ routineId: "build", firedAt: localIso("2026-11-05T09:00:00"), title: "x" }));
    await waitFor(() => expect(v4.getByTestId("schedule-chat-chip").textContent).toBe("스케줄 · 실행 중"));
  });

  it("shares Run now between the history row and chip until dispatch settles", async () => {
    const { api } = makeApi([routine()]);
    const first = deferred<{ ok: boolean }>();
    const second = deferred<{ ok: boolean }>();
    api.triggerRoutineNow.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const view = new TranscriptView(document, { tile: "a", scope: "main", lineage: CHAT });
    const record = { id: "record", kind: "schedule-run", title: "Daily", recordedAt: 10,
      run: { routineId: "build", firedAt: localIso("2026-11-04T09:00:00"), status: "done" } } as const;
    const tree = render(<>
      <ScheduleRunRecordLine record={record} target={CHAT} control={{ view, key: record.id }}
        onOpen={vi.fn()} onRun={id => api.triggerRoutineNow(id, CHAT)} />
      <ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={vi.fn()} />
    </>);
    const row = requiredFixture(tree.getByTestId("schedule-run-record").querySelector("button"));
    fireEvent.click(row);
    openMenu(await tree.findByTestId("schedule-chat-chip"));
    const item = await tree.findByRole("menuitem", { name: /지금 실행/ });
    expect(item).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(item);
    expect(api.triggerRoutineNow).toHaveBeenCalledExactlyOnceWith("build", CHAT);
    await act(async () => first.resolve({ ok: false }));
    fireEvent.click(item);
    expect(api.triggerRoutineNow).toHaveBeenCalledTimes(2);
    expect(row).toBeDisabled();
    fireEvent.click(row);
    await act(async () => second.resolve({ ok: true }));
    expect(api.triggerRoutineNow).toHaveBeenCalledTimes(2);
    expect(row).toBeEnabled();
  });

  it("applies each menu action at once through the schedule IPC", async () => {
    const { api } = makeApi([routine()]);
    const onOpenRoutine = vi.fn();
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={onOpenRoutine} />);
    const pick = async (name: RegExp) => {
      openMenu(await view.findByTestId("schedule-chat-chip"));
      fireEvent.click(await view.findByRole("menuitem", { name }));
    };
    await pick(/스케줄에서 보기/);
    expect(onOpenRoutine).toHaveBeenLastCalledWith("build");
    await pick(/지금 실행/);
    await waitFor(() => expect(api.triggerRoutineNow).toHaveBeenCalledWith("build", CHAT));
    await pick(/일시정지/);
    await waitFor(() => expect(api.pauseRoutine).toHaveBeenCalledWith("build"));
    await pick(/시각·프롬프트 편집/);
    expect(onOpenRoutine).toHaveBeenCalledTimes(2);
    await pick(/연결 해제/);
    await waitFor(() => expect(api.updateRoutine).toHaveBeenCalledWith("build", { targetSessionId: null }));
  });

  it("deletes with an undo notice and no confirm, and undo keeps the item", async () => {
    const { api } = makeApi([routine()]);
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    openMenu(await view.findByTestId("schedule-chat-chip"));
    fireEvent.click(await view.findByRole("menuitem", { name: /삭제/ }));
    const undo = await view.findByTestId("schedule-chip-undo");
    expect(view.queryByTestId("schedule-chat-chip")).toBeNull();
    fireEvent.click(undo.querySelector("button")!);
    expect(await view.findByTestId("schedule-chat-chip")).toBeTruthy();
    expect(api.removeRoutine).not.toHaveBeenCalled();
  });

  it("commits the delete when the undo window closes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { api } = makeApi([routine()]);
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    openMenu(await view.findByTestId("schedule-chat-chip"));
    fireEvent.click(await view.findByRole("menuitem", { name: /삭제/ }));
    await view.findByTestId("schedule-chip-undo");
    await act(async () => { vi.advanceTimersByTime(6_100); });
    await waitFor(() => expect(api.removeRoutine).toHaveBeenCalledWith("build"));
  });

  it("reads again every 30 seconds, so an item changed from the panel shows", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { api } = makeApi([routine()]);
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    await view.findByTestId("schedule-chat-chip");
    const reads = api.listRoutines.mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(30_000); });
    expect(api.listRoutines.mock.calls.length).toBe(reads + 1);
  });

  it("commits a pending delete when the chat goes away", async () => {
    const { api } = makeApi([routine()]);
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    openMenu(await view.findByTestId("schedule-chat-chip"));
    fireEvent.click(await view.findByRole("menuitem", { name: /삭제/ }));
    await view.findByTestId("schedule-chip-undo");
    view.unmount();
    expect(api.removeRoutine).toHaveBeenCalledWith("build");
  });

  it("commits a pending delete and drops its undo when the tile shows another chat", async () => {
    const { api } = makeApi([routine(), routine({ id: "other-chat", targetSessionId: OTHER })]);
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    openMenu(await view.findByTestId("schedule-chat-chip"));
    fireEvent.click(await view.findByRole("menuitem", { name: /삭제/ }));
    await view.findByTestId("schedule-chip-undo");
    view.rerender(<ScheduleChatChip api={api} sessionId={OTHER} onOpenRoutine={() => {}} />);
    expect(api.removeRoutine).toHaveBeenCalledWith("build");
    expect(view.queryByTestId("schedule-chip-undo")).toBeNull();
    expect(await view.findByTestId("schedule-chat-chip")).toBeTruthy();
  });

  it("clears an error notice on the next successful read and on another chat", async () => {
    const { api } = makeApi([routine(), routine({ id: "other-chat", targetSessionId: OTHER })]);
    api.triggerRoutineNow.mockResolvedValue({ ok: false, error: "routine-not-found" } as never);
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} refreshKey="a" onOpenRoutine={() => {}} />);
    const fail = async () => {
      openMenu(await view.findByTestId("schedule-chat-chip"));
      fireEvent.click(await view.findByRole("menuitem", { name: /지금 실행/ }));
      await view.findByTestId("schedule-chip-notice");
    };
    await fail();
    view.rerender(<ScheduleChatChip api={api} sessionId={CHAT} refreshKey="b" onOpenRoutine={() => {}} />);
    await waitFor(() => expect(view.queryByTestId("schedule-chip-notice")).toBeNull());
    await fail();
    view.rerender(<ScheduleChatChip api={api} sessionId={OTHER} refreshKey="b" onOpenRoutine={() => {}} />);
    expect(view.queryByTestId("schedule-chip-notice")).toBeNull();
  });
});

describe("connected schedule results", () => {
  const firedAt = localIso("2026-11-04T09:00:00");
  const run = { routineId: "build", firedAt };
  const cases: Array<[string, Partial<RoutineRecord>, boolean, RegExp]> = [
    ["success", { runs: [{ ...run, status: "done" }] }, false, /완료/],
    ["completed pre-upgrade one-shot", {
      schedule: { at: firedAt }, dismissedAt: firedAt, lastFiredAt: firedAt,
      runs: [{ ...run, status: "done", sessionId: CHAT }],
    }, false, /완료/],
    ["failure", { runs: [{ ...run, status: "failed", reason: "429" }], lastFailure: { kind: "error", firedAt, at: firedAt, reason: "429" } }, false, /최근 실행 실패: 429/],
    ["blocked", {
      runs: [{ ...run, status: "failed", reason: "routine-tool-calls-blocked" }],
      lastFailure: { kind: "error", firedAt, at: firedAt, reason: "routine-tool-calls-blocked" },
    }, false, /최근 실행 확인 필요: 이번 실행이 시도한 작업이 모두 차단되어/],
    ["skip", { runs: [{ ...run, status: "skipped", reason: { code: "chat-busy" } }] }, false, /건너뛰었습니다/],
    ["running", {}, true, /이 대화에서 실행 중/],
    ["never run", {}, false, /아직 실행하지 않았습니다/],
  ];
  it.each(cases)("shows the %s state in the last result", async (_label, patch, running, expected) => {
    const { api, handlers } = makeApi([routine(patch)]);
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    const chip = await view.findByTestId("schedule-chat-chip");
    if (running) act(() => handlers.started?.({ routineId: "build", firedAt, title: "Build" }));
    openMenu(chip);
    expect((await view.findByTestId("schedule-last-result")).textContent).toMatch(expected);
    if (patch.runs?.[0]?.status === "done" || patch.runs?.[0]?.status === "skipped") {
      expect(chip.querySelector('[title="최근 결과"]')).not.toBeNull();
    }
  });

  it("calls a fire stopped on an approval or an allow rule needs-you, in the signal, and a broken run failed", async () => {
    const blocked = makeApi([routine({
      runs: [{ ...run, status: "failed", reason: "routine-approval-needed" }],
      lastFailure: { kind: "error", firedAt, at: firedAt, reason: "routine-approval-needed" },
    })]);
    const view = render(<ScheduleChatChip api={blocked.api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    const chip = await view.findByTestId("schedule-chat-chip");
    expect(chip.textContent).toContain("스케줄 확인 필요");
    expect(chip.getAttribute("data-signal")).toBe("routine");
    expect(chip.className).toContain("bg-signal-wash");
    expect(chip.className).not.toContain("text-destructive");
    view.unmount();
    const broken = makeApi([routine({ runs: [{ ...run, status: "failed", reason: "429" }], lastFailure: { kind: "error", firedAt, at: firedAt, reason: "429" } })]);
    const other = render(<ScheduleChatChip api={broken.api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    const failedChip = await other.findByTestId("schedule-chat-chip");
    expect(failedChip.textContent).toContain("스케줄 실패");
    expect(failedChip.getAttribute("data-signal")).toBeNull();
    expect(failedChip.className).toContain("text-destructive");
  });

  it("dismisses the current failure through the schedule acknowledgement and retains the latest four history rows", async () => {
    const runs = Array.from({ length: 5 }, (_, i) => ({
      ...run, firedAt: new Date(Date.parse(firedAt) - (4 - i) * 60_000).toISOString(), status: "failed" as const, reason: `failure ${i}`,
    }));
    const item = routine({ lastFiredAt: firedAt, runs, lastFailure: { kind: "error", firedAt, at: firedAt, reason: "failure 4" } });
    const { api } = makeApi([item]);
    api.acknowledgeRoutineFailure = vi.fn(async () => {
      delete item.lastFailure;
      return { ok: true as const };
    });
    const open = vi.fn();
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={open} />);
    const chip = await view.findByTestId("schedule-chat-chip");
    openMenu(chip);
    expect(view.getByTestId("schedule-recent-runs").querySelectorAll("li")).toHaveLength(4);
    expect(view.getByTestId("schedule-recent-runs").textContent).not.toContain("failure 0");
    fireEvent.click(view.getByRole("menuitem", { name: "확인함" }));
    await waitFor(() => expect(chip.textContent).toBe("스케줄 매일 09:00"));
    expect(api.acknowledgeRoutineFailure).toHaveBeenCalledExactlyOnceWith("build", firedAt);
    openMenu(chip);
    fireEvent.click(requiredFixture(view.getAllByRole("menuitem", { name: "보기" })[0]));
    expect(open).toHaveBeenCalledExactlyOnceWith("build");
  });
});

it("shows the latest skip separately from an older failure and clears the failure on acknowledgement", async () => {
  const failedAt = localIso("2026-11-04T09:00:00");
  const skippedAt = localIso("2026-11-05T09:00:00");
  const item = routine({
    lastFiredAt: skippedAt,
    lastSkippedReason: "chat-busy",
    lastFailure: { kind: "error", firedAt: failedAt, at: failedAt, reason: "Service unavailable" },
    runs: [
      { routineId: "build", firedAt: failedAt, status: "failed", reason: "Service unavailable" },
      { routineId: "build", firedAt: skippedAt, status: "skipped", reason: { code: "chat-busy" } },
    ],
  });
  const { api } = makeApi([item]);
  api.acknowledgeRoutineFailure = vi.fn(async () => {
    if (item.lastFailure) item.lastFailure.acknowledgedAt = skippedAt;
    return { ok: true as const };
  });
  const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={() => {}} />);
  const chip = await view.findByTestId("schedule-chat-chip");
  expect(chip.querySelector('[title="최근 결과"]')).not.toBeNull();
  openMenu(chip);
  expect(view.getByTestId("schedule-last-result").textContent).toContain("건너뛰었습니다");
  expect(view.getByTestId("schedule-previous-failure").textContent).toContain("Service unavailable");
  fireEvent.click(view.getByRole("menuitem", { name: "확인함" }));
  await waitFor(() => expect(api.listRoutines).toHaveBeenCalledTimes(3));
  expect(api.acknowledgeRoutineFailure).toHaveBeenCalledExactlyOnceWith("build", failedAt);
  openMenu(chip);
  expect(view.getByTestId("schedule-last-result").textContent).toContain("건너뛰었습니다");
  expect(view.queryByTestId("schedule-previous-failure")).toBeNull();
  expect(view.queryByRole("menuitem", { name: "확인함" })).toBeNull();
});

it.each([
  { locale: "ko", historical: "실행 실패", latest: "최근 실행 실패" },
  { locale: "en", historical: "Run failed", latest: "Last run failed" },
] as const)("labels a historical failure per run after a later success ($locale)", async ({ locale, historical, latest }) => {
  setLocale(locale);
  try {
    const failedAt = localIso("2026-11-04T09:00:00");
    const doneAt = localIso("2026-11-05T09:00:00");
    const { api } = makeApi([routine({
      lastFiredAt: doneAt,
      runs: [
        { routineId: "build", firedAt: failedAt, status: "failed", reason: "Service unavailable", owningChatId: CHAT },
        { routineId: "build", firedAt: doneAt, status: "done", owningChatId: CHAT },
      ],
    })]);
    const view = render(<ScheduleChatChip api={api} sessionId={CHAT} onOpenRoutine={() => {}} />);
    openMenu(await view.findByTestId("schedule-chat-chip"));
    const history = (await view.findByTestId("schedule-recent-runs")).textContent;
    expect(history).toContain(`${historical}: Service unavailable`);
    expect(history).not.toContain(latest);
    expect(view.getByTestId("schedule-last-result").textContent).not.toContain(historical);
  } finally {
    setLocale("ko");
  }
});
