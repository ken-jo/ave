// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { RoutineRecord } from "../../../../../shared/routines-types.js";
import { localIso as at, occurrence as scheduled } from "./home-fixtures.js";
import type { WorkItemResolved } from "../../../../../shared/work-board-types.js";
import { HomeNextDayCard } from "../HomeNextDayCard.js";
import { nextDay } from "../next-day.js";

const NOW = new Date(2026, 11, 7, 14, 10);
const routine = (id: string, title: string, patch: Partial<RoutineRecord> = {}): RoutineRecord =>
  ({ id, title, trigger: "schedule", execution: "llm-session", prePrompt: "p", createdAt: at(1, 8), ...patch });
const due: WorkItemResolved = {
  id: 7, title: "릴리즈 점검", status: "planned", priority: "medium", created_at: at(1, 8), updated_at: at(1, 8), status_resolved: "planned",
  due_at: at(7, 21), runStatus: "awaiting_approval",
};

const DAY = nextDay({
  now: NOW,
  records: [routine("meeting", "주간 회의 요약"), routine("review", "PR 리뷰 요약")],
  occurrences: [scheduled("meeting", at(7, 14, 30)), scheduled("review", at(7, 18)), scheduled("review", at(8, 6))],
  running: new Map(),
  items: [due],
  routineTitle: (record) => record.title ?? record.id,
});

describe("HomeNextDayCard", () => {
  it("draws a mark per half hour on the strip, each labelled with what falls in it, the needs-you one as the signal diamond", () => {
    render(<HomeNextDayCard loaded errors={[]} day={DAY} onOpen={vi.fn()} />);
    const strip = screen.getByTestId("home-next-day-strip");
    expect(strip.getAttribute("data-depth")).toBe("sink");
    expect(screen.getByRole("group", { name: "지금부터 24시간: 표시 4개" })).toBe(strip);
    const marks = within(strip).getAllByRole("img");
    expect(marks.map((mark) => mark.getAttribute("aria-label"))).toEqual([
      "14:30 주간 회의 요약", "18:00 PR 리뷰 요약", "21:00 릴리즈 점검 마감 · 확인 필요", "내일 06:00 PR 리뷰 요약",
    ]);
    // Placed by time: 14:30 is the first half hour from 14:10, at its centre.
    expect(Number.parseFloat(marks[0]?.style.left ?? "")).toBeCloseTo((0.5 / 48) * 100, 3);
    expect(marks.map((mark) => mark.querySelector("[data-mark-shape]")?.getAttribute("data-mark-shape"))).toEqual(["bar", "bar", "diamond", "bar"]);
    expect(marks[2]?.querySelector(".bg-signal-fill")).not.toBeNull();
    expect(screen.getByTestId("home-next-day-counts").textContent).toBe("실행 3 · 마감 1");
  });

  it("lists each source once at its next time, needs-you first, and opens it", () => {
    const onOpen = vi.fn();
    render(<HomeNextDayCard loaded errors={[]} day={DAY} onOpen={onOpen} />);
    const rows = screen.getAllByTestId("home-next-day-row");
    expect(rows.map((row) => row.textContent)).toEqual(["21:00릴리즈 점검마감확인 필요", "14:30주간 회의 요약", "18:00PR 리뷰 요약외 1회"]);
    expect(rows[0]?.querySelector("[data-signal='next-day']")?.className).toContain("bg-signal-wash");
    fireEvent.click(rows[2] as HTMLElement);
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ kind: "routine", id: "review" }));
  });

  it("names tomorrow on a row after midnight, draws a frequent routine as a named band, and says a cut-short count is a floor", () => {
    const ticks = Array.from({ length: 200 }, (_, index) => scheduled("tick", new Date(NOW.getTime() + (index + 1) * 5 * 60_000).toISOString()));
    const day = nextDay({
      now: NOW, records: [routine("tick", "동기화"), routine("night", "야간 백업")], occurrences: [...ticks, scheduled("night", at(8, 1))],
      running: new Map(), items: [], routineTitle: (record) => record.title ?? record.id,
    });
    render(<HomeNextDayCard loaded errors={[]} day={day} onOpen={vi.fn()} />);
    const band = screen.getByTestId("home-next-day-band");
    expect(band.getAttribute("aria-label")).toBe("동기화: 200+회, 14:15–내일 06:50");
    expect(band.getAttribute("data-truncated")).toBe("true");
    expect(screen.getAllByTestId("home-next-day-mark")).toHaveLength(1);
    expect(screen.getByTestId("home-next-day-counts").textContent).toBe("실행 201+ · 마감 0");
    const rows = screen.getAllByTestId("home-next-day-row");
    expect(rows.map((row) => row.textContent)).toEqual(["14:15동기화외 199+회", "내일01:00야간 백업"]);
  });

  it("says so when nothing is ahead, and names a source it could not read", () => {
    const empty = nextDay({ now: NOW, records: [], occurrences: [], running: new Map(), items: [], routineTitle: () => "" });
    render(<HomeNextDayCard loaded errors={["일정을 불러오지 못했습니다."]} day={empty} onOpen={vi.fn()} />);
    expect(screen.getByTestId("home-next-day-empty")).toBeTruthy();
    expect(screen.getByTestId("home-next-day-error").textContent).toBe("일정을 불러오지 못했습니다.");
    expect(screen.queryByTestId("home-next-day-strip")).toBeNull();
  });
});
