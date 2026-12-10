// The Windows user PATH change behind the `ave` command install. All registry access goes through an injected UserPathStore; the
// planners are pure, keep every other entry byte for byte, and never truncate.
export type UserPathType = "REG_SZ" | "REG_EXPAND_SZ";
export type UserPathValue = { value: string; type: UserPathType } | { value: null };

export interface UserPathStore {
  /** The raw, unexpanded value; throws when it cannot be read. */
  read(): UserPathValue;
  write(value: string, type: UserPathType): void;
  /** Tells running programs the environment changed; false when the broadcast did not complete. */
  broadcast(): boolean;
}

export type UserPathPlan =
  | { kind: "unchanged" }
  | { kind: "write"; value: string; type: UserPathType }
  | { kind: "refused"; reason: "too-long" };

export type UserPathResult = { ok: true; changed: boolean; broadcast: boolean } | { ok: false; error: "read-failed" | "write-failed" | "too-long" };

export const AVE_USER_PATH_ENTRY = "%LOCALAPPDATA%\\Ave\\bin";
// The largest environment variable Windows accepts.
export const USER_PATH_MAX_LENGTH = 32_767;

type Expand = (value: string) => string;

function normalize(entry: string): string {
  return entry.trim().replace(/[\\/]+$/u, "").toLowerCase();
}

function isAveEntry(entry: string, expand: Expand): boolean {
  const own = normalize(AVE_USER_PATH_ENTRY);
  const expanded = normalize(expand(AVE_USER_PATH_ENTRY));
  const candidate = normalize(entry);
  return candidate === own || candidate === expanded || normalize(expand(entry)) === expanded;
}

export function planUserPathAdd(current: UserPathValue, expand: Expand): UserPathPlan {
  if (current.value === null || current.value === "") return { kind: "write", value: AVE_USER_PATH_ENTRY, type: "REG_EXPAND_SZ" };
  if (current.value.split(";").some((entry) => isAveEntry(entry, expand))) return { kind: "unchanged" };
  // A REG_SZ value with a literal percent sign would change meaning as REG_EXPAND_SZ, so it keeps its type and gets the expanded entry.
  const keepsLiteral = current.type === "REG_SZ" && current.value.includes("%");
  const entry = keepsLiteral ? expand(AVE_USER_PATH_ENTRY) : AVE_USER_PATH_ENTRY;
  const value = `${current.value}${current.value.endsWith(";") ? "" : ";"}${entry}`;
  if (value.length > USER_PATH_MAX_LENGTH) return { kind: "refused", reason: "too-long" };
  return { kind: "write", value, type: keepsLiteral ? "REG_SZ" : "REG_EXPAND_SZ" };
}

// Only the exact text Ave writes, ignoring case: the unexpanded entry, or the expanded one Ave puts into a REG_SZ value. A user's
// own equivalent entry (expanded, trailing slash, spaces) counts as present for add but is never removed.
function isOwnEntry(entry: string, type: UserPathType, expand: Expand): boolean {
  const candidate = entry.toLowerCase();
  if (candidate === AVE_USER_PATH_ENTRY.toLowerCase()) return true;
  return type === "REG_SZ" && candidate === expand(AVE_USER_PATH_ENTRY).toLowerCase();
}

export function planUserPathRemove(current: UserPathValue, expand: Expand): UserPathPlan {
  if (current.value === null) return { kind: "unchanged" };
  const { type } = current;
  const entries = current.value.split(";");
  const kept = entries.filter((entry) => !isOwnEntry(entry, type, expand));
  if (kept.length === entries.length) return { kind: "unchanged" };
  return { kind: "write", value: kept.join(";"), type: current.type };
}

export function applyUserPathChange(
  store: UserPathStore,
  plan: (current: UserPathValue, expand: Expand) => UserPathPlan,
  expand: Expand,
): UserPathResult {
  let current: UserPathValue;
  try {
    current = store.read();
  } catch {
    return { ok: false, error: "read-failed" };
  }
  const next = plan(current, expand);
  if (next.kind === "refused") return { ok: false, error: "too-long" };
  if (next.kind === "unchanged") return { ok: true, changed: false, broadcast: false };
  try {
    store.write(next.value, next.type);
  } catch {
    return { ok: false, error: "write-failed" };
  }
  return { ok: true, changed: true, broadcast: store.broadcast() };
}
