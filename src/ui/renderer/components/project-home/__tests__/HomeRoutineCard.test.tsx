// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AveApi } from "../../../types.js";
import type { InvalidRoutine, RoutineOccurrence, RoutineOccurrencesResult, RoutineRecord } from "../../../../../shared/routines-types.js";
import { HomeRoutineCard } from "../HomeRoutineCard.js";
import { useHomeSchedule } from "../use-home-data.js";

const NOW = new Date(2026, 11, 7, 14, 20);
const at = (hour: number, minute = 0) => new Date(2026, 11, 7, hour, minute).toISOString();

function routine(patch: Partial<RoutineRecord> & Pick<RoutineRecord, "id">): RoutineRecord {
  return {
    trigger: "schedule", execution: "llm-session", prePrompt: "summarize", createdAt: at(1),
    schedule: { at: at(8), repeat: { kind: "daily" } }, ...patch,
  };
}

function makeApi(state: {
  routines: RoutineRecord[];
  invalid?: InvalidRoutine[];
  occurrences?: RoutineOccurrence[];
  running?: Array<{ routineId: string; firedAt: string }>;
  occurrencesResult?: RoutineOccurrencesResult;
  listRoutines?: () => Promise<{ routines: RoutineRecord[]; invalid: InvalidRoutine[] }>;
}) {
  const api = {
    listRoutines: vi.fn(state.listRoutines ?? (async () => ({ routines: state.routines, invalid: state.invalid ?? [] }))),
    listRoutineOccurrences: vi.fn(async (): Promise<RoutineOccurrencesResult> => state.occurrencesResult ?? ({ ok: true as const, occurrences: state.occurrences ?? [], runs: [], running: state.running ?? [] })),
    onRoutinesChanged: vi.fn((_listener: () => void) => () => {}),
  };
  return api as typeof api & AveApi;
}

/** The card as the home mounts it: the home's one schedule read, handed in. */
function Card({ api, projectRoot, now = NOW, onOpenRoutine, onOpenSchedule }: {
  api: AveApi;
  projectRoot: string | undefined;
  now?: Date;
  onOpenRoutine: (routineId: string) => void;
  onOpenSchedule: () => void;
}) {
  const schedule = useHomeSchedule(api, projectRoot, now);
  return <HomeRoutineCard schedule={schedule} projectRoot={projectRoot} now={now} onOpenRoutine={onOpenRoutine} onOpenSchedule={onOpenSchedule} />;
}

const BRIEFING = routine({
  id: "briefing", title: "아침 브리핑", lastFiredAt: at(10),
  runs: [
    { routineId: "briefing", firedAt: at(8), status: "done" },
    { routineId: "briefing", firedAt: at(9), status: "failed", reason: "provider timeout" },
    { routineId: "briefing", firedAt: at(10), status: "skipped", reason: { code: "chat-busy" } },
  ],
});
const BLOCKED = routine({
  id: "blocked", title: "의존성 점검", lastFiredAt: at(11),
  runs: [{ routineId: "blocked", firedAt: at(11), status: "failed", reason: "routine-tool-calls-blocked" }],
  lastFailure: { kind: "error", reason: "routine-tool-calls-blocked", firedAt: at(11), at: at(11) },
});
const REVIEW = routine({ id: "review", title: "PR 리뷰 요약", lastFiredAt: at(12), runs: [{ routineId: "review", firedAt: at(12), status: "done" }] });

async function renderCard() {
  const api = makeApi({
    routines: [BRIEFING, BLOCKED, REVIEW],
    running: [{ routineId: "review", firedAt: at(14) }],
    occurrences: [{ routineId: "review", at: at(15), status: "scheduled" }, { routineId: "review", at: at(16), status: "scheduled" }],
  });
  const onOpenRoutine = vi.fn();
  const onOpenSchedule = vi.fn();
  const view = render(
    <Card api={api} projectRoot="/work/shop" onOpenRoutine={onOpenRoutine} onOpenSchedule={onOpenSchedule} />,
  );
  await waitFor(() => expect(view.getAllByTestId("home-routine-row")).toHaveLength(3));
  return { api, view, onOpenRoutine, onOpenSchedule };
}

const row = (id: string) => {
  const found = document.querySelector<HTMLElement>(`[data-testid="home-routine-row"][data-routine-id="${id}"]`);
  if (!found) throw new Error(`no row ${id}`);
  return within(found);
};

describe("HomeRoutineCard", () => {
  it("asks for this project's items and today's queue, one row per item, each track summarised in its real counts", async () => {
    const { api } = await renderCard();
    expect(api.listRoutines).toHaveBeenCalledWith({ projectRoot: "/work/shop" });
    // One read for the whole home: from today's midnight to an hour past now + 24 hours (the next-24-hours card's window).
    expect(api.listRoutineOccurrences).toHaveBeenCalledWith({ projectRoot: "/work/shop", from: new Date(2026, 11, 7).toISOString(), to: new Date(2026, 11, 8, 15).toISOString() });
    const briefing = row("briefing").getByTestId("home-routine-track");
    expect(briefing.getAttribute("aria-label")).toBe("아침 브리핑 실행: 완료 1, 확인 필요 0, 실패 1, 건너뜀 1, 실행 중 0, 예정 0. 트랙에는 최근 3개와 다음 예정 0개를 표시합니다");
    expect([...briefing.querySelectorAll("[data-run-state]")].map((mark) => mark.getAttribute("data-run-state"))).toEqual(["done", "failed", "skipped"]);
    const review = row("review").getByTestId("home-routine-track");
    expect(review.getAttribute("aria-label")).toBe("PR 리뷰 요약 실행: 완료 1, 확인 필요 0, 실패 0, 건너뜀 0, 실행 중 1, 예정 2. 트랙에는 최근 2개와 다음 예정 2개를 표시합니다");
    expect(review.getAttribute("data-depth")).toBe("sink");
    expect(review.getAttribute("data-depth-role")).toBe("track");
    // The empty slots stand ahead of the marks, so every track has the same 24 columns.
    expect(review.querySelector<HTMLElement>("[data-empty-slots]")?.style.gridColumn).toBe("span 20 / span 20");
    expect(review.querySelectorAll("[data-run-state]")).toHaveLength(4);
  });

  it("names each status in words: needs you as the signal pill, a failure with its count, running in the working tone", async () => {
    await renderCard();
    const blocked = row("blocked").getByTestId("home-routine-status");
    expect(blocked.textContent).toBe("확인 필요");
    expect(blocked.getAttribute("data-signal")).toBe("routine");
    expect(blocked.className).toContain("bg-signal-wash");
    expect(blocked.getAttribute("title")).toBe("이번 실행이 시도한 작업이 모두 차단되어 아무 작업도 하지 못했습니다.");
    const review = row("review").getByTestId("home-routine-status");
    expect(review.textContent).toBe("실행 중");
    expect(review.className).toContain("bg-muted");
    expect(review.getAttribute("data-signal")).toBeNull();
    expect(row("briefing").getByTestId("home-routine-status").textContent).toBe("정상");
  });

  it("is one tab stop per track; the arrow keys, Home and End walk its marks and each names its run", async () => {
    await renderCard();
    const track = row("briefing").getByTestId("home-routine-track");
    const marks = [...track.querySelectorAll<HTMLElement>("[data-run-state]")];
    expect(marks.map((mark) => mark.tabIndex)).toEqual([-1, -1, 0]);
    act(() => marks[2]?.focus());
    fireEvent.keyDown(track, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(marks[1]);
    expect(marks[1]?.getAttribute("aria-label")).toContain("실행 실패: provider timeout");
    fireEvent.keyDown(track, { key: "Home" });
    expect(document.activeElement).toBe(marks[0]);
    fireEvent.keyDown(track, { key: "End" });
    expect(document.activeElement).toBe(marks[2]);
    expect(marks.map((mark) => mark.tabIndex)).toEqual([-1, -1, 0]);
  });

  it("shows the focused or hovered mark's tooltip until Escape dismisses it, and the pointer can move onto the tooltip", async () => {
    await renderCard();
    const track = row("briefing").getByTestId("home-routine-track");
    const marks = [...track.querySelectorAll<HTMLElement>("[data-run-state]")];
    const tooltip = () => document.querySelector("[data-radix-popper-content-wrapper]")?.textContent ?? null;
    act(() => marks[2]?.focus());
    await waitFor(() => expect(tooltip()).toContain(marks[2]?.getAttribute("aria-label") ?? "-"));
    fireEvent.keyDown(track, { key: "Home" });
    await waitFor(() => expect(tooltip()).toContain(marks[0]?.getAttribute("aria-label") ?? "-"));
    fireEvent.keyDown(track, { key: "Escape" });
    await waitFor(() => expect(marks[0]?.getAttribute("data-state")).toBe("closed"));
    act(() => marks[0]?.blur());
    // Opened by the pointer alone (focus elsewhere), Escape still dismisses it.
    fireEvent.pointerEnter(marks[1] as HTMLElement);
    await waitFor(() => expect(marks[1]?.getAttribute("data-state")).not.toBe("closed"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(marks[1]?.getAttribute("data-state")).toBe("closed"));
    // The pointer crosses from the mark onto its tooltip: the tooltip stays; leaving both closes it.
    fireEvent.pointerLeave(marks[1] as HTMLElement);
    fireEvent.pointerEnter(marks[1] as HTMLElement);
    await waitFor(() => expect(marks[1]?.getAttribute("data-state")).not.toBe("closed"));
    fireEvent.pointerLeave(marks[1] as HTMLElement);
    fireEvent.pointerEnter(screen.getByTestId("run-mark-tooltip"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(marks[1]?.getAttribute("data-state")).not.toBe("closed");
    fireEvent.pointerLeave(screen.getByTestId("run-mark-tooltip"));
    await waitFor(() => expect(marks[1]?.getAttribute("data-state")).toBe("closed"));
  });

  it("keeps the tab stop on the same run when a refresh adds one", async () => {
    const routines = [BRIEFING];
    const api = makeApi({ routines });
    let changed: (() => void) | undefined;
    api.onRoutinesChanged.mockImplementation((listener: () => void) => { changed = listener; return () => {}; });
    const view = render(<Card api={api} projectRoot="/work/shop" onOpenRoutine={vi.fn()} onOpenSchedule={vi.fn()} />);
    await waitFor(() => expect(view.getAllByTestId("run-mark")).toHaveLength(3));
    const track = view.getByTestId("home-routine-track");
    act(() => view.getAllByTestId("run-mark")[2]?.focus());
    fireEvent.keyDown(track, { key: "ArrowLeft" });
    const chosen = view.getAllByTestId("run-mark")[1]?.getAttribute("data-run-key");
    routines[0] = { ...BRIEFING, runs: [...(BRIEFING.runs ?? []), { routineId: "briefing", firedAt: at(13), status: "done" }] };
    await act(async () => { changed?.(); });
    await waitFor(() => expect(view.getAllByTestId("run-mark")).toHaveLength(4));
    const stop = view.getAllByTestId("run-mark").find((mark) => mark.tabIndex === 0);
    expect(stop?.getAttribute("data-run-key")).toBe(chosen);
  });

  it("gives every mark state its own silhouette, so none is told by colour alone, and the running mark the working pulse", async () => {
    await renderCard();
    const legend = screen.getByTestId("home-routines-legend");
    const shapes = Object.fromEntries([...legend.querySelectorAll<HTMLElement>("[data-mark]")].map((mark) => [mark.dataset.mark, mark.dataset.markShape]));
    expect(shapes).toEqual({ done: "bar", "needs-you": "diamond", failed: "broken", skipped: "short", running: "half", queued: "outline" });
    expect(new Set(Object.values(shapes)).size).toBe(6);
    // Only the running fill pulses; the outline stays at full strength on every frame.
    expect(legend.querySelector("[data-mark='running']")?.className).not.toContain("ave-working-pulse");
    expect(legend.querySelector("[data-mark='running'] [data-mark-pulse]")?.className).toContain("ave-working-pulse");
    expect(legend.querySelector("[data-mark='needs-you'] > span")?.className).toContain("bg-signal-fill");
    // The blocked fire is the needs-you mark on its track and in its summary, not a failure.
    const blocked = row("blocked").getByTestId("home-routine-track");
    expect(blocked.querySelector("[data-run-state]")?.getAttribute("data-run-state")).toBe("needs-you");
    expect(blocked.getAttribute("aria-label")).toContain("확인 필요 1, 실패 0");
    expect(blocked.querySelector("[data-run-state]")?.getAttribute("aria-label")).toContain("확인 필요:");
    expect(legend.querySelector("[data-mark='failed']")?.children).toHaveLength(2);
    expect(document.querySelector("[data-mark='running']")?.className).not.toContain("bg-info");
  });

  it("says it is loading until the first read, and says a failed read rather than an empty list", async () => {
    let release: (() => void) | undefined;
    const slow = makeApi({ routines: [], listRoutines: () => new Promise((resolve) => { release = () => resolve({ routines: [], invalid: [] }); }) });
    const loading = render(<Card api={slow} projectRoot="/work/shop" onOpenRoutine={vi.fn()} onOpenSchedule={vi.fn()} />);
    expect(loading.getByTestId("home-routines-waiting").getAttribute("aria-busy")).toBe("true");
    expect((await loading.findByTestId("home-routines-loading")).getAttribute("role")).toBe("status");
    await act(async () => { release?.(); });
    await waitFor(() => expect(loading.getByTestId("home-routines-empty")).toBeTruthy(), { timeout: 2000 });
    loading.unmount();

    const rejected = render(<Card api={makeApi({ routines: [], listRoutines: async () => { throw new Error("ipc down"); } })} projectRoot="/work/shop" onOpenRoutine={vi.fn()} onOpenSchedule={vi.fn()} />);
    expect((await rejected.findByTestId("home-routines-error")).textContent).toContain("ipc down");
    expect(rejected.queryByTestId("home-routines-empty")).toBeNull();
    rejected.unmount();

    const refused = render(<Card api={makeApi({ routines: [REVIEW], occurrencesResult: { ok: false, error: "store-unavailable" } })} projectRoot="/work/shop" onOpenRoutine={vi.fn()} onOpenSchedule={vi.fn()} />);
    expect((await refused.findByTestId("home-routines-error")).getAttribute("role")).toBe("alert");
    expect(refused.getAllByTestId("home-routine-row")).toHaveLength(1);
  });

  it("lists an item the host could not read as a row that needs you, and a routine missing its plugins as needs-you", async () => {
    const api = makeApi({
      routines: [routine({ id: "gh", title: "이슈 정리", lastFiredAt: at(9), needsAttention: { missingPluginIds: ["gh-tools"] } })],
      invalid: [{ id: "broken", field: "plugins", value: "bad id", reason: "invalid-plugin-id" }],
    });
    render(<Card api={api} projectRoot="/work/shop" onOpenRoutine={vi.fn()} onOpenSchedule={vi.fn()} />);
    await waitFor(() => expect(screen.getAllByTestId("home-routine-row")).toHaveLength(2));
    const missing = row("gh").getByTestId("home-routine-status");
    expect(missing.getAttribute("data-status")).toBe("needs-you");
    expect(missing.getAttribute("title")).toContain("gh-tools");
    const broken = row("broken");
    expect(broken.getByTestId("home-routine-status").getAttribute("data-status")).toBe("needs-you");
    expect(broken.getByTestId("home-routine-invalid").textContent).toContain("읽을 수 없음");
  });

  it("opens an item and the schedule, and says so when the project has no items", async () => {
    const { onOpenRoutine, onOpenSchedule } = await renderCard();
    fireEvent.click(row("blocked").getByTestId("home-routine-open"));
    fireEvent.click(screen.getByTestId("home-routines-open-schedule"));
    expect(onOpenRoutine).toHaveBeenCalledWith("blocked");
    expect(onOpenSchedule).toHaveBeenCalledTimes(1);
    const empty = render(
      <Card api={makeApi({ routines: [] })} projectRoot={undefined} onOpenRoutine={vi.fn()} onOpenSchedule={vi.fn()} />,
    );
    expect((await empty.findByTestId("home-routines-empty")).textContent).toBe("어느 프로젝트에도 스케줄 항목이 없습니다.");
  });

  it("draws a legend that says every mark in words", async () => {
    await renderCard();
    expect(screen.getByTestId("home-routines-legend").textContent).toBe("완료확인 필요실패건너뜀실행 중예정");
  });

  it("adds each routine's health: the success rate beside its one pill, and a failure that says how many fires broke in a row", async () => {
    const LEDGER = routine({
      id: "ledger", title: "정산 대사", lastFiredAt: at(12),
      runs: [
        { routineId: "ledger", firedAt: at(8), status: "done" },
        { routineId: "ledger", firedAt: at(9), status: "done" },
        { routineId: "ledger", firedAt: at(10), status: "failed", reason: "provider timeout" },
        { routineId: "ledger", firedAt: at(11), status: "skipped", reason: { code: "chat-busy" } },
        { routineId: "ledger", firedAt: at(12), status: "failed", reason: "provider timeout" },
      ],
      lastFailure: { kind: "error", reason: "provider timeout", firedAt: at(12), at: at(12) },
    });
    const ONCE = routine({
      id: "once", title: "주간 회의 요약", lastFiredAt: at(12),
      runs: [{ routineId: "once", firedAt: at(11), status: "done" }, { routineId: "once", firedAt: at(12), status: "failed", reason: "provider timeout" }],
      lastFailure: { kind: "error", reason: "provider timeout", firedAt: at(12), at: at(12) },
    });
    const NEVER = routine({ id: "never", title: "릴리즈 점검" });
    render(<Card api={makeApi({ routines: [LEDGER, ONCE, BLOCKED, NEVER] })} projectRoot="/work/shop" onOpenRoutine={vi.fn()} onOpenSchedule={vi.fn()} />);
    await waitFor(() => expect(screen.getAllByTestId("home-routine-row")).toHaveLength(4));
    // 2 done of the 4 fires that ran; the skip in between does not end the streak.
    expect(row("ledger").getByTestId("home-routine-health").textContent).toBe("성공 50%");
    expect(row("ledger").getByTestId("home-routine-health").getAttribute("title")).toBe("실행 4회 중 2회 완료");
    expect(row("ledger").getByTestId("home-routine-status").textContent).toBe("연속 실패 2");
    expect(row("ledger").getByTestId("home-routine-status").getAttribute("data-status")).toBe("failed");
    expect(row("once").getByTestId("home-routine-status").textContent).toBe("실패");
    // A fire stopped on an approval needs you: one pill, the signal, and it counts against the rate without being a failure.
    expect(row("blocked").getByTestId("home-routine-health").textContent).toBe("성공 0%");
    expect(row("blocked").getAllByTestId("home-routine-status")).toHaveLength(1);
    expect(row("blocked").getByTestId("home-routine-status").getAttribute("data-status")).toBe("needs-you");
    // Never run: no rate rather than 0%.
    expect(row("never").queryByTestId("home-routine-health")).toBeNull();
  });
});
