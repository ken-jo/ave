import { describe } from "vitest";
import { ABANDON_REPAIR_CASE } from "../../../__tests__/support/package-repair-cases.js";
import { registerPackageRepairPublication } from "../../../__tests__/support/package-repair-publication.js";

// One real-filesystem row per Windows-reachable cut, covering every version, package kind and operation.
describe.runIf(process.platform === "win32")("package repair publication on Windows", () => {
  registerPackageRepairPublication([
    { version: 1, kind: "messaging", operation: "reinstall", cut: "payload-write", outcome: "retry" },
    { version: 2, kind: "preset", operation: "remove", cut: "protected-key-add", outcome: "retry" },
    { version: 2, kind: "vendor", operation: "reinstall", cut: "stage-open", outcome: "retry" },
    { version: 1, kind: "preset", operation: "reinstall", cut: "stage-write", outcome: "retry" },
    { version: 2, kind: "messaging", operation: "remove", cut: "stage-file-sync", outcome: "retry" },
    { version: 1, kind: "vendor", operation: "remove", cut: "stage-admission", outcome: "retry" },
    { version: 1, kind: "vendor", operation: "reinstall", cut: "selector-refusal", outcome: "retry" },
    { version: 2, kind: "messaging", operation: "reinstall", cut: "selector-precondition", outcome: "retry" },
    { version: 2, kind: "vendor", operation: "remove", cut: "selector-directory-refusal", outcome: "retry" },
    { version: 1, kind: "preset", operation: "remove", cut: "protected-key-clear", outcome: "retry" },
    ABANDON_REPAIR_CASE,
  ]);
});
