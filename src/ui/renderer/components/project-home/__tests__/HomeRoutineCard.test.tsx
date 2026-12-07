// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AveApi } from "../../../types.js";
import type { RoutineOccurrence, RoutineRecord } from "../../../../../shared/routines-types.js";
import { HomeRoutineCard } from "../HomeRoutineCard.js";

const NOW = new Date(2026, 11, 7, 14, 20);
const at = (hour: number, minute = 0) => new Date(2026, 11, 7, hour, minute).toISOString();

function routine(patch: Partial<RoutineRecord> & Pick<RoutineRecord, "id">): RoutineRecord {
  return {
    trigger: "schedule", execution: "llm-session", prePrompt: "summarize", createdAt: at(1),
    schedule: { at: at(8), repeat: { kind: "daily" } }, ...patch,
  };
}

function makeApi(state: { routines: RoutineRecord[]; occurrences?: RoutineOccurrence[]; running?: Array<{ routineId: string; firedAt: string }> }) {
  const api = {
    listRoutines: vi.fn(async () => ({ routines: state.routines, invalid: [] })),
    listRoutineOccurrences: vi.fn(async () => ({ ok: true as const, occurrences: state.occurrences ?? [], runs: [], running: state.running ?? [] })),
    onRoutinesChanged: vi.fn(() => () => {}),
  };
  return api as typeof api & AveApi;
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

async function renderCard(period: "today" | "week" = "today") {
  const api = makeApi({
    routines: [BRIEFING, BLOCKED, REVIEW],
    running: [{ routineId: "review", firedAt: at(14) }],
    occurrences: [{ routineId: "review", at: at(15), status: "scheduled" }, { routineId: "review", at: at(16), status: "scheduled" }],
  });
  const onOpenRoutine = vi.fn();
  const onOpenSchedule = vi.fn();
  const view = render(
    <HomeRoutineCard api={api} projectRoot="/work/shop" period={period} now={() => NOW} onOpenRoutine={onOpenRoutine} onOpenSchedule={onOpenSchedule} />,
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
    expect(api.listRoutineOccurrences).toHaveBeenCalledWith({ projectRoot: "/work/shop", from: new Date(2026, 11, 7).toISOString(), to: new Date(2026, 11, 8).toISOString() });
    const briefing = row("briefing").getByTestId("home-routine-track");
    expect(briefing.getAttribute("aria-label")).toBe("아침 브리핑 실행: 완료 1, 실패 1, 건너뜀 1, 실행 중 0, 예정 0");
    expect([...briefing.querySelectorAll("[data-run-state]")].map((mark) => mark.getAttribute("data-run-state"))).toEqual(["done", "failed", "skipped"]);
    const review = row("review").getByTestId("home-routine-track");
    expect(review.getAttribute("aria-label")).toBe("PR 리뷰 요약 실행: 완료 1, 실패 0, 건너뜀 0, 실행 중 1, 예정 2");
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

  it("shows the focused or hovered mark's tooltip until Escape dismisses it", async () => {
    await renderCard();
    const track = row("briefing").getByTestId("home-routine-track");
    const marks = [...track.querySelectorAll<HTMLElement>("[data-run-state]")];
    const tooltip = () => document.querySelector("[data-radix-popper-content-wrapper]")?.textContent ?? null;
    act(() => marks[2]?.focus());
    await waitFor(() => expect(tooltip()).toContain(marks[2]?.getAttribute("aria-label") ?? "-"));
    fireEvent.keyDown(track, { key: "Home" });
    await waitFor(() => expect(tooltip()).toContain(marks[0]?.getAttribute("aria-label") ?? "-"));
    expect(marks[0]?.getAttribute("data-state")).not.toBe("closed");
    fireEvent.keyDown(track, { key: "Escape" });
    await waitFor(() => expect(marks[0]?.getAttribute("data-state")).toBe("closed"));
    fireEvent.pointerEnter(marks[1] as HTMLElement);
    await waitFor(() => expect(marks[1]?.getAttribute("data-state")).not.toBe("closed"));
    fireEvent.pointerLeave(marks[1] as HTMLElement);
    await waitFor(() => expect(marks[1]?.getAttribute("data-state")).toBe("closed"));
  });

  it("opens an item and the schedule, and says so when the project has no items", async () => {
    const { onOpenRoutine, onOpenSchedule } = await renderCard();
    fireEvent.click(row("blocked").getByTestId("home-routine-open"));
    fireEvent.click(screen.getByTestId("home-routines-open-schedule"));
    expect(onOpenRoutine).toHaveBeenCalledWith("blocked");
    expect(onOpenSchedule).toHaveBeenCalledTimes(1);
    const empty = render(
      <HomeRoutineCard api={makeApi({ routines: [] })} projectRoot={undefined} period="today" now={() => NOW} onOpenRoutine={vi.fn()} onOpenSchedule={vi.fn()} />,
    );
    expect((await empty.findByTestId("home-routines-empty")).textContent).toBe("어느 프로젝트에도 스케줄 항목이 없습니다.");
  });

  it("draws a legend that says every mark in words", async () => {
    await renderCard();
    expect(screen.getByTestId("home-routines-legend").textContent).toBe("완료실패건너뜀실행 중예정");
  });
});
