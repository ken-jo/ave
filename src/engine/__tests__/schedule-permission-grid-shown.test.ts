// What a run of a schedule may do in an open chat, and what the person's own message may do there.
import { beforeAll, vi } from "vitest";
import { setUpScheduleGrid, runTable } from "./support/schedule-grid.js";
import { spareTheDisk } from "./support/turn-table-setup.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);
setUpScheduleGrid();

runTable("shown");
