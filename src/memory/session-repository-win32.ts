import { WindowsSearchAdmission, type SearchIndexWork } from "./session-search-admission-win32.js";
import { lstatSync, readFileSync } from "node:fs";
import { bindWindowsJournal, bindWindowsSessionAppend, bindWindowsSessionSearch, bindWindowsSessionWrite } from "../shared/ave-home-configuration-access.js";
import { readWindowsSearchIndex } from "./session-search-core-win32.js";
import { join } from "node:path";
import { isValidSessionId } from "../shared/session-id.js";
import type { ScheduleRunRecord } from "../shared/routines-types.js";
import { projectRootKey } from "../shared/project-identity.js";
import type { SessionSearchIndexPolicy, SessionSearchIndexPolicySource } from "./session-search-index.js";
import { createLogger } from "../lib/logger.js";
import { isRecord } from "../shared/is-record.js";
import type { SessionSearchUnanswered } from "../shared/session-search.js";
import { parseStrictJsonText } from "../shared/strict-json.js";
import { encodeAppendRows, type AppendOptions, type AppendedTranscriptState, turnInflightPath, writeTurnInflightRecord, type TurnInflightRecord, type TurnInflightPartial } from "./session-turn-journal.js";
import {
  SessionRepository, liveTurnJournals, statPathIfPresent, versionOf,
  normalizeSessionKind, normalizeSessionMetadata, sessionMetadataInProject, MAX_PROJECT_ROOT_CHARS,
  type SessionSearchEntry, type ListSessionsOptions, type SessionMetadata, type TranscriptReplacement,
} from "./session-repository.js";

const log = createLogger("memory");

const SESSION_METADATA_FORBIDDEN_KEYS: ReadonlySet<string> = new Set();

function readSessionMetadataObject(path: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && lstatSync(path, { throwIfNoEntry: false }) === undefined) return null;
    throw error;
  }
  const parsed = parseStrictJsonText(raw, {
    maxDepth: 32,
    forbiddenKeys: SESSION_METADATA_FORBIDDEN_KEYS,
    nullPrototypeObjects: true,
    rejectNonFiniteNumbers: true,
    fail: () => { throw new SyntaxError("invalid session metadata"); },
  });
  if (!isRecord(parsed)) {
    throw new TypeError("session metadata must be an object");
  }
  return parsed;
}

export class WindowsSessionRepository extends SessionRepository {
  protected override readonly reuseIndex = false;
  private readonly getSearchIndexPolicy: () => SessionSearchIndexPolicy;
  private readonly admission?: WindowsSearchAdmission;
  /** Rows the index still owes. Full saves request projection when the journal closes. Reads always drain all rows. */
  private readonly pendingSearchWrites = new Map<string, boolean>();
  private searchSourceRevision = 0;
  private searchSourceWrites = 0;
  private publishingRepair?: Promise<void>;
  private readonly liveSearchRecovery = new Set<string>();
  private livePartialWrites = 0;
  private searchIndexState: "current" | "stale" | "discarded" = "current";
  private searchIndexChecked = false;

  constructor(options?: { aveDir?: string } & SessionSearchIndexPolicySource) {
    super(options);
    this.getSearchIndexPolicy = options?.getSearchIndexPolicy ?? (() => "enabled");
    if (options?.refreshSearchIndexPolicy) {
      this.admission = new WindowsSearchAdmission(options.refreshSearchIndexPolicy,
        () => this.searchSourceWrites ? undefined : this.searchSourceRevision);
    }
  }

  override closeSearchIndex(): void {
    // The last close can checkpoint the WAL. Release handles inside admitted operations, never at shutdown.
    this.admission?.close();
    this.pendingSearchWrites.clear();
    this.lastProjection = undefined;
  }

  private withSearchIndexPolicy(work: SearchIndexWork, read?: { bootQuery?: symbol; signal?: AbortSignal }): void {
    if (this.admission) this.admission.enqueue(work, read);
    else work(this.getSearchIndexPolicy, this.getSearchIndexPolicy);
  }

  private answerFromSearchIndex<T>(work: (...answer: Parameters<SearchIndexWork>) => T | Promise<T>, read?: { bootQuery?: symbol; signal?: AbortSignal }): Promise<T> {
    return new Promise((resolve, reject) => {
      this.withSearchIndexPolicy((...answer) => {
        try {
          resolve(work(...answer));
        } catch (error) {
          reject(error);
        }
      }, read);
    });
  }

  searchIndexIdle(): Promise<void> {
    return this.admission?.idle() ?? Promise.resolve();
  }

  /** A scheduling hint only. The read still claims and checks its own admission. */
  canJoinSearchAdmission(): boolean {
    return this.admission?.canJoinRead() ?? false;
  }

  /** Says why the index could not be read, so that a refused search is never shown as one without matches. */
  searchSessionsWithCurrentPolicy(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped"> = {},
    onAdmission?: (assertLive: () => void) => void, signal?: AbortSignal, bootQuery?: symbol): Promise<SessionSearchEntry[] | SessionSearchUnanswered> {
    // A write gives the admission batch no stable revision. A native start
    // cannot make that batch readable, even if the write finishes meanwhile.
    if ([...query.trim()].length < 2) return Promise.resolve([]);
    if (signal?.aborted || this.searchSourceWrites > 0) return Promise.resolve({ unanswered: "busy" });
    return this.answerFromSearchIndex<SessionSearchEntry[] | SessionSearchUnanswered>((admit, readPolicy) => {
      if (signal?.aborted) return { unanswered: "busy" };
      const revision = this.searchSourceRevision;
      const policy = admit();
      let scope: ReturnType<typeof bindWindowsSessionSearch>;
      if (policy === "enabled" || policy === "enabled-with-recovery") {
        try { scope = bindWindowsSessionSearch(this.aveDir); } catch { return { unanswered: "unavailable" }; }
      }
      if (policy !== "inactive") this.flushSearchWrites(admit, readPolicy);
      if (!this.canUseSearchIndex("read", admit)) {
        if (this.searchSourceWrites > 0) return { unanswered: "busy" };
        if (policy === "paused") return { unanswered: "off" };
        return { unanswered: policy === "inactive" && readPolicy() !== "inactive" ? "busy" : "unavailable" };
      }
      const assertLive = () => {
        scope?.current();
        if (revision !== this.searchSourceRevision || this.searchSourceWrites !== 0 || admit() !== policy) throw new Error("Session search authorization changed");
      };
      onAdmission?.(assertLive);
      const read = scope?.read;
      // Both sides of the asynchronous read must use the same project and kind.
      const filter = read ? { ...options } : options;
      return this.searchAdmittedHistory(query, filter, assertLive, signal,
        read ? () => readWindowsSearchIndex(read, query, filter) : undefined);
    }, { bootQuery, signal });
  }

  override searchSessionsIncludingHistory(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped"> = {},
    signal?: AbortSignal): Promise<SessionSearchEntry[] | SessionSearchUnanswered> {
    return this.searchSessionsWithCurrentPolicy(query, options, undefined, signal);
  }

  override searchSessions(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped"> = {}): SessionSearchEntry[] {
    // Require two code points; exactly two use LIKE because trigram MATCH requires three.
    if ([...query.trim()].length < 2) return [];
    // The synchronous compatibility API cannot acquire a native read. Never
    // open a second SQLite connection on behalf of an attached profile.
    if (!this.admission) {
      try { if (bindWindowsSessionSearch(this.aveDir)) return []; } catch { return []; }
    }
    const admit = this.admission === undefined ? this.getSearchIndexPolicy : (): SessionSearchIndexPolicy => "inactive";
    return this.canUseSearchIndex("read", admit) ? super.searchSessions(query, options) : [];
  }

  protected override bindTranscriptReplacement(sessionId: string, targetPath: string, archiveNumber?: number): TranscriptReplacement {
    const local = super.bindTranscriptReplacement(sessionId, targetPath, archiveNumber);
    return bindWindowsSessionWrite(this.aveDir, sessionId, targetPath, () => this.assertSessionWritable(sessionId), archiveNumber) ?? local;
  }

  protected override async saveSessionLocked(sessionId: string, targetPath: string, messages: unknown[], schedules?: ScheduleRunRecord[], hint?: "before-journal", archiveNumber?: number): Promise<void> {
    await this.mutateSessionSearchSource(sessionId, () =>
      this.commitSessionLocked(sessionId, targetPath, messages, schedules, archiveNumber), hint, messages);
  }

  protected override mutateSessionSearchSource(sessionId: string, write: () => Promise<void>, hint?: "before-journal", messages?: unknown[]): Promise<void> {
    // Resume publication, checkpoint metadata and input precede the journal.
    // Each is durable and marked for repair even if the journal never opens.
    const mode = this.admission && hint === "before-journal" ? "defer" : "project";
    return this.withSearchSourceWrite(sessionId, write, mode, messages);
  }

  protected override async appendTranscriptRows(
    sessionId: string, path: string, records: unknown[], expected: string | undefined, options: AppendOptions,
  ): Promise<AppendedTranscriptState | undefined> {
    const append = bindWindowsSessionAppend(this.aveDir, sessionId, path, () => this.assertSessionWritable(sessionId));
    if (!append) return super.appendTranscriptRows(sessionId, path, records, expected, options);
    const body = encodeAppendRows(records);
    if (Buffer.byteLength(body) > 32 * 1024 * 1024) return;
    const receipt = await append(body, before => versionOf(before) === expected);
    try {
      options.observe?.({ ...receipt, firstMessage: records[0], idValidationMs: options.idValidationMs ?? 0 });
    } catch {
      // A derived index can lose continuity evidence, never the durable append.
    }
    const { size, mtimeNs } = receipt.after;
    const mtimeMs = Number(mtimeNs / 1_000_000n) + Number(mtimeNs % 1_000_000n) / 1_000_000;
    return { size: Number(size), mtimeMs, version: versionOf(receipt.after) };
  }

  protected override appendSessionProgressLocked(
    sessionId: string,
    targetPath: string,
    ids: string[],
    rows: unknown[],
    messages: unknown[],
  ): Promise<"appended" | "rewritten"> {
    return this.withSearchSourceWrite(sessionId, () => super.appendSessionProgressLocked(sessionId, targetPath, ids, rows, messages));
  }

  protected override rewriteSessionProgressLocked(sessionId: string, targetPath: string, messages: unknown[]): Promise<void> {
    return this.withSearchSourceWrite(sessionId, () => super.rewriteSessionProgressLocked(sessionId, targetPath, messages));
  }

  private writeJournal(id: string, record: TurnInflightRecord, createOnly = false): Promise<void> {
    const journal = bindWindowsJournal(this.aveDir, id, () => this.assertSessionWritable(id));
    return journal ? journal.write(JSON.stringify(record), createOnly) : writeTurnInflightRecord(turnInflightPath(this.sessionsDir, id), record);
  }

  override async beginTurnJournal(sessionId: string, startedAt: number): Promise<void> {
    if (this.requiresLargeResume(sessionId)) throw new Error("Large session resume required before journaling");
    if (!isValidSessionId(sessionId)) {
      throw new Error(`beginTurnJournal: invalid sessionId "${sessionId}"`);
    }
    const path = turnInflightPath(this.sessionsDir, sessionId);
    const hadJournal = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    liveTurnJournals.set(path, (liveTurnJournals.get(path) ?? 0) + 1);
    try {
      if (hadJournal) {
        await this.withSearchSourceWrite(sessionId, async () => {
          const previous = bindWindowsJournal(this.aveDir, sessionId, () => {
            if (liveTurnJournals.get(path) !== 1) throw new Error("A concurrent turn owns this journal");
            this.assertSessionWritable(sessionId);
          });
          if (previous && !await previous.retire()) throw new Error("An earlier journal still needs recovery");
          await this.writeJournal(sessionId, { v: 1, startedAt }, true);
        });
      } else {
        await this.writeJournal(sessionId, { v: 1, startedAt }, true);
      }
    } catch (error) {
      this.endTurnJournal(sessionId);
      throw error;
    }
  }

  override async writeTurnPartial(sessionId: string, startedAt: number, partial: TurnInflightPartial | undefined): Promise<void> {
    if (this.requiresLargeResume(sessionId)) throw new Error("Large session resume required before journaling");
    if (!isValidSessionId(sessionId)) {
      throw new Error(`writeTurnPartial: invalid sessionId "${sessionId}"`);
    }
    if (partial && this.isTurnJournalLive(sessionId)) {
      await this.writeLivePartial(sessionId, startedAt, partial);
      return;
    }
    await this.withSearchSourceWrite(sessionId, async () => {
      await this.writeJournal(sessionId, partial ? { v: 1, startedAt, partial } : { v: 1, startedAt });
      if (!partial) this.liveSearchRecovery.delete(sessionId);
    });
  }

  /**
   * No reader folds the sidecar of a running turn, so its text is in no search row and the write leaves the revision
   * alone. It becomes searchable when the turn ends or the process does: the end counts as a change, and the persisted
   * intent covers the crash.
   */
  private async writeLivePartial(sessionId: string, startedAt: number, partial: TurnInflightPartial): Promise<void> {
    let durable = false;
    this.livePartialWrites += 1;
    try {
      const publishing = this.persistSearchRepairIntent();
      if (publishing) await publishing;
      durable = true;
      this.liveSearchRecovery.add(sessionId);
      await this.writeJournal(sessionId, { v: 1, startedAt, partial });
    } finally {
      this.livePartialWrites -= 1;
      if (durable && !this.isTurnJournalLive(sessionId)) {
        this.liveSearchRecovery.delete(sessionId);
        this.markSessionChanged(sessionId);
      }
    }
  }

  protected override onTurnJournalEnded(sessionId: string): void {
    // A live sidecar has already established its marker before its first byte landed.
    if (!this.liveSearchRecovery.delete(sessionId)) return;
    this.markSessionChanged(sessionId);
  }

  protected override prepareJournalRetirement(sessionId: string): (() => void | Promise<void>) | undefined {
    if (this.isTurnJournalLive(sessionId) || !lstatSync(turnInflightPath(this.sessionsDir, sessionId), { throwIfNoEntry: false })) return;
    const journal = bindWindowsJournal(this.aveDir, sessionId, () => {
      if (this.isTurnJournalLive(sessionId)) throw new Error("A new turn owns this journal");
      this.assertSessionWritable(sessionId);
    });
    if (!journal) return super.prepareJournalRetirement(sessionId);
    return async () => {
      // Losing the reply cannot undo the transcript or justify a second
      // publication. The native owner alone can retire this exact journal.
      try { await journal.retire(); }
      catch { log.warn("Journal retirement unconfirmed after transcript save"); }
    };
  }

  override async clearTurnJournal(sessionId: string): Promise<void> {
    if (!isValidSessionId(sessionId) || this.isTurnJournalLive(sessionId) || this.requiresLargeResume(sessionId)) return;
    const retire = this.prepareJournalRetirement(sessionId);
    if (!retire) return;
    await this.withSearchSourceWrite(sessionId, async () => {
      if (this.isTurnJournalLive(sessionId) || this.requiresLargeResume(sessionId)) return;
      await retire();
    });
  }

  protected override deleteSessionSearchSource(sessionId: string, write: () => void): Promise<void> {
    return this.mutateSessionSearchSource(sessionId, async () => write());
  }

  private scheduleSearchWrites(): void {
    this.withSearchIndexPolicy((...answer) => this.flushSearchWrites(...answer));
  }

  /** Only this conversation's row is out of date, not the whole index. */
  private markSessionChanged(sessionId: string): void {
    this.searchSourceRevision += 1;
    if (this.admission) this.pendingSearchWrites.set(sessionId, this.pendingSearchWrites.get(sessionId) ?? false);
    else this.searchIndexState = "stale";
  }

  protected override withSearchSourceChange(write: () => Promise<void>): Promise<void> {
    return this.withSearchSourceWrite(undefined, write);
  }

  private async withSearchSourceWrite<T>(
    sessionId: string | undefined, write: () => Promise<T>, mode: "defer" | "project" = "defer", messages?: unknown[],
  ): Promise<T> {
    this.searchSourceRevision += 1;
    this.searchSourceWrites += 1;
    try {
      // Block reads before the first suspension, including contention while establishing the durable intent.
      const publishing = this.persistSearchRepairIntent();
      if (publishing) await publishing;
      const result = await write();
      if (sessionId === undefined || (!this.admission && mode === "defer")) this.searchIndexState = "stale";
      else this.pendingSearchWrites.set(sessionId, mode === "project" || this.pendingSearchWrites.get(sessionId) === true);
      return result;
    } catch (error) {
      this.searchIndexState = "stale";
      throw error;
    } finally {
      this.searchSourceRevision += 1;
      this.searchSourceWrites -= 1;
      if (this.searchSourceWrites === 0) {
        // The answer and its usage summary can both replace the same row.
        // Closing the journal schedules the final version. A concurrent
        // search or another completed turn can still project it earlier.
        for (const [id, due] of this.pendingSearchWrites) {
          if (!due || (this.admission && this.isTurnJournalLive(id))) continue;
          if (this.admission) this.scheduleSearchWrites();
          else this.flushSearchWrites(this.getSearchIndexPolicy, this.getSearchIndexPolicy, sessionId, messages);
          break;
        }
      }
    }
  }

  private flushSearchWrites(admit: Parameters<SearchIndexWork>[0], readPolicy: Parameters<SearchIndexWork>[1],
    savedId?: string, messages?: unknown[]): void {
    const pending = this.pendingSearchWrites;
    if (pending.size === 0) return;
    // The sources moved during the check. The rows stay owed; only a refused policy asks for a full repair.
    if (admit() === "inactive" && readPolicy() !== "inactive") return;
    // Recovery may have already projected every pending source change.
    if (!this.canUseSearchIndex("write", admit) || pending.size === 0) return;
    try {
      if (!this.searchIndex.open()) throw new Error("could not open session search index for writing");
      for (const sessionId of pending.keys()) {
        if (!this.writeSessionSearchRow(sessionId, sessionId === savedId ? messages : undefined)) {
          throw new Error("could not commit session search row");
        }
      }
      this.clearSearchRepairIntent();
    } catch (error) {
      this.searchIndexState = "stale";
      log.warn({ error }, "could not project queued session search changes");
    } finally {
      this.searchIndex.close();
      pending.clear();
    }
  }

  private persistSearchRepairIntent(): Promise<void> | undefined {
    if (this.publishingRepair) return this.publishingRepair;
    if (this.hasSearchRepairIntent()) {
      // The caller has already counted itself. A pre-existing marker with no other owner means crash recovery.
      if (this.searchSourceWrites + this.livePartialWrites === 1 && !this.pendingSearchWrites.size && !this.liveSearchRecovery.size) {
        this.searchIndexState = "stale";
      }
      return undefined;
    }
    this.publishingRepair = this.publishSearchRepair().then(written => {
      if (!written) throw new Error("Session directory changed before search repair marker publication");
    }).finally(() => { this.publishingRepair = undefined; });
    return this.publishingRepair;
  }

  protected override clearSearchRepairIntent(): void {
    if (this.searchSourceWrites > 0 || this.livePartialWrites > 0 || this.liveSearchRecovery.size > 0) return;
    super.clearSearchRepairIntent();
  }

  private pauseSearchIndex(): void {
    if (this.searchIndexState === "discarded" && !this.hasSearchRepairIntent()) return;
    this.searchIndexState = "stale";
    this.lastProjection = undefined;
    this.searchIndex.discard();
    this.clearSearchRepairIntent();
    this.pendingSearchWrites.clear();
    this.searchIndexState = "discarded";
  }

  private canUseSearchIndex(operation: "read" | "write", admit: () => SessionSearchIndexPolicy): boolean {
    try {
      if (this.searchSourceWrites > 0) return false;
      const policy = admit();
      if (policy === "inactive") {
        this.lastProjection = undefined;
        if (operation === "write") this.searchIndexState = "stale";
        return false;
      }
      if (policy === "paused") {
        this.pauseSearchIndex();
        return false;
      }
      if (this.searchIndexState !== "current" || (this.pendingSearchWrites.size === 0 && this.liveSearchRecovery.size === 0 && this.hasSearchRepairIntent())) {
        this.rebuildSessionSearchRows();
      }
      if (policy === "enabled-with-recovery" && !this.searchIndexChecked) {
        if (statPathIfPresent(this.searchIndex.getDbPath()) === null || !this.hasUsableIndex("recovery")) {
          this.rebuildSessionSearchRows();
        }
        this.searchIndexChecked = true;
      }
      return true;
    } catch (error) {
      log.warn({ error }, "could not update session search index state");
      return false;
    }
  }

  private hasUsableIndex(check: "boot" | "recovery"): boolean {
    return this.withOpenIndex(index => {
      const rows = index.rowCount({ onCorruption: "discard" });
      return rows > 0 || (rows === 0 && check === "boot" && this.listSessionJsonlFiles().length === 0);
    }) ?? false;
  }

  private rebuildSessionSearchRows(): void {
    this.lastProjection = undefined;
    this.searchIndexState = "stale";
    try {
      if (!this.searchIndex.open({ recoverCorruption: true })) {
        throw new Error("search index could not be opened for repair");
      }

      this.writeRebuiltSearchRows();
      this.clearSearchRepairIntent();
      this.pendingSearchWrites.clear();
      this.searchIndexState = "current";
      this.searchIndexChecked = true;
    } finally {
      this.searchIndex.close();
    }
  }

  private repairAdmittedSearchRowsForProjectDetach(admit: () => SessionSearchIndexPolicy): void {
    if (this.searchSourceWrites > 0) return;
    try {
      const policy = admit();
      if (policy === "inactive") return;
      if (policy === "paused") this.pauseSearchIndex();
      else this.rebuildSessionSearchRows();
    } catch (cause) {
      throw Object.assign(
        new Error("workspace session search index repair failed"),
        { code: "SESSION_SEARCH_INDEX_REPAIR_FAILED", cause },
      );
    }
  }

  override verifyOrRebuildSearchIndex(): Promise<void> {
    return this.answerFromSearchIndex((admit) => {
      if (this.canUseSearchIndex("read", admit) && !this.hasUsableIndex("boot")) this.rebuildSessionSearchRows();
    });
  }

  protected override writeCheckpointSnapshotLocked(targetPath: string, lines: string): Promise<void> {
    return this.withSearchSourceChange(async () => {
      await this.replaceSessionFile(targetPath, lines);
    });
  }

  protected override beforeMetadataWrite(path: string): void {
    // A metadata update must not replace an unreadable sidecar with default scope.
    readSessionMetadataObject(path);
  }

  override countSessionsInProject(projectRoot: string): number {
    if (!projectRootKey(projectRoot)) return 0;
    let count = 0;
    for (const { sessionId, targetPath } of this.sessionMetadataTargets()) {
      let parsed: Record<string, unknown> | null;
      try {
        parsed = readSessionMetadataObject(targetPath);
      } catch (error) {
        const errorName = error instanceof Error ? error.name : "UnknownError";
        log.warn("countSessionsInProject: invalid metadata for %s (%s)", sessionId, errorName);
        throw Object.assign(new Error("workspace session metadata unreadable"), { code: "SESSION_METADATA_INVALID", cause: error });
      }
      if (parsed !== null && sessionMetadataInProject(parsed, projectRoot)) count += 1;
    }
    return count;
  }

  protected override readProjectDetachMetadata(targetPath: string): Record<string, unknown> | null {
    return readSessionMetadataObject(targetPath);
  }

  protected override repairAllSessionSearchRowsForProjectDetach(): void {
    this.withSearchIndexPolicy((admit) => this.repairAdmittedSearchRowsForProjectDetach(admit));
  }

  protected override beforeTranscriptBump(): void {
    // Card delivery and promotion of its conversation are one synchronous operation.
    // A terminal failure refuses the bump before it can invalidate durable search results.
    this.markSearchRepair();
    this.searchIndexState = "stale";
    this.searchSourceRevision += 1;
  }

  protected override readSessionMetadataForSearch(sessionId: string): SessionMetadata | null {
    const path = join(this.sessionsDir, `${sessionId}.meta.json`);
    try {
      const metadata = readSessionMetadataObject(path);
      if (metadata === null) return null;
      const { sessionKind, routineId, projectRoot } = metadata;
      if (sessionKind !== undefined && sessionKind !== normalizeSessionKind(sessionKind)
        || routineId !== undefined && (typeof routineId !== "string" || routineId.trim().length === 0)
        || projectRoot !== undefined && (
          typeof projectRoot !== "string" || projectRoot.includes("\0")
          || projectRoot.trim().length === 0 || projectRoot.trim().length > MAX_PROJECT_ROOT_CHARS
        )) {
        throw new TypeError("invalid search scope");
      }
      return normalizeSessionMetadata(metadata);
    } catch {
      throw new Error("invalid session metadata for search");
    }
  }

  override loadSessionMetadata(sessionId: string): SessionMetadata | null {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`loadSessionMetadata: invalid sessionId "${sessionId}"`);
    }
    const path = join(this.sessionsDir, `${sessionId}.meta.json`);
    try {
      const parsed = readSessionMetadataObject(path);
      return parsed === null ? null : normalizeSessionMetadata(parsed);
    } catch (err) {
      // Warn on metadata parse or I/O failures while retaining the null return contract.
      log.warn(`loadSessionMetadata failed for ${sessionId}: %s`, (err as Error).message);
      return null;
    }
  }

}
