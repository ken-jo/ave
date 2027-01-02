// What the helper of a schedule's run may do, next to what the run itself may do.
import { beforeAll, expect, it, vi } from "vitest";
import { READ, PLACES, TABLE, type Action, setUpHelperGrid, answer } from "./support/schedule-helper.js";
import { spareTheDisk } from "./support/turn-table-setup.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);
setUpHelperGrid();

const ORDER = { X: 0, A: 1, R: 2 };
it.each(Object.keys(TABLE) as Action[])("the helper never does more than the run itself: %s", async (action) => {
  for (const place of PLACES) for (const before of [[], [READ]]) {
    const [run, helper] = [await answer(place, "run", "allow", before, action), await answer(place, "helper", "allow", before, action)] as (keyof typeof ORDER)[];
    expect(ORDER[helper], `${place}: run ${run}, helper ${helper}`).toBeLessThanOrEqual(ORDER[run]);
  }
});
