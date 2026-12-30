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

export type UserPathResult =
  | { ok: true; changed: boolean; broadcast: boolean }
  | { ok: false; error: "read-failed" | "write-failed" | "too-long" | "path-record-failed" };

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

type StoredValue = { readonly value: string; readonly type: UserPathType };

/** The exact value Add wrote and the one it found, so Remove can give back the latter while the former is still there. */
interface UserPathRecord {
  /** null: there was no Path value. */
  readonly before: StoredValue | null;
  readonly after: StoredValue;
  /** The command folder did not exist before this Add; an older record without it leaves the folder in place. */
  readonly createdShimDir?: true;
}

/** Where the record is kept, outside the registry. `writeText` replaces the whole file atomically. */
export interface UserPathRecordFile {
  readText(): string | null;
  writeText(text: string): void | Promise<void>;
  remove(): void;
}

const USER_PATH_TYPES: readonly unknown[] = ["REG_SZ", "REG_EXPAND_SZ"];

function isStoredValue(value: unknown): value is StoredValue {
  const candidate = value as Partial<StoredValue> | null;
  return typeof candidate === "object" && candidate !== null && typeof candidate.value === "string" && USER_PATH_TYPES.includes(candidate.type);
}

function parseRecord(text: string | null): UserPathRecord | null {
  if (text === null) return null;
  try {
    const record = JSON.parse(text) as Partial<UserPathRecord> | null;
    if (!isStoredValue(record?.after) || (record.before !== null && !isStoredValue(record.before))) return null;
    return { before: record.before, after: record.after, ...(record.createdShimDir === true ? { createdShimDir: true } : {}) };
  } catch {
    return null;
  }
}

// A record counts only while the value is exactly what Add wrote; then Remove restores the value Add found, or deletes the value
// Add created. Otherwise only the exact entry is taken out.
export function planUserPathRemove(current: UserPathValue, expand: Expand, record: UserPathRecord | null = null): UserPathPlan {
  if (current.value === null) return { kind: "unchanged" };
  const { type } = current;
  const entries = current.value.split(";");
  const kept = entries.filter((entry) => !isOwnEntry(entry, type, expand));
  if (kept.length === entries.length) return { kind: "unchanged" };
  if (record !== null && current.value === record.after.value && type === record.after.type) {
    return record.before === null ? { kind: "delete" } : { kind: "write", value: record.before.value, type: record.before.type };
  }
  return { kind: "write", value: kept.join(";"), type };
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

// An old record must never outlive this Add, so Add stops before writing PATH when it cannot clear one. A failed write of the new
// record leaves none, and Remove then takes out the exact entry. The created-folder note carries over to the next record; an Add
// that changes no PATH writes no record and drops it, so that folder is kept.
export async function addAveToUserPath(
  store: UserPathStore,
  expand: Expand,
  records?: UserPathRecordFile,
  createdShimDirNow = false,
  shimStillOwned?: () => boolean,
): Promise<UserPathResult> {
  const createdShimDir = createdShimDirNow || recordedShimDirCreated(records);
  if (records && !await clearRecord(records)) return { ok: false, error: "path-record-failed" };
  if (shimStillOwned && !shimStillOwned()) return { ok: false, error: "write-failed" };
  let before = { value: null } as UserPathValue;
  let planned = { kind: "unchanged" } as UserPathPlan;
  const result = applyUserPathChange(store, (current) => {
    before = current;
    planned = planUserPathAdd(current, expand);
    return planned;
  }, expand);
  if (result.ok && result.changed && records && planned.kind === "write") {
    const record: UserPathRecord = {
      before: before.value === null ? null : { value: before.value, type: before.type },
      after: { value: planned.value, type: planned.type },
      ...(createdShimDir ? { createdShimDir: true } : {}),
    };
    try {
      await records.writeText(JSON.stringify(record));
    } catch {
      // The cleared record stays empty.
    }
  }
  return result;
}

async function clearRecord(records: UserPathRecordFile): Promise<boolean> {
  try {
    if (records.readText() === null) return true;
  } catch {
    // Unreadable: overwrite it.
  }
  try {
    await records.writeText("null");
    return true;
  } catch {
    return false;
  }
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
      // A leftover record no longer equals the value and is cleared by the next Add.
    }
  }
  return result;
}

/** Whether the last recorded Add created the command folder. */
export function recordedShimDirCreated(records?: UserPathRecordFile): boolean {
  try {
    return parseRecord(records?.readText() ?? null)?.createdShimDir === true;
  } catch {
    return false;
  }
}
