import { createSerialQueue } from "../lib/serial-queue.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../lib/logger.js";
import { prepareJsonWrite, writeAuthorityFileAtomicAtPath } from "../main/storage/feature-namespace.js";
import { isRecord } from "../shared/is-record.js";
import type { MemoryIdleWorkItem } from "../shared/memory-detail.js";
import type { MemoryUndoResult } from "../shared/memory-save-result.js";
import { projectRootEquals } from "../shared/project-identity.js";
import type { MemoryManager, ProjectScopedMemoryOptions } from "./memory-manager.js";

const log = createLogger("idle-work");

const IDLE_WORK_FILE = "idle-work.json";
const MAX_ENTRIES = 30;
const MAX_ENTRY_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_HANDLED_SOURCES = 200;
const MAX_KEPT_MEMORIES = 500;

/** One change made while the person was away, with what its undo needs. Memories are named by id only, so a deleted one leaves no text. */
export type IdleWorkChange =
  | { kind: "preferences"; before: string; after: string }
  | { kind: "overview"; projectRoot?: string; generatedAt: string; sourceCount: number }
  | { kind: "retired"; projectRoot?: string; memoryId: string; retiredFile: string }
  | { kind: "expiry"; projectRoot?: string; memoryId: string; expiresAt: string; previous?: string };

type IdleWorkEntry = IdleWorkChange & { id: string; at: string; undone?: true };

interface IdleWorkState {
  v: 1;
  /** Source set -> fingerprint of the sources idle work last handled, so unchanged sources are never sent twice, also after a restart. */
  handled: Record<string, string>;
  /** Memories whose retirement or end date the person took back; the lifecycle pass leaves them alone. */
  kept: string[];
  entries: IdleWorkEntry[];
}

function parseEntry(value: unknown): IdleWorkEntry | null {
  if (!isRecord(value)) return null;
  const text = (...keys: string[]) => keys.every((key) => typeof value[key] === "string");
  const optionalText = (...keys: string[]) => keys.every((key) => value[key] === undefined || typeof value[key] === "string");
  if (!text("id", "at") || !Number.isFinite(Date.parse(value.at as string)) || !optionalText("projectRoot", "previous")) return null;
  if (value.undone !== undefined && value.undone !== true) return null;
  const valid = value.kind === "preferences" ? text("before", "after")
    : value.kind === "overview" ? text("generatedAt") && typeof value.sourceCount === "number"
    : value.kind === "retired" ? text("memoryId", "retiredFile")
    : value.kind === "expiry" && text("memoryId", "expiresAt");
  return valid ? value as unknown as IdleWorkEntry : null;
}

/** What a stored record holds, and whether all of it could be read. */
function parseState(raw: unknown): { state: IdleWorkState; whole: boolean } {
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.handled) || !Array.isArray(raw.kept) || !Array.isArray(raw.entries)) {
    return { state: { v: 1, handled: {}, kept: [], entries: [] }, whole: false };
  }
  const handled = Object.entries(raw.handled).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  const kept = raw.kept.filter((id): id is string => typeof id === "string");
  const entries = raw.entries.flatMap((entry) => parseEntry(entry) ?? []);
  return {
    state: { v: 1, handled: Object.fromEntries(handled), kept, entries },
    whole: handled.length === Object.keys(raw.handled).length && kept.length === raw.kept.length && entries.length === raw.entries.length,
  };
}

/** The record of idle maintenance beside the memories: one small file, one writer. */
export class IdleWorkLog {
  private readonly path: string;
  private readonly enqueue = createSerialQueue();

  constructor(memoryDir: string) {
    this.path = join(memoryDir, IDLE_WORK_FILE);
  }

  isHandled(source: string, fingerprint: string): boolean {
    return this.read().handled[source] === fingerprint;
  }

  markHandled(source: string, fingerprint: string): Promise<void> {
    return this.update((state) => {
      const { [source]: _previous, ...others } = state.handled;
      state.handled = Object.fromEntries([...Object.entries(others), [source, fingerprint]].slice(-MAX_HANDLED_SOURCES));
    });
  }

  keptMemoryIds(): ReadonlySet<string> {
    return new Set(this.read().kept);
  }

  keep(memoryId: string): Promise<void> {
    const id = memoryId.toLowerCase();
    return this.update((state) => { state.kept = [...state.kept.filter((kept) => kept !== id), id].slice(-MAX_KEPT_MEMORIES); });
  }

  /** Resolves with the entry's id once it is on disk. */
  async add(change: IdleWorkChange): Promise<string> {
    const id = randomUUID();
    await this.update((state) => { state.entries = [{ ...change, id, at: new Date().toISOString() }, ...state.entries]; });
    return id;
  }

  remove(id: string): Promise<void> {
    return this.update((state) => { state.entries = state.entries.filter((entry) => entry.id !== id); });
  }

  markUndone(id: string): Promise<void> {
    return this.update((state) => { state.entries = state.entries.map((entry) => entry.id === id ? { ...entry, undone: true } : entry); });
  }

  /** Newest first. */
  entries(): IdleWorkEntry[] {
    const oldest = Date.now() - MAX_ENTRY_AGE_MS;
    return this.read().entries.filter((entry) => Date.parse(entry.at) >= oldest).slice(0, MAX_ENTRIES);
  }

  private update(change: (state: IdleWorkState) => void): Promise<void> {
    return this.enqueue(async () => {
      let state = parseState(undefined).state;
      // A record that cannot be read now is never written over; a damaged one is copied aside first.
      const current = await prepareJsonWrite(this.path, { validate: (raw) => {
        const parsed = parseState(raw);
        state = parsed.state;
        return parsed.whole;
      } });
      change(state);
      const oldest = Date.now() - MAX_ENTRY_AGE_MS;
      state.entries = state.entries.filter((entry) => Date.parse(entry.at) >= oldest).slice(0, MAX_ENTRIES);
      await writeAuthorityFileAtomicAtPath(this.path, `${JSON.stringify(state)}\n`, { validate: () => {
        if (!current()) throw new Error("The idle work record changed before it was written");
      }, publish: () => {} });
    });
  }

  private read(): IdleWorkState {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.path, "utf-8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return parseState(undefined).state;
      if (!(error instanceof SyntaxError)) throw error;
    }
    const { state, whole } = parseState(raw);
    // A damaged file costs one repeated pass and the list, never a memory.
    if (!whole) log.warn("the idle work record is damaged; only its readable part counts");
    return state;
  }
}

function inScope(entry: IdleWorkEntry, options: ProjectScopedMemoryOptions): boolean {
  return entry.kind === "preferences" || entry.projectRoot === undefined || projectRootEquals(entry.projectRoot, options.projectRoot);
}

function changedLines(from: string, to: string): string[] {
  const known = new Set(from.split(/\r?\n/).map((line) => line.trim()));
  const changed = to.split(/\r?\n/).filter((line) => line.trim() && !known.has(line.trim())).map((line) => line.replace(/^\s*[-*]\s+/, ""));
  return [...new Set(changed)];
}

/** The list the memory screen shows for one project: its own changes and the global ones. */
export function readIdleWork(manager: MemoryManager, options: ProjectScopedMemoryOptions): MemoryIdleWorkItem[] {
  const entries = manager.idleWork.entries().filter((entry) => inScope(entry, options));
  if (entries.length === 0) return [];
  const retired = new Map(manager.listRetiredMemories(options).map((item) => [item.retiredFile, item]));
  const titles = new Map(manager.listMemoryEntries({ ...options }).flatMap((note) => note.id ? [[note.id.toLowerCase(), note.title] as const] : []));
  const describe = (entry: IdleWorkEntry): MemoryIdleWorkItem[] => {
    const base = { id: entry.id, at: entry.at, ...(entry.undone ? { undone: true as const } : {}) };
    switch (entry.kind) {
      case "preferences":
        return [{ ...base, kind: entry.kind, added: changedLines(entry.before, entry.after), removed: changedLines(entry.after, entry.before) }];
      case "overview":
        return [{ ...base, kind: entry.kind, sourceCount: entry.sourceCount, scope: entry.projectRoot ? "project" : "global" }];
      case "retired": {
        const item = retired.get(entry.retiredFile);
        const title = item?.title ?? titles.get(entry.memoryId.toLowerCase());
        // Neither retired nor active any more: the person deleted it.
        if (title === undefined) return [];
        return [{ ...base, kind: entry.kind, title, ...(item?.reason ? { reason: item.reason } : {}), ...(item ? {} : { undone: true as const }) }];
      }
      case "expiry": {
        const title = titles.get(entry.memoryId.toLowerCase());
        return title === undefined ? [] : [{ ...base, kind: entry.kind, title, expiresAt: entry.expiresAt }];
      }
    }
  };
  return entries.flatMap(describe);
}

/** Take one change back. "changed" when what it wrote was edited or replaced since, so an undo never discards newer work. */
export async function undoIdleWork(manager: MemoryManager, id: string): Promise<MemoryUndoResult> {
  const entry = manager.idleWork.entries().find((item) => item.id === id);
  if (!entry) return { ok: false, error: "not-found" };
  if (entry.undone) return { ok: false, error: "changed" };
  const scope = "projectRoot" in entry && entry.projectRoot ? { projectRoot: entry.projectRoot } : {};
  switch (entry.kind) {
    case "preferences":
      if (!await manager.updateUserPreferencesIfUnchanged(entry.after, entry.before)) return { ok: false, error: "changed" };
      break;
    case "overview":
      if (await manager.discardConsolidatedOverview(scope, entry.generatedAt) === "changed") return { ok: false, error: "changed" };
      break;
    case "retired":
      await manager.restoreRetiredMemory(entry.retiredFile, scope, "user");
      break;
    case "expiry":
      await manager.setMemoryExpiresAt(entry.memoryId, entry.previous, scope, entry.expiresAt);
      await manager.idleWork.keep(entry.memoryId);
      break;
  }
  await manager.idleWork.markUndone(id);
  return { ok: true, undone: "idle-work" };
}
