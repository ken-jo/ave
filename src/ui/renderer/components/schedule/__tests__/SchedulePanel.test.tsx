import "../../../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { setLocale, t } from "../../../../../i18n/runtime.js";
import { formatMediumDateTime } from "../../../../../shared/format-time.js";
import { userEvent } from "@testing-library/user-event";
import { ScheduleChatChip } from "../ScheduleChatChip.js";
import { SchedulePanel } from "../SchedulePanel.js";
import { ScheduleItemPopover } from "../ScheduleItemPopover.js";
import type { AveApi } from "../../../types.js";
import type { RoutineOccurrence, RoutineRecord, RoutineRun } from "../../../../../shared/routines-types.js";
import { applyInstalledContent, resetInstalledContentForTests } from "../../../installed-content.js";
import type { AgentPluginRoutineTemplate } from "../../../../../shared/agent-plugin-routine-template.js";
import { deferred } from "../../../../../__tests__/support/deferred.js";
import { listRoutineOccurrences } from "../../../../../routines/occurrences.js";

const NOW = new Date(2026, 10, 4, 11, 20);
const at = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m).toISOString();

function routine(patch: Partial<RoutineRecord> = {}): RoutineRecord {
  return {
    id: "build",
    trigger: "schedule",
    execution: "llm-session",
    prePrompt: "check the build",
    title: "빌드 상태 확인",
    schedule: { at: at(5, 9), repeat: { kind: "daily" } },
    createdAt: at(2, 8, 41),
    createdBy: "user",
    ...patch,
  };
}

function makeApi(state: { routines: RoutineRecord[]; occurrences?: RoutineOccurrence[]; runs?: RoutineRun[]; running?: Array<{ routineId: string; firedAt: string }>; invalid?: Array<{ id: string; field: string; value: string; reason: "invalid-plugin-id" }>; chats?: Array<{ id: string; title: string }> }) {
  const api = {
    chatSessions: vi.fn(async () => ({ current: "", sessions: (state.chats ?? []).map((c) => ({ ...c, modifiedAt: at(3, 9), sessionKind: "main", family: "main" })) })),
    listRoutines: vi.fn(async () => ({ routines: state.routines, invalid: state.invalid ?? [] })),
    listRoutineOccurrences: vi.fn(async () => ({ ok: true as const, occurrences: state.occurrences ?? [], runs: state.runs ?? [], running: state.running ?? [] })),
    updateRoutine: vi.fn(async (id: string) => ({ ok: true as const, routine: state.routines.find((r) => r.id === id)! })),
    pauseRoutine: vi.fn(async (id: string) => ({ ok: true as const, routine: state.routines.find((r) => r.id === id)! })),
    resumeRoutine: vi.fn(async (id: string) => ({ ok: true as const, routine: state.routines.find((r) => r.id === id)! })),
    triggerRoutineNow: vi.fn(async () => ({ ok: true })),
    removeRoutine: vi.fn(async () => ({ ok: true })),
    listPluginCards: vi.fn(async () => []),
    addRoutine: vi.fn(async () => ({ ok: true, routine: routine() })),
    onRoutineFired: vi.fn(() => () => {}),
    onRoutinesChanged: vi.fn((_handler: () => void) => () => {}),
    onRoutineRunningStarted: vi.fn(() => () => {}),
    onRoutineRunningFinished: vi.fn(() => () => {}),
    onRoutineFailed: vi.fn(() => () => {}),
  };
  return api as typeof api & AveApi;
}

const project = { projectRoot: "/work/checkout", projectName: "checkout-service" };

describe("SchedulePanel", () => {
  it("shows the empty state with 스케줄 추가 and asks only for this project", async () => {
    const api = makeApi({ routines: [] });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    const empty = await view.findByTestId("schedule-empty");
    expect(empty.textContent).toContain("아직 스케줄이 없습니다");
    expect(within(empty).getByRole("button", { name: /스케줄 추가/ })).toBeTruthy();
    expect(api.listRoutines).toHaveBeenCalledWith({ projectRoot: "/work/checkout", includeCompletedConnected: true });
    expect(api.listRoutineOccurrences).toHaveBeenCalledWith({
      projectRoot: "/work/checkout",
      from: new Date(2026, 10, 2).toISOString(),
      to: new Date(2026, 10, 9).toISOString(),
    });
  });

  it("floats its empty card and its day add button on the floating elevation alone, with no border beside the shadow", async () => {
    const api = makeApi({ routines: [] });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    const empty = await view.findByTestId("schedule-empty");
    const floating = [empty.firstElementChild, view.getAllByTestId("schedule-day-add")[0]];
    for (const el of floating) {
      if (!(el instanceof HTMLElement)) throw new Error("no floating element");
      const tokens = el.className.split(/\s+/);
      expect(tokens).toEqual(expect.arrayContaining(["bg-popover", "shadow-[var(--elevation-floating)]"]));
      expect(tokens.filter((token) => /^border(?:-|$)|^shadow-e\d/.test(token))).toEqual([]);
    }
  });

  it("draws a fire stopped on an approval or an allow rule as needing you in the signal, and a broken run as failed", async () => {
    const api = makeApi({
      routines: [routine()],
      runs: [
        { routineId: "build", firedAt: at(2, 9), status: "failed", reason: "provider down" },
        { routineId: "build", firedAt: at(3, 9), status: "failed", reason: "routine-tool-calls-blocked" },
        { routineId: "build", firedAt: at(4, 9), status: "failed", reason: "routine-approval-needed" },
      ],
    });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    await waitFor(() => expect(view.getAllByTestId("schedule-chip")).toHaveLength(3));
    const [broken, blocked, approval] = view.getAllByTestId("schedule-chip") as [HTMLElement, HTMLElement, HTMLElement];
    expect([broken, blocked, approval].map((c) => c.getAttribute("data-status"))).toEqual(["failed", "needs-you", "needs-you"]);
    expect(broken.className).toContain("text-destructive");
    expect(broken.getAttribute("aria-label")).toContain("실패");
    for (const chip of [blocked, approval]) {
      expect(chip.className).toContain("bg-signal-wash");
      expect(chip.className).not.toContain("destructive");
      expect(chip.getAttribute("aria-label")).toContain("확인 필요");
      expect(chip.querySelector("svg.text-signal")).not.toBeNull();
    }
  });

  it("draws occurrences and past runs as chips with their status", async () => {
    const api = makeApi({
      routines: [routine()],
      occurrences: [{ routineId: "build", at: at(5, 9), status: "scheduled" }],
      runs: [{ routineId: "build", firedAt: at(3, 9), status: "failed", sessionId: "s1" }, { routineId: "build", firedAt: at(2, 9), status: "done" }],
    });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    await waitFor(() => expect(view.getAllByTestId("schedule-chip")).toHaveLength(3));
    expect(view.getAllByTestId("schedule-chip").map((c) => c.getAttribute("data-status"))).toEqual(["done", "failed", "scheduled"]);
    expect(view.queryByTestId("schedule-empty")).toBeNull();
  });

  it("draws no chip with a foreground fill or frame, tells done from scheduled by its icon, and keys the legend to the scheduled edge", async () => {
    const api = makeApi({
      routines: [routine()],
      occurrences: [{ routineId: "build", at: at(5, 9), status: "scheduled" }],
      runs: [{ routineId: "build", firedAt: at(3, 9), status: "failed", sessionId: "s1" }, { routineId: "build", firedAt: at(2, 9), status: "done" }],
    });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    await waitFor(() => expect(view.getAllByTestId("schedule-chip")).toHaveLength(3));
    const chips: Record<string, HTMLElement> = Object.fromEntries(view.getAllByTestId("schedule-chip").map((c) => [c.getAttribute("data-status") ?? "", c]));
    for (const [status, chip] of Object.entries(chips)) {
      expect(chip.className, status).not.toMatch(/border-foreground|bg-foreground|border-primary|border-muted-foreground|border-2/);
    }
    // Done and scheduled no longer share an icon: the edge is not the only cue between them.
    const icon = (status: string) => chips[status]?.querySelector("svg")?.getAttribute("class") ?? "";
    expect(icon("done")).not.toBe(icon("scheduled"));
    // The failed chip keeps its danger edge.
    expect(chips.failed?.className).toContain("border-destructive");
    const swatch = view.getByTestId("schedule-legend-swatch").className.split(/\s+/);
    for (const token of ["border-dashed", "border-border-strong"]) {
      expect(swatch).toContain(token);
      expect(chips.scheduled?.className.split(/\s+/)).toContain(token);
    }
    // The open view is the raised plate, not a 2px underline.
    const open = view.getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true");
    expect(open?.className.split(/\s+/)).toContain("shadow-(--depth-raise)");
  });

  it("edits from the chip popover; 저장 waits for a change", async () => {
    const api = makeApi({ routines: [routine()], occurrences: [{ routineId: "build", at: at(5, 9), status: "scheduled" }] });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const popover = await view.findByTestId("schedule-item-popover");
    const save = within(popover).getByRole("button", { name: "저장" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect(within(popover).getByTestId("schedule-provenance").textContent).toContain("직접 추가");
    fireEvent.change(within(popover).getByTestId("schedule-edit-prompt"), { target: { value: "check it twice" } });
    await act(async () => { fireEvent.click(save); });
    expect(api.updateRoutine).toHaveBeenCalledWith("build", { prePrompt: "check it twice" });
  });

  it.each([[undefined, false], ["a".repeat(64), true]] as const)("saves an unchanged text that holds an own address, once (saved before: %s)", async (personPromptDigest, disabled) => {
    const text = "check http://localhost:3000";
    const api = makeApi({ routines: [routine({ prePrompt: text, ...(personPromptDigest ? { personPromptDigest } : {}) })], occurrences: [{ routineId: "build", at: at(5, 9), status: "scheduled" }] });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const save = within(await view.findByTestId("schedule-item-popover")).getByRole("button", { name: "저장" }) as HTMLButtonElement;
    expect(save.disabled).toBe(disabled);
    if (disabled) return;
    await act(async () => { fireEvent.click(save); });
    expect(api.updateRoutine).toHaveBeenCalledWith("build", { prePrompt: text });
  });

  it("offers the files switch on a schedule that exists, off until the person turns it on", async () => {
    const api = makeApi({ routines: [routine({ projectRoot: project.projectRoot })], occurrences: [{ routineId: "build", at: at(5, 9), status: "scheduled" }] });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const popover = await view.findByTestId("schedule-item-popover");
    const toggle = within(popover).getByRole("switch", { name: "이 프로젝트의 파일을 고칠 수 있음" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await act(async () => { fireEvent.click(within(popover).getByRole("button", { name: "저장" })); });
    expect(api.updateRoutine).toHaveBeenCalledWith("build", { changesProjectFiles: true });
  });

  it("shares Run now for a missed one-shot after the chat is relinked", async () => {
    const missed = routine({ schedule: { at: at(3, 9) }, resumedAt: at(4, 8), targetSessionId: "old" });
    const api = makeApi({
      routines: [missed],
      occurrences: [{ routineId: "build", at: at(3, 9), status: "missed" }],
    });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    const chip = await view.findByTestId("schedule-chip");
    expect(chip.getAttribute("data-status")).toBe("missed");
    fireEvent.click(chip);
    const popover = await view.findByTestId("schedule-item-popover");
    expect(within(popover).getByTestId("schedule-missed-note").textContent).toContain("저절로 실행되지 않으니");
    const pending = deferred<{ ok: boolean }>();
    api.triggerRoutineNow.mockImplementationOnce(() => pending.promise);
    api.listRoutines.mockResolvedValue({ routines: [{ ...missed, targetSessionId: "new" }], invalid: [] });
    render(<ScheduleChatChip api={api} sessionId="new" onOpenRoutine={vi.fn()} />);
    const run = within(popover).getByRole("button", { name: t("routinePanel.triggerNowButton") });
    fireEvent.click(run);
    expect(run).toBeDisabled();
    fireEvent.click(run);
    fireEvent.pointerDown(await view.findByTestId("schedule-chat-chip"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    const item = await view.findByRole("menuitem", { name: name => name.startsWith(t("schedulePanel.chipRunNow")) });
    fireEvent.click(item);
    await act(async () => pending.resolve({ ok: true }));
    expect(api.triggerRoutineNow).toHaveBeenCalledExactlyOnceWith("build");
    expect(run).toBeEnabled();
    fireEvent.click(item);
    expect(api.triggerRoutineNow).toHaveBeenLastCalledWith("build", "new");
  });

  it("pauses and resumes at once, without confirmation", async () => {
    const state: { routines: RoutineRecord[]; occurrences: RoutineOccurrence[] } = {
      routines: [routine()], occurrences: [{ routineId: "build", at: at(5, 9), status: "scheduled" }],
    };
    const api = makeApi(state);
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const pause = within(await view.findByTestId("schedule-item-popover")).getByRole("button", { name: /일시정지/ });
    // The store's answer after the pause: the refresh that follows it reads this.
    state.routines = [routine({ pausedAt: at(4, 11), pausedBy: "user" })];
    state.occurrences = [{ routineId: "build", at: at(5, 9), status: "paused" }];
    await act(async () => { fireEvent.click(pause); });
    expect(api.pauseRoutine).toHaveBeenCalledWith("build");
    await waitFor(() => expect(view.getByTestId("schedule-chip").getAttribute("data-status")).toBe("paused"));
    // The popover stays open on the paused item and now says so.
    const popover = await view.findByTestId("schedule-item-popover");
    await waitFor(() => expect(within(popover).queryByTestId("schedule-paused-note")).not.toBeNull());
    expect(within(popover).getByTestId("schedule-paused-note").textContent).toContain("내가 일시정지함");
    expect((within(popover).getByRole("button", { name: /지금 실행/ }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { fireEvent.click(within(popover).getByRole("button", { name: /다시 시작/ })); });
    expect(api.resumeRoutine).toHaveBeenCalledWith("build");
  });

  it("keeps Resume and rescheduling available from the original slot of an overdue paused one-shot", async () => {
    const state = { routines: [routine({ schedule: { at: at(3, 9) }, pausedAt: at(3, 8), pausedBy: "user" })] };
    const api = makeApi(state);
    api.listRoutineOccurrences.mockImplementation(async () => ({
      ok: true,
      occurrences: listRoutineOccurrences(state.routines, { from: Date.parse(at(2, 0)), to: Date.parse(at(9, 0)), now: NOW.getTime() }),
      runs: [],
      running: [],
    }));
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    const chip = await view.findByTestId("schedule-chip");
    expect(chip.dataset.status).toBe("missed");
    fireEvent.click(chip);
    const popover = within(await view.findByTestId("schedule-item-popover"));
    expect(popover.getByRole("button", { name: "다시 시작" })).toBeEnabled();
    fireEvent.change(popover.getByLabelText(t("routinePanel.dateLabel")), { target: { value: "2026-11-05" } });
    await act(async () => { fireEvent.click(popover.getByRole("button", { name: "저장" })); });
    expect(api.updateRoutine).toHaveBeenCalledWith("build", { schedule: { at: at(5, 9), repeat: { kind: "none" } } });
  });

  it("deletes at once with an undo toast; undo keeps it, otherwise it is removed when the panel closes", async () => {
    const api = makeApi({ routines: [routine()], occurrences: [{ routineId: "build", at: at(5, 9), status: "scheduled" }] });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-chip"));
    fireEvent.click(within(await view.findByTestId("schedule-item-popover")).getByRole("button", { name: /삭제/ }));
    expect(view.queryByTestId("schedule-chip")).toBeNull();
    // A click inside the popover must not reach the day column underneath and open 스케줄 추가.
    expect(view.queryByTestId("add-routine-modal")).toBeNull();
    const toast = view.getByTestId("schedule-undo-toast");
    fireEvent.click(await within(toast).findByRole("button", { name: "실행 취소" }));
    expect(view.getByTestId("schedule-chip")).toBeTruthy();
    expect(api.removeRoutine).not.toHaveBeenCalled();

    fireEvent.click(view.getByTestId("schedule-chip"));
    fireEvent.click(within(await view.findByTestId("schedule-item-popover")).getByRole("button", { name: /삭제/ }));
    expect(api.removeRoutine).not.toHaveBeenCalled();
    view.unmount();
    expect(api.removeRoutine).toHaveBeenCalledWith("build");
  });

  it("clicking an empty slot opens 스케줄 추가 at that time for this project", async () => {
    const api = makeApi({ routines: [routine()] });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    await waitFor(() => expect(api.listRoutines).toHaveBeenCalled());
    const thursday = view.getAllByTestId("schedule-day-column")[3]!;
    thursday.getBoundingClientRect = () => ({ top: 0, left: 0, right: 100, bottom: 1152, width: 100, height: 1152, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.click(thursday, { clientY: 11 * 48 + 5 });
    const modal = await view.findByTestId("add-routine-modal");
    expect(modal.textContent).toContain("스케줄 추가");
    expect((within(modal).getByDisplayValue("2026-11-05") as HTMLInputElement).value).toBe("2026-11-05");
    expect(within(modal).getByDisplayValue("11:00")).toBeTruthy();
    fireEvent.change(within(modal).getByTestId("pre-prompt-input"), { target: { value: "deploy check" } });
    await act(async () => { fireEvent.click(within(modal).getByRole("button", { name: "등록" })); });
    expect(api.addRoutine).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: "/work/checkout", prePrompt: "deploy check" }));
  });

  it("month view shows three lines a day, then +N with a day popover", async () => {
    const occurrences: RoutineOccurrence[] = [8, 9, 10, 13, 15].map((h) => ({ routineId: "build", at: at(5, h), status: "scheduled" }));
    const api = makeApi({ routines: [routine()], occurrences });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByRole("tab", { name: "월간" }));
    const more = await view.findByTestId("schedule-month-more");
    expect(more.textContent).toContain("+2");
    fireEvent.click(more);
    expect((await view.findByText(/11월 5일 \(목\) · 5개/))).toBeTruthy();
    expect(view.getByRole("button", { name: "이 날 일일 보기" })).toBeTruthy();
  });

  it("a refresh that moves `at` forward after a fire neither dirties the open form nor sends the old time back", async () => {
    const onSave = vi.fn(async () => null);
    const props = { recentRuns: [], running: false, onClose: () => {}, onSave, onPause: () => {}, onResume: () => {}, onRunNow: () => {}, onDelete: () => {} };
    const view = render(<ScheduleItemPopover {...props} routine={routine()} />);
    view.rerender(<ScheduleItemPopover {...props} routine={routine({ schedule: { at: at(6, 9), repeat: { kind: "daily" } }, lastFiredAt: at(5, 9) })} />);
    const save = view.getByRole("button", { name: "저장" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect((view.getByDisplayValue("2026-11-06") as HTMLInputElement).value).toBe("2026-11-06");
    fireEvent.change(view.getByPlaceholderText("데일리 리포트"), { target: { value: "새 제목" } });
    await act(async () => { fireEvent.click(save); });
    expect(onSave).toHaveBeenCalledWith({ title: "새 제목" });
  });

  it("day view: an item hidden behind +N opens from +N and from its row in the day list", async () => {
    const routines = ["a", "b", "c", "d"].map((id) => routine({ id, title: `항목 ${id}` }));
    const occurrences: RoutineOccurrence[] = routines.map((r) => ({ routineId: r.id, at: at(4, 14), status: "scheduled" }));
    const api = makeApi({ routines, occurrences });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByRole("tab", { name: "일일" }));
    fireEvent.click(await view.findByTestId("schedule-more"));
    const hidden = within(await view.findByTestId("schedule-more-list")).getByTestId("schedule-chip");
    expect(hidden.getAttribute("data-routine-id")).toBe("d");
    fireEvent.click(hidden);
    expect(within(await view.findByTestId("schedule-item-popover")).getByText("항목 d")).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(view.queryByTestId("schedule-item-popover")).toBeNull());

    const rows = view.getAllByTestId("schedule-day-list-row");
    fireEvent.click(rows[3]!);
    expect(within(await view.findByTestId("schedule-item-popover")).getByText("항목 d")).toBeTruthy();
  });

  it("month view: a chip shown in the cell and in the day popover opens only the popover that was used", async () => {
    const occurrences: RoutineOccurrence[] = [8, 9, 10, 13].map((h) => ({ routineId: "build", at: at(5, h), status: "scheduled" }));
    const api = makeApi({ routines: [routine()], occurrences });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByRole("tab", { name: "월간" }));
    fireEvent.click(await view.findByTestId("schedule-month-more"));
    const inPopover = (await view.findByText(/11월 5일 \(목\) · 4개/)).parentElement!;
    fireEvent.click(within(inPopover).getAllByTestId("schedule-chip")[0]!);
    await waitFor(() => expect(view.getAllByTestId("schedule-item-popover")).toHaveLength(1));
  });

  it("names a chip's state, adds from the keyboard, and moves between view tabs with the arrow keys", async () => {
    const api = makeApi({
      routines: [routine()],
      runs: [{ routineId: "build", firedAt: at(3, 9), status: "failed" }],
    });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    expect(await view.findByRole("button", { name: "09:00 빌드 상태 확인, 실패" })).toBeTruthy();

    fireEvent.click(view.getAllByTestId("schedule-day-add")[3]!);
    const modal = await view.findByTestId("add-routine-modal");
    expect(within(modal).getByDisplayValue("2026-11-05")).toBeTruthy();
    fireEvent.click(within(modal).getByRole("button", { name: /취소/ }));

    const week = view.getByRole("tab", { name: "주간" });
    const panel = view.getByRole("tabpanel");
    expect(week.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.getAttribute("aria-labelledby")).toBe(week.id);
    week.focus();
    fireEvent.keyDown(week, { key: "ArrowRight" });
    const month = view.getByRole("tab", { name: "월간" });
    expect(month.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(month);
    expect(week.tabIndex).toBe(-1);
  });

  it("keeps the open popover and the user's edits when its occurrence fires, and says so when the item is deleted", async () => {
    const state: Parameters<typeof makeApi>[0] = { routines: [routine()], occurrences: [{ routineId: "build", at: at(4, 14), status: "scheduled" }] };
    const api = makeApi(state);
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByRole("button", { name: "14:00 빌드 상태 확인, 예정" }));
    fireEvent.change(within(await view.findByTestId("schedule-item-popover")).getByTestId("schedule-edit-prompt"), { target: { value: "draft prompt" } });

    // The 14:00 occurrence fires: it becomes a run, and the next occurrence is tomorrow.
    state.occurrences = [{ routineId: "build", at: at(5, 14), status: "scheduled" }];
    state.runs = [{ routineId: "build", firedAt: new Date(2026, 10, 4, 14, 0, 3).toISOString(), status: "done" }];
    const fired = (api.onRoutineFired.mock.calls[0] as unknown as [() => void])[0];
    await act(async () => { fired(); });
    await waitFor(() => expect(view.getByRole("button", { name: /^14:00 빌드 상태 확인, 완료/ })).toBeTruthy());
    const popover = view.getByTestId("schedule-item-popover");
    expect((within(popover).getByTestId("schedule-edit-prompt") as HTMLTextAreaElement).value).toBe("draft prompt");

    // Deleted elsewhere (the agent): the popover closes with a notice, not silently.
    state.routines = [];
    await act(async () => { fired(); });
    await waitFor(() => expect(view.queryByTestId("schedule-item-popover")).toBeNull());
    expect(view.getByRole("alert").textContent).toContain("스케줄이 삭제되어 상세 창을 닫았습니다.");
  });

  it("week view: +N lists the hidden items and offers 이 날 일일 보기", async () => {
    const routines = ["a", "b", "c"].map((id) => routine({ id, title: `항목 ${id}` }));
    const api = makeApi({ routines, occurrences: routines.map((r) => ({ routineId: r.id, at: at(5, 14), status: "scheduled" as const })) });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-more"));
    const list = await view.findByTestId("schedule-more-list");
    expect(within(list).getByTestId("schedule-chip").getAttribute("data-routine-id")).toBe("c");
    fireEvent.click(view.getByRole("button", { name: "이 날 일일 보기" }));
    expect(view.getByRole("tab", { name: "일일" }).getAttribute("aria-selected")).toBe("true");
    expect(view.getByTestId("schedule-range-label").textContent).toContain("11월 5일");
  });

  it("an open +N list and the hidden item opened from it stay open when that item fires", async () => {
    const routines = ["a", "b", "c", "d"].map((id) => routine({ id, title: `항목 ${id}` }));
    const state: Parameters<typeof makeApi>[0] = { routines, occurrences: routines.map((r) => ({ routineId: r.id, at: at(4, 14), status: "scheduled" as const })) };
    const api = makeApi(state);
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByRole("tab", { name: "일일" }));
    fireEvent.click(await view.findByTestId("schedule-more"));
    fireEvent.click(within(await view.findByTestId("schedule-more-list")).getByTestId("schedule-chip"));
    expect(within(await view.findByTestId("schedule-item-popover")).getByText("항목 d")).toBeTruthy();

    state.occurrences = routines.filter((r) => r.id !== "d").map((r) => ({ routineId: r.id, at: at(4, 14), status: "scheduled" as const }));
    state.runs = [{ routineId: "d", firedAt: new Date(2026, 10, 4, 14, 0, 4).toISOString(), status: "done" }];
    const fired = (api.onRoutineFired.mock.calls[0] as unknown as [() => void])[0];
    await act(async () => { fired(); });
    await waitFor(() => expect(within(view.getByTestId("schedule-more-list")).getByTestId("schedule-chip").getAttribute("data-status")).toBe("done"));
    expect(within(view.getByTestId("schedule-item-popover")).getByText("항목 d")).toBeTruthy();
  });

  it("undoing a delete brings the item back without the edits that were open", async () => {
    const api = makeApi({ routines: [routine()], occurrences: [{ routineId: "build", at: at(5, 9), status: "scheduled" }] });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const popover = await view.findByTestId("schedule-item-popover");
    fireEvent.change(within(popover).getByTestId("schedule-edit-prompt"), { target: { value: "half-typed" } });
    fireEvent.click(within(popover).getByRole("button", { name: "삭제" }));
    fireEvent.click(await view.findByRole("button", { name: "실행 취소" }));
    fireEvent.click(await view.findByTestId("schedule-chip"));
    expect((within(await view.findByTestId("schedule-item-popover")).getByTestId("schedule-edit-prompt") as HTMLTextAreaElement).value).toBe("check the build");
  });

  it("shows a run already in progress when the panel opens", async () => {
    const api = makeApi({ routines: [routine()], runs: [{ routineId: "build", firedAt: at(4, 11, 15), status: "done" }], running: [{ routineId: "build", firedAt: at(4, 11, 15) }] });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    await waitFor(() => expect(view.getAllByTestId("schedule-chip").map((c) => c.getAttribute("data-status"))).toContain("running"));
  });

  it("shows held-back and missing-extension items above the grid with a delete", async () => {
    const api = makeApi({
      routines: [routine({ id: "missing", needsAttention: { missingPluginIds: ["missing-plugin"] }, lastSkippedReason: "plugins-missing" })],
      invalid: [{ id: "legacy-routine", field: "scope.pluginIds.ids", value: "Legacy.Plugin", reason: "invalid-plugin-id" }],
    });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    const invalid = await view.findByTestId("invalid-routine-row");
    expect(invalid.textContent).toContain("Legacy.Plugin");
    expect(view.getByTestId("schedule-attention-row").textContent).toContain("missing-plugin");
    await act(async () => { fireEvent.click(within(invalid).getByRole("button", { name: "삭제" })); });
    expect(api.removeRoutine).toHaveBeenCalledWith("legacy-routine");
  });

  it("names the template an item came from, and says when it is gone", async () => {
    const template: AgentPluginRoutineTemplate = { id: "daily", packageName: "writer-plugin", version: "1.0.0", title: "Daily draft",
      description: "Write a draft", trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } },
      execution: "llm-session", prePrompt: "Write the full draft" };
    const content = (templates: AgentPluginRoutineTemplate[]) => ({ fonts: [], routineTemplates: templates, broken: [] });
    const api = makeApi({
      routines: [routine({ source: "agent-plugin:writer-plugin:daily" })],
      occurrences: [{ routineId: "build", at: at(5, 9), status: "scheduled" }],
    });
    try {
      act(() => applyInstalledContent(content([template])));
      const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
      fireEvent.click(await view.findByTestId("schedule-chip"));
      expect((await view.findByTestId("schedule-template-note")).textContent).toContain("writer-plugin");
      act(() => applyInstalledContent(content([])));
      expect(view.getByTestId("schedule-template-note").textContent).toContain("더 이상 설치");
      view.unmount();
    } finally { resetInstalledContentForTests(); }
  });
});

describe("SchedulePanel focus target (확인 필요 → 스케줄에서 열기)", () => {
  it("opens the requested item's popover from its chip once loaded, then reports it consumed", async () => {
    const target = routine({ id: "target-routine", title: "평일 테스트", needsAttention: { missingPluginIds: ["mail"] }, lastSkippedReason: "plugins-missing" });
    const api = makeApi({ routines: [routine(), target], occurrences: [
      { routineId: "build", at: at(5, 9), status: "scheduled" },
      { routineId: "target-routine", at: at(5, 10), status: "scheduled" },
    ] });
    const onFocusConsumed = vi.fn();
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} focusRoutineId="target-routine" onFocusConsumed={onFocusConsumed} />);
    await waitFor(() => expect(onFocusConsumed).toHaveBeenCalledTimes(1));
    const popover = await view.findByTestId("schedule-item-popover");
    expect(within(popover).getByText("평일 테스트")).toBeTruthy();
  });

  it("focuses the attention row of a requested item with no chip in view", async () => {
    const api = makeApi({ routines: [routine({ id: "target-routine", needsAttention: { missingPluginIds: ["mail"] }, lastSkippedReason: "plugins-missing" })] });
    const onFocusConsumed = vi.fn();
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} focusRoutineId="target-routine" onFocusConsumed={onFocusConsumed} />);
    await waitFor(() => expect(onFocusConsumed).toHaveBeenCalledTimes(1));
    expect(document.activeElement?.getAttribute("data-testid")).toBe("schedule-attention-row");
    expect(view.queryByTestId("schedule-item-popover")).toBeNull();
  });

  it("opens a linked routine's archived result when its run is outside the calendar range", async () => {
    const firedAt = new Date(2026, 9, 19, 9).toISOString();
    const target = routine({
      id: "archived-schedule", title: "외부 범위 결과",
      targetSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      schedule: { at: firedAt, repeat: { kind: "none" } },
      lastFiredAt: firedAt, dismissedAt: firedAt,
      runs: [{ routineId: "archived-schedule", firedAt, status: "done" }],
    });
    const api = makeApi({ routines: [target] });
    const onFocusConsumed = vi.fn();
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} focusRoutineId={target.id} onFocusConsumed={onFocusConsumed} />);
    const detail = await view.findByTestId("schedule-item-popover");
    expect(within(detail).getByText("외부 범위 결과")).toBeTruthy();
    expect(within(detail).getByTestId("schedule-recent-runs").textContent).toContain("완료");
    expect(within(detail).getByTestId("schedule-edit-prompt").matches(":disabled")).toBe(true);
    expect(within(detail).getByTestId("schedule-chat-link").matches(":disabled")).toBe(true);
    expect(within(detail).getByRole("button", { name: "저장" }).matches(":disabled")).toBe(true);
    expect(within(detail).queryByRole("button", { name: "일시정지" })).toBeNull();
    expect(onFocusConsumed).toHaveBeenCalledTimes(1);
  });

  it("says a failed read instead of an empty schedule, offers no add, and keeps a focus request for the next read", async () => {
    const api = makeApi({ routines: [] });
    api.listRoutines.mockRejectedValueOnce(new Error("ipc down"));
    const onFocusConsumed = vi.fn();
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} focusRoutineId="target-routine" onFocusConsumed={onFocusConsumed} />);
    expect((await view.findByTestId("schedule-load-error")).textContent).toContain("스케줄을 불러오지 못했습니다: ipc down");
    expect(view.queryByTestId("schedule-empty")).toBeNull();
    expect(onFocusConsumed).not.toHaveBeenCalled();
    // The retry reads again; a read that succeeds clears the error and settles the request.
    fireEvent.click(within(view.getByTestId("schedule-load-error")).getByRole("button", { name: "다시 시도" }));
    await waitFor(() => expect(view.queryByTestId("schedule-load-error")).toBeNull());
    await waitFor(() => expect(onFocusConsumed).toHaveBeenCalledTimes(1));
    expect(view.getByTestId("schedule-empty")).toBeTruthy();
  });

  it("says a refused occurrences read too, never an empty schedule", async () => {
    const api = makeApi({ routines: [] });
    api.listRoutineOccurrences.mockResolvedValue({ ok: false, error: "store-unavailable" } as never);
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    expect((await view.findByTestId("schedule-load-error")).getAttribute("role")).toBe("alert");
    expect(view.queryByTestId("schedule-empty")).toBeNull();
  });

  it("consumes a request for an item that is gone without focusing anything", async () => {
    const api = makeApi({ routines: [] });
    const onFocusConsumed = vi.fn();
    render(<SchedulePanel api={api} project={project} now={() => NOW} focusRoutineId="gone" onFocusConsumed={onFocusConsumed} />);
    await waitFor(() => expect(onFocusConsumed).toHaveBeenCalledTimes(1));
    expect(document.activeElement?.getAttribute("data-routine-id")).toBeFalsy();
  });
});

describe("SchedulePanel — a schedule connected to a chat", () => {
  const CHAT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const chats = [{ id: CHAT, title: "릴리스 준비" }, { id: OTHER, title: "장애 회고" }];
  const occurrences: RoutineOccurrence[] = [{ routineId: "build", at: at(4, 14), status: "scheduled" }];

  it("marks a connected chip and names its chat in the day list", async () => {
    const api = makeApi({ routines: [routine({ targetSessionId: CHAT })], occurrences, chats });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByRole("tab", { name: "일일" }));
    const chip = await view.findByTestId("schedule-chip");
    expect(chip.getAttribute("data-connected")).toBe("true");
    expect(chip.getAttribute("aria-label")).toContain("대화에 연결");
    await waitFor(() => expect(view.getByTestId("schedule-day-list-row").textContent).toContain("대화에 연결: 릴리스 준비"));
    expect(api.chatSessions).toHaveBeenCalledWith({ kind: "main", projectRoot: "/work/checkout" });
  });

  it("connects, changes and unlinks the chat from the popover", async () => {
    const api = makeApi({ routines: [routine({ targetSessionId: CHAT })], occurrences, chats });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const popover = await view.findByTestId("schedule-item-popover");
    const field = await within(popover).findByTestId("schedule-chat-link") as HTMLSelectElement;
    await waitFor(() => expect(within(field).getByRole("option", { name: "장애 회고" })).toBeTruthy());
    expect(field.value).toBe(CHAT);
    fireEvent.change(field, { target: { value: OTHER } });
    await act(async () => { fireEvent.click(within(popover).getByRole("button", { name: "저장" })); });
    expect(api.updateRoutine).toHaveBeenLastCalledWith("build", { targetSessionId: OTHER });
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const again = await view.findByTestId("schedule-item-popover");
    fireEvent.change(within(again).getByTestId("schedule-chat-link"), { target: { value: "" } });
    await act(async () => { fireEvent.click(within(again).getByRole("button", { name: "저장" })); });
    expect(api.updateRoutine).toHaveBeenLastCalledWith("build", { targetSessionId: null });
  });

  it("explains a refused link in words, not the host's error code", async () => {
    const api = makeApi({ routines: [routine()], occurrences, chats });
    api.updateRoutine.mockResolvedValueOnce({ ok: false, error: "chat-not-found" } as never);
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const popover = await view.findByTestId("schedule-item-popover");
    const field = await within(popover).findByTestId("schedule-chat-link");
    await waitFor(() => expect(within(field).getByRole("option", { name: "릴리스 준비" })).toBeTruthy());
    fireEvent.change(field, { target: { value: CHAT } });
    await act(async () => { fireEvent.click(within(popover).getByRole("button", { name: "저장" })); });
    expect(within(popover).getByRole("alert").textContent).toBe("그 대화는 더 이상 없습니다.");
  });

  it("says 대화 없음 for an item whose chat was deleted, offers relink, unlink and delete, and does not run it now", async () => {
    // The panel's list may still name the deleted chat; the field reads 대화 없음 all the same.
    const api = makeApi({ routines: [routine({ targetSessionId: CHAT, orphanedAt: at(3, 10) })], occurrences: [{ routineId: "build", at: at(4, 14), status: "orphaned" }], chats });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const popover = await view.findByTestId("schedule-item-popover");
    expect(within(popover).getByTestId("schedule-orphaned-note").textContent).toContain("대화 없음");
    const field = within(popover).getByTestId("schedule-chat-link") as HTMLSelectElement;
    expect(field.value).toBe(CHAT);
    await waitFor(() => expect(within(field).getByRole("option", { name: "장애 회고" })).toBeTruthy());
    expect(field.selectedOptions[0]?.textContent).toBe("대화 없음");
    expect(within(field).queryByRole("option", { name: "릴리스 준비" })).toBeNull();
    expect((within(popover).getByRole("button", { name: "지금 실행" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(popover).getByRole("button", { name: "삭제" })).toBeTruthy();
  });

  it.each([
    ["finalizing", "schedulePanel.chatDeletionFinalizing"],
    ["failed", "schedulePanel.chatDeletionFailed"],
  ] as const)("shows the %s chat deletion state on a disconnected schedule", async (chatDeletionStatus, message) => {
    const api = makeApi({ routines: [routine({ chatDeletionStatus })], occurrences: [{ routineId: "build", at: at(4, 14), status: "orphaned" }], chats });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const popover = await view.findByTestId("schedule-item-popover");
    expect(within(popover).getByText(t(message))).toBeTruthy();
    expect((within(popover).getByTestId("schedule-chat-link") as HTMLSelectElement).selectedOptions[0]?.textContent)
      .toBe(t("schedulePanel.chatLinkMissing"));
    expect(within(popover).queryByRole("button", { name: t("schedulePanel.openChat") })).toBeNull();
    expect((within(popover).getByRole("button", { name: "지금 실행" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says when a fire was skipped because its chat was busy", async () => {
    const api = makeApi({ routines: [routine({ targetSessionId: CHAT, lastSkippedReason: "chat-busy", lastFiredAt: at(4, 9) })], occurrences, chats });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const popover = await view.findByTestId("schedule-item-popover");
    expect(within(popover).getByTestId("schedule-chat-busy-note").textContent).toContain("건너뛰었습니다");
  });

  it("adds an item connected to a chat, and a notification has no chat to connect", async () => {
    const api = makeApi({ routines: [routine()], chats });
    const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
    await waitFor(() => expect(api.listRoutines).toHaveBeenCalled());
    const thursday = view.getAllByTestId("schedule-day-column")[3]!;
    thursday.getBoundingClientRect = () => ({ top: 0, left: 0, right: 100, bottom: 1152, width: 100, height: 1152, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.click(thursday, { clientY: 11 * 48 + 5 });
    const modal = await view.findByTestId("add-routine-modal");
    const field = await within(modal).findByTestId("schedule-chat-link") as HTMLSelectElement;
    await waitFor(() => expect(within(field).getByRole("option", { name: "릴리스 준비" })).toBeTruthy());
    fireEvent.change(field, { target: { value: CHAT } });
    fireEvent.change(within(modal).getByTestId("pre-prompt-input"), { target: { value: "deploy check" } });
    fireEvent.change(within(modal).getAllByRole("combobox")[1]!, { target: { value: "notification-only" } });
    expect(field.disabled).toBe(true);
    fireEvent.change(within(modal).getAllByRole("combobox")[1]!, { target: { value: "llm-session" } });
    expect(field.disabled).toBe(false);
    await act(async () => { fireEvent.click(within(modal).getByRole("button", { name: "등록" })); });
    expect(api.addRoutine).toHaveBeenCalledWith(expect.objectContaining({ prePrompt: "deploy check", targetSessionId: CHAT }));
  });
});


it("shows recorded metrics on chips and the detail popover while older fires stay blank", async () => {
  const api = makeApi({ routines: [routine()], runs: [
    { routineId: "build", firedAt: at(3, 9), status: "failed", metrics: { startedAt: at(3, 9), durationMs: 192000, tokens: { input: 4000, output: 100, total: 4100 } } },
    { routineId: "build", firedAt: at(2, 9), status: "done" },
  ] });
  const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
  await waitFor(() => expect(view.getAllByTestId("schedule-chip")).toHaveLength(2));
  const chips = view.getAllByTestId("schedule-chip");
  expect(within(chips[0]!).queryByTestId("routine-run-metrics")).toBeNull();
  expect(within(chips[1]!).getByTestId("routine-run-metrics").textContent).toBe("3분 12초 · 4.1k 토큰");
  fireEvent.click(chips[1]!);
  const recent = await view.findByTestId("schedule-recent-runs");
  expect(within(recent).getAllByTestId("routine-run-metrics")).toHaveLength(1);
  expect(within(recent).getByTestId("routine-run-metrics").textContent).toBe("3분 12초 · 4.1k 토큰");
});

it.each(["{Enter}", "[Space]"])("guides a refused pointer attachment to keyboard approval with %s", async (key) => {
  const user = userEvent.setup();
  const api = makeApi({
    routines: [routine({
      execution: "template-run", attachmentId: "attached", lastTemplateSkip: {
        code: "tool-effect-unknown", tool: { stageId: "first", collection: "mcpReadOnlyTools", name: "lookup" },
      },
    })],
  });
  const scope = { kind: "project", projectRoot: project.projectRoot } as const;
  const template = { id: "report", name: "Report", scope, currentVersion: 2, createdAt: at(3, 9), updatedAt: at(4, 9) };
  const pin = { templateId: template.id, version: 2, graphHash: "a".repeat(64) };
  api.listWorkflowTemplates = vi.fn(async () => ({ ok: true as const, value: [template] }));
  api.getWorkflowTemplate = vi.fn(async () => ({ ok: true as const, value: { template, versions: [{ ...pin, stages: [] }] } })) as unknown as AveApi["getWorkflowTemplate"];
  const attach = vi.fn<AveApi["attachWorkflowTemplateSchedule"]>()
    .mockResolvedValueOnce({ ok: false, error: "user-keyboard-required" })
    .mockResolvedValueOnce({ ok: false, error: "scope-changed" });
  api.attachWorkflowTemplateSchedule = attach;
  const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
  expect((await view.findByRole("status")).textContent).toBe("건너뜀: lookup 사용 불가");
  expect(view.queryByText("다시 연결 필요")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "다시 연결" }));
  const dialog = await view.findByRole("dialog");
  await within(dialog).findByRole("option", { name: "Report" });
  const picker = within(dialog).getByRole("combobox", { name: t("workflowSchedule.template") });
  expect(picker).toHaveAttribute("data-size", "form");
  fireEvent.change(picker, { target: { value: template.id } });
  await within(dialog).findByText("버전 2");
  expect(within(dialog).getByText(project.projectRoot)).toBeTruthy();
  expect(api.attachWorkflowTemplateSchedule).not.toHaveBeenCalled();
  const approve = within(dialog).getByRole("button", { name: "승인하고 연결" });
  await user.click(approve);
  expect((await within(dialog).findByRole("alert")).textContent).toContain("Enter 또는 Space");
  expect(attach).toHaveBeenCalledOnce();

  within(dialog).getByRole("button", { name: "취소" }).focus();
  await user.tab();
  expect(document.activeElement).toBe(approve);
  await user.keyboard(key);
  expect(attach).toHaveBeenNthCalledWith(2, { ...pin, scheduleId: "build", expectedScope: scope });
  expect((await within(dialog).findByRole("alert")).textContent).toContain("범위");
});

it.each(["en", "ko"] as const)("shows the breaker reason and resumes a template schedule in %s", async locale => {
  setLocale(locale);
  const pausedAt = at(4, 10);
  const paused = routine({ execution: "template-run", attachmentId: "attached", pausedAt, pausedBy: "schedule-breaker" });
  const resumed = routine({ execution: "template-run", attachmentId: "attached" });
  const state = { routines: [paused], occurrences: [{ routineId: paused.id, at: at(5, 9), status: "paused" as const }] };
  const api = makeApi(state);
  const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
  try {
    // The date follows the UI language under test, not the OS locale.
    const reason = t("schedulePanel.pausedByScheduleBreaker", { when: formatMediumDateTime(pausedAt, locale) });
    await view.findByText(reason);
    expect(view.queryByRole("button", { name: t("workflowSchedule.runNow") })).toBeNull();
    fireEvent.click(await view.findByTestId("schedule-chip"));
    const popover = within(await view.findByRole("dialog"));
    expect(popover.getByText(reason)).toBeTruthy();
    state.routines = [resumed];
    await act(async () => { fireEvent.click(popover.getByRole("button", { name: t("schedulePanel.resume") })); });
    expect(api.resumeRoutine).toHaveBeenCalledExactlyOnceWith(paused.id);
    await waitFor(() => expect(view.queryByText(reason)).toBeNull());
    expect(view.getAllByRole("button", { name: t("workflowSchedule.runNow") }).length).toBeGreaterThan(0);
  } finally {
    view.unmount();
    setLocale("ko");
  }
});

it("updates a failed schedule row when the host writes the breaker pause", async () => {
  const attached = routine({ execution: "template-run", attachmentId: "attached", lastFailure: { kind: "error", firedAt: at(4, 9), at: at(4, 9), reason: "stage-failed" } });
  const state = { routines: [attached] };
  const api = makeApi(state);
  const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
  await view.findByText(t("workflowSchedule.failed"));
  expect(view.getByRole("button", { name: t("workflowSchedule.runNow") })).toBeEnabled();
  expect(api.onRoutinesChanged).toHaveBeenCalledOnce();
  const changed = api.onRoutinesChanged.mock.calls[0]?.[0];
  if (!changed) throw new Error("Missing routine change subscription");
  const stale = deferred<Awaited<ReturnType<typeof api.listRoutines>>>();
  api.listRoutines.mockReturnValueOnce(stale.promise);
  act(changed);
  const pausedAt = at(4, 10);
  state.routines = [{ ...attached, pausedAt, pausedBy: "schedule-breaker" }];
  await act(async () => { changed(); });
  await act(async () => { stale.resolve({ routines: [attached], invalid: [] }); });
  expect(view.getByText(t("schedulePanel.pausedByScheduleBreaker", { when: formatMediumDateTime(pausedAt, "ko") }))).toBeVisible();
  expect(view.getByRole("button", { name: t("schedulePanel.resume") })).toBeEnabled();
  expect(view.queryByRole("button", { name: t("workflowSchedule.runNow") })).toBeNull();
  view.unmount();
});

it.each(["en", "ko"] as const)("shows the pinned version requirement in %s", async locale => {
  setLocale(locale);
  const attached = routine({ execution: "template-run", attachmentId: "attached", templateAttention: "needs-new-version" });
  const api = makeApi({ routines: [attached] });
  const view = render(<SchedulePanel api={api} project={project} now={() => NOW} />);
  try {
    expect(await view.findByText(t("workflowSchedule.needsNewVersion"))).toBeVisible();
    expect(view.queryByText(t("workflowSchedule.needsReattach"))).toBeNull();
    expect(view.queryByRole("button", { name: t("workflowSchedule.runNow") })).toBeNull();
  } finally {
    view.unmount();
    setLocale("ko");
  }
});
