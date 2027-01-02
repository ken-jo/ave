// An address of this computer in the task text of a schedule.
import { beforeAll, vi } from "vitest";
import { setUpScheduleGrid } from "./support/schedule-grid.js";
import { runOwnAddressRows } from "./support/schedule-own-address.js";
import { spareTheDisk } from "./support/turn-table-setup.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);
setUpScheduleGrid();

runOwnAddressRows("127.0.0.1");
