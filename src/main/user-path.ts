// The Windows user PATH change behind the `ave` command install. All registry access goes through an injected UserPathStore; the
// planners are pure, keep every other entry byte for byte, and never truncate.
export type UserPathType = "REG_SZ" | "REG_EXPAND_SZ";
export type UserPathValue = { value: string; type: UserPathType } | { value: null };

export interface UserPathStore {
  /** The raw, unexpanded value; throws when it cannot be read. */
  read(): UserPathValue;
  write(value: string, type: UserPathType): void;
  /** Deletes the value; a value that is already missing is not an error. */
  remove(): void;
  /** Tells running programs the environment changed; false when the broadcast did not complete. */
  broadcast(): boolean;
}

export type UserPathPlan =
  | { kind: "unchanged" }
  | { kind: "write"; value: string; type: UserPathType }
  | { kind: "delete" }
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

// A REG_SZ value with a literal percent sign would change meaning as REG_EXPAND_SZ, so it keeps its type and gets the expanded entry.
function addedEntry(current: UserPathValue, expand: Expand): { entry: string; type: UserPathType } {
  const keepsLiteral = current.value !== null && current.type === "REG_SZ" && current.value.includes("%");
  return keepsLiteral ? { entry: expand(AVE_USER_PATH_ENTRY), type: "REG_SZ" } : { entry: AVE_USER_PATH_ENTRY, type: "REG_EXPAND_SZ" };
}

export function planUserPathAdd(current: UserPathValue, expand: Expand): UserPathPlan {
  if (current.value === null || current.value === "") return { kind: "write", value: AVE_USER_PATH_ENTRY, type: "REG_EXPAND_SZ" };
  if (current.value.split(";").some((entry) => isAveEntry(entry, expand))) return { kind: "unchanged" };
  const { entry, type } = addedEntry(current, expand);
  const value = `${current.value}${current.value.endsWith(";") ? "" : ";"}${entry}`;
  if (value.length > USER_PATH_MAX_LENGTH) return { kind: "refused", reason: "too-long" };
  return { kind: "write", value, type };
}

// Only the exact text Ave writes, ignoring case: the unexpanded entry, or the expanded one Ave puts into a REG_SZ value. A user's
// own equivalent entry (expanded, trailing slash, spaces) counts as present for add but is never removed.
function isOwnEntry(entry: string, type: UserPathType, expand: Expand): boolean {
  const candidate = entry.toLowerCase();
  if (candidate === AVE_USER_PATH_ENTRY.toLowerCase()) return true;
  return type === "REG_SZ" && candidate === expand(AVE_USER_PATH_ENTRY).toLowerCase();
}

/** What Add found and wrote, so Remove can give back the exact value. */
export interface UserPathRecord {
  readonly entry: string;
  readonly written: UserPathType;
  /** null: there was no Path value. */
  readonly before: { readonly type: UserPathType; readonly trailingSeparator: boolean } | null;
}

/** Where the record is kept, outside the registry. */
export interface UserPathRecordFile {
  readText(): string | null;
  writeText(text: string): void;
  remove(): void;
}

const USER_PATH_TYPES: readonly unknown[] = ["REG_SZ", "REG_EXPAND_SZ"];

function parseRecord(text: string | null): UserPathRecord | null {
  if (text === null) return null;
  try {
    const record = JSON.parse(text) as Partial<UserPathRecord> | null;
    const before = record?.before;
    if (typeof record?.entry !== "string" || !USER_PATH_TYPES.includes(record.written)) return null;
    if (before !== null && (typeof before !== "object" || !USER_PATH_TYPES.includes(before.type) || typeof before.trailingSeparator !== "boolean")) return null;
    return record as UserPathRecord;
  } catch {
    return null;
  }
}

// Without a record, or with one the current value no longer matches (type changed, Ave's entry not last), only the exact entry is
// taken out. A matching record also gives back the separator Add reused, the type before, or the missing value.
export function planUserPathRemove(current: UserPathValue, expand: Expand, record: UserPathRecord | null = null): UserPathPlan {
  if (current.value === null) return { kind: "unchanged" };
  const { type } = current;
  const entries = current.value.split(";");
  const kept = entries.filter((entry) => !isOwnEntry(entry, type, expand));
  if (kept.length === entries.length) return { kind: "unchanged" };
  const rest = kept.join(";");
  const matches = record !== null && record.written === type && entries.at(-1) === record.entry;
  if (!matches) return { kind: "write", value: rest, type };
  if (record.before === null) return rest === "" ? { kind: "delete" } : { kind: "write", value: rest, type };
  const value = record.before.trailingSeparator && rest !== "" && !rest.endsWith(";") ? `${rest};` : rest;
  // REG_SZ again only while no `%` has arrived that REG_EXPAND_SZ would expand.
  const restoredType = record.before.type === "REG_SZ" && type !== "REG_SZ" && value.includes("%") ? type : record.before.type;
  return { kind: "write", value, type: restoredType };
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
    if (next.kind === "delete") store.remove();
    else store.write(next.value, next.type);
  } catch {
    return { ok: false, error: "write-failed" };
  }
  return { ok: true, changed: true, broadcast: store.broadcast() };
}

// The record is best effort: without it, Remove still takes out the exact entry.
export function addAveToUserPath(store: UserPathStore, expand: Expand, records?: UserPathRecordFile): UserPathResult {
  let before = { value: null } as UserPathValue;
  const result = applyUserPathChange(store, (current) => {
    before = current;
    return planUserPathAdd(current, expand);
  }, expand);
  if (result.ok && result.changed && records) {
    const { entry, type } = addedEntry(before, expand);
    const record: UserPathRecord = {
      entry,
      written: type,
      before: before.value === null ? null : { type: before.type, trailingSeparator: before.value.endsWith(";") },
    };
    try {
      records.writeText(JSON.stringify(record));
    } catch {
      // Remove falls back to the exact entry.
    }
  }
  return result;
}

export function removeAveFromUserPath(store: UserPathStore, expand: Expand, records?: UserPathRecordFile): UserPathResult {
  let record: UserPathRecord | null = null;
  try {
    record = parseRecord(records?.readText() ?? null);
  } catch {
    record = null;
  }
  const result = applyUserPathChange(store, (current) => planUserPathRemove(current, expand, record), expand);
  if (result.ok && records) {
    try {
      records.remove();
    } catch {
      // A leftover record no longer matches and is ignored.
    }
  }
  return result;
}
