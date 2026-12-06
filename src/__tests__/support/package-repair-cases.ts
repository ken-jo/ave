const PACKAGE_KINDS = ["messaging", "preset", "vendor"] as const;
const OPERATIONS = ["reinstall", "remove"] as const;
const CUTS = [
  "payload-write", "protected-key-add", "stage-open", "stage-write", "stage-file-sync", "stage-admission",
  "stage-directory-wait", "stage-directory-refusal", "selector-refusal", "selector-precondition",
  "selector-directory-refusal", "protected-key-clear",
] as const;

export interface RepairCase {
  version: 1 | 2;
  kind: typeof PACKAGE_KINDS[number];
  operation: typeof OPERATIONS[number];
  cut: typeof CUTS[number];
  outcome: "retry" | "abandon";
}

export const REPAIR_CASE_NAME = "$kind $operation with ledger v$version at $cut ($outcome)";
export const ABANDON_REPAIR_CASE = {
  version: 2, kind: "messaging", operation: "reinstall", cut: "selector-refusal", outcome: "abandon",
} as const satisfies RepairCase;

export const REPAIR_CASES = ([1, 2] as const).flatMap((version) => PACKAGE_KINDS.flatMap((kind) =>
  OPERATIONS.flatMap((operation) => CUTS.filter((cut) => operation !== "remove" || cut !== "payload-write")
    .map((cut): RepairCase => ({ version, kind, operation, cut, outcome: "retry" })))));

export function hasPublishedRepair(cut: RepairCase["cut"]): boolean {
  return cut.startsWith("stage-directory-") || cut.startsWith("selector-") || cut === "protected-key-clear";
}
