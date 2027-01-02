// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HomeAwayCard } from "../HomeAwayCard.js";

const SINCE = "2026-12-06T09:20:00.000Z";

afterEach(() => vi.useRealTimers());

describe("HomeAwayCard", () => {
  it("says each count in words beside its pill: done, failed in the destructive tone, needs you as the signal", () => {
    render(<HomeAwayCard state={{ kind: "summary", summary: { since: SINCE, completed: 5, failed: 1, needsYou: 2, partial: false }, errors: [] }} />);
    const rows = screen.getAllByTestId("home-away-row");
    expect(rows.map((row) => [row.getAttribute("data-away"), row.textContent])).toEqual([
      ["completed", "완료 5루틴·작업 실행 끝남"],
      ["failed", "실패 1깨진 실행"],
      ["needs-you", "확인 필요 2결정 대기"],
    ]);
    expect(rows[1]?.querySelector(".ave-mark-destructive")).not.toBeNull();
    expect(rows[2]?.querySelector("[data-signal='away']")?.className).toContain("bg-signal-wash");
    expect(screen.getByTestId("home-away-since").textContent).toMatch(/^\d{4}\. \d{1,2}\. \d{1,2}\. .+ 이후$/);
    expect(screen.queryByTestId("home-away-partial")).toBeNull();
  });

  it("leaves out a count of zero, and says nothing happened rather than draw zeros", () => {
    const { rerender } = render(<HomeAwayCard state={{ kind: "summary", summary: { since: SINCE, completed: 0, failed: 3, needsYou: 0, partial: false }, errors: [] }} />);
    expect(screen.getAllByTestId("home-away-row").map((row) => row.getAttribute("data-away"))).toEqual(["failed"]);
    rerender(<HomeAwayCard state={{ kind: "summary", summary: { since: SINCE, completed: 0, failed: 0, needsYou: 0, partial: false }, errors: [] }} />);
    expect(screen.queryByTestId("home-away-row")).toBeNull();
    expect(screen.getByTestId("home-away-nothing")).toBeTruthy();
  });

  it("says the first visit plainly, without any count", () => {
    render(<HomeAwayCard state={{ kind: "first-visit" }} />);
    expect(screen.getByTestId("home-away-first-visit").textContent).toBe("이 홈을 처음 열었습니다. 다음에 오면 그 사이 일을 여기서 보여 줍니다.");
    expect(screen.queryByTestId("home-away-since")).toBeNull();
    expect(screen.queryByTestId("home-away-row")).toBeNull();
  });

  it("says when the counts may be short, and names a source it could not read", () => {
    render(<HomeAwayCard state={{ kind: "summary", summary: { since: SINCE, completed: 20, failed: 0, needsYou: 0, partial: true }, errors: ["작업 보드를 불러오지 못했습니다."] }} />);
    expect(screen.getByTestId("home-away-partial")).toBeTruthy();
    expect(screen.getByTestId("home-away-error").textContent).toBe("작업 보드를 불러오지 못했습니다.");
  });

  it("says the last visit could not be read rather than loading forever or counting from nowhere", () => {
    render(<HomeAwayCard state={{ kind: "unreadable" }} />);
    expect(screen.getByRole("alert").textContent).toBe("마지막으로 홈을 떠난 시각을 읽지 못해 집계하지 않았습니다.");
    expect(screen.queryByTestId("home-away-loading")).toBeNull();
    expect(screen.queryByTestId("home-away-row")).toBeNull();
  });

  it("says it is loading until the last visit and the sources are known", async () => {
    vi.useFakeTimers();
    render(<HomeAwayCard state={{ kind: "loading" }} />);
    expect(screen.getByTestId("home-away-waiting")).toBeTruthy();
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(screen.getByTestId("home-away-loading")).toBeTruthy();
  });
});
