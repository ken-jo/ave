import { hasExactKeys, isRecord } from "./is-record.js";

const SEED_FAILURE_CODES = ["unsafe-pattern", "unsafe-path", "selection-failed", "ignore-changed", "not-ignored-in-run", "materialization-failed", "cleanup-failed"] as const;

export type WorktreeSeedFailure = { path: string | null } & (
  | { code: typeof SEED_FAILURE_CODES[number]; kind: "copy" | "link" }
  | { code: "seed-location-output-omitted"; kind: "output" }
);

export function isWorktreeSeedFailure(value: unknown): value is WorktreeSeedFailure {
  return isRecord(value) && hasExactKeys(value, ["code", "kind", "path"]) && (value.kind === "output" ? value.code === "seed-location-output-omitted"
      : (value.kind === "copy" || value.kind === "link") && SEED_FAILURE_CODES.includes(value.code as typeof SEED_FAILURE_CODES[number]))
    && (value.path === null || (typeof value.path === "string" && value.path.length > 0 && !value.path.includes("\0")));
}
