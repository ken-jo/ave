// What the helper of a schedule's run may do (docs/architecture/permission-decision-tree.md, "Helpers" and "Templates and schedules"). The real spawn
// tool starts the helper, which takes the record of its start over from its caller.
import { beforeAll, vi } from "vitest";
import { setUpHelperGrid, runHelperTable } from "./support/schedule-helper.js";
import { spareTheDisk } from "./support/turn-table-setup.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);
setUpHelperGrid();

runHelperTable("background");
