import { describe, expect, it } from "vitest";
import type { AwaySummary } from "../away-summary.js";
import { rankStartChips, startChipKey, START_CHIP_LIMIT } from "../start-chips.js";

const AWAY: AwaySummary = { since: "2026-12-07T00:00:00.000Z", completed: 3, failed: 1, needsYou: 0, partial: false };
const QUIET: AwaySummary = { ...AWAY, completed: 0, failed: 0, needsYou: 0 };
const CHAT = { id: "s1", title: "릴리즈 노트", modifiedAt: "2026-12-07T05:00:00.000Z" };

describe("rankStartChips", () => {
  it("offers nothing when nothing on the home holds anything, so the band is the input alone", () => {
    expect(rankStartChips({ routines: [{ id: "a", title: "A", failedStreak: 0 }], approvals: { count: 0, oldestArrivedAt: null }, away: QUIET, latestChat: undefined })).toEqual([]);
    expect(rankStartChips({ routines: [], approvals: null, away: null, latestChat: undefined })).toEqual([]);
  });

  it("orders a failing routine, the approvals, the away summary, then the latest chat, at most four", () => {
    const chips = rankStartChips({
      routines: [{ id: "a", title: "A", failedStreak: 1 }, { id: "b", title: "B", failedStreak: 3 }],
      approvals: { count: 2, oldestArrivedAt: "2026-12-07T04:20:00.000Z" },
      away: AWAY,
      latestChat: CHAT,
    });
    expect(chips.map(startChipKey)).toEqual(["routine-failing:b", "approvals", "away", "latest-chat:s1"]);
    expect(chips).toHaveLength(START_CHIP_LIMIT);
    expect(chips[0]).toEqual({ kind: "routine-failing", routineId: "b", title: "B", streak: 3 });
    expect(chips[1]).toEqual({ kind: "approvals", count: 2, oldestArrivedAt: "2026-12-07T04:20:00.000Z" });
  });

  it("breaks a tie between failing routines by title, then id, so the same state offers the same chip", () => {
    const pick = (routines: { id: string; title: string; failedStreak: number }[]) =>
      startChipKey(rankStartChips({ routines, approvals: null, away: null, latestChat: undefined })[0] ?? { kind: "approvals", count: 0, oldestArrivedAt: null });
    expect(pick([{ id: "z", title: "나", failedStreak: 2 }, { id: "y", title: "가", failedStreak: 2 }])).toBe("routine-failing:y");
    expect(pick([{ id: "y", title: "가", failedStreak: 2 }, { id: "x", title: "가", failedStreak: 2 }])).toBe("routine-failing:x");
  });

  it("leaves out a source with nothing in it and keeps the rest in order", () => {
    const chips = rankStartChips({ routines: [], approvals: { count: 1, oldestArrivedAt: null }, away: QUIET, latestChat: CHAT });
    expect(chips.map(startChipKey)).toEqual(["approvals", "latest-chat:s1"]);
  });
});
