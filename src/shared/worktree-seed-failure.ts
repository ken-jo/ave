import { hasExactKeys, isRecord } from "./is-record.js";

const SEED_FAILURE_CODES = ["unsafe-pattern", "unsafe-path", "selection-failed", "ignore-changed", "materialization-failed", "cleanup-failed"] as const;

export interface WorktreeSeedFailure {
  code: typeof SEED_FAILURE_CODES[number];
  kind: "copy" | "link";
  path: string | null;
}

export function isWorktreeSeedFailure(value: unknown): value is WorktreeSeedFailure {
  return isRecord(value) && hasExactKeys(value, ["code", "kind", "path"]) && SEED_FAILURE_CODES.includes(value.code as WorktreeSeedFailure["code"])
    && (value.kind === "copy" || value.kind === "link")
    && (value.path === null || (typeof value.path === "string" && value.path.length > 0 && !value.path.includes("\0")));
}
