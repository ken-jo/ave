import { describe } from "vitest";
import { ABANDON_REPAIR_CASE, REPAIR_CASES } from "../../../__tests__/support/package-repair-cases.js";
import { registerPackageRepairPublication } from "../../../__tests__/support/package-repair-publication.js";

// Full version x package x operation x cut matrix; Windows runs one row per cut in package-lifecycle-repair-windows.test.ts.
describe.skipIf(process.platform === "win32")("package repair publication", () => {
  registerPackageRepairPublication([...REPAIR_CASES, ABANDON_REPAIR_CASE]);
});
