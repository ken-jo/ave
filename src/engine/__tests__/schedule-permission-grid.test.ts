// What a run of a schedule may do, over every place it runs in (docs/architecture/permission-decision-tree.md, "Templates and schedules").
// Each cell is the answer of the real turn loop and executor.
// The other places and questions: schedule-permission-grid-*.test.ts.
import { beforeAll, expect, it, vi } from "vitest";
import { READ, ACTIONS, grid, setUpScheduleGrid, answer, runTable } from "./support/schedule-grid.js";
import { spareTheDisk } from "./support/turn-table-setup.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);
setUpScheduleGrid();

runTable("background");

// In Allow a file that the run read refuses nothing by itself. What is refused with nobody there still is, or asks.
it.each(["read a secret file", "change a secret file", "change an outside file"].flatMap((label) => ([["chat not open", "X"], ["no window", "X"], ["window opened later", "A"]] as const).map(([place, cell]) => [label, place, cell] as const)))(
  "%s in Allow after only a file, %s", async (label, place, cell) => expect(await answer(place, false, "allow", [READ], ACTIONS[label])).toBe(cell));

// The reviewer does not decide a high risk. A card then asks only where a window can show it.
it.each([["chat not open", "V"], ["no window", "V"], ["window opened later", "A"], ["open chat", "A"]] as const)("a web page that the reviewer finds risky, %s", async (place, cell) => {
  grid.risk = "high";
  try { expect(await answer(place, false, "auto", [], ACTIONS["web page"])).toBe(cell); } finally { grid.risk = "low"; }
});
