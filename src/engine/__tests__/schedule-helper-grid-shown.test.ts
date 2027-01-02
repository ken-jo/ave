// What the helper of a schedule's run may do in a chat that the person has open.
import { beforeAll, vi } from "vitest";
import { setUpHelperGrid, runHelperTable } from "./support/schedule-helper.js";
import { spareTheDisk } from "./support/turn-table-setup.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);
setUpHelperGrid();

runHelperTable("shown");
