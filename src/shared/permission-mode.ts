/** Shared mode spelling keeps renderer consumers independent of the permission manager runtime. */
export const EXECUTION_MODES = ["strict", "auto", "allow"] as const;

export const DEFAULT_EXECUTION_MODE = "strict" as const;

export type ExecutionMode = (typeof EXECUTION_MODES)[number];

/**
 * The retired Allow writes (쓰기 허용) spelling. Owner decision 2026-12-11 ("3개로 합치기") merged it into Default (`strict`).
 * Only the stored-settings readers migrate it, once, on load; every other entry point refuses it as an unknown mode.
 */
const RETIRED_ALLOW_WRITES_MODE = "default" as const;

/** Use unknown before the first host read or for an unrecognized host value. */
export type ExecutionModeDisplay = ExecutionMode | "unknown";

export function isExecutionMode(value: unknown): value is ExecutionMode {
  return typeof value === "string" && (EXECUTION_MODES as readonly string[]).includes(value);
}

export function normalizeExecutionMode(raw: unknown): ExecutionModeDisplay {
  return isExecutionMode(raw) ? raw : "unknown";
}

/**
 * Reads a mode a settings file stored. Owner decision 2026-12-11 ("3개로 합치기"): the retired Allow writes value becomes Default.
 * Behaviour change for those users: with nobody to approve, an in-folder restorable write needs a saved grant and a contained
 * command must be read-only (the Default headless rows), and routine turns ask for in-folder work. Any other unknown value is
 * refused; the caller reports it as a fault instead of guessing.
 */
export function migrateStoredExecutionMode(value: unknown): { mode: ExecutionMode; migrated: boolean } | undefined {
  if (value === RETIRED_ALLOW_WRITES_MODE) return { mode: DEFAULT_EXECUTION_MODE, migrated: true };
  return isExecutionMode(value) ? { mode: value, migrated: false } : undefined;
}
