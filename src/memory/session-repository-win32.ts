import { runIndexTransaction, indexTransactionsIdle } from "./session-index-queue.js";
import { SearchReconciliationInterrupted } from "./session-search-reconcile.js";
import { WindowsSearchAdmission, type SearchIndexWork } from "./session-search-admission-win32.js";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { beginWindowsSessionTurn, bindWindowsActiveSession, bindWindowsCheckpointRetirement, bindWindowsCheckpointSnapshot, bindWindowsDeletionMarker, bindWindowsJournal, bindWindowsMetadataOwner, bindWindowsMetadataWrite, bindWindowsSearchRepair, bindWindowsSessionAppend, bindWindowsSessionDeletion, bindWindowsSessionRecovery, bindWindowsSessionSearch, bindWindowsSessionTouch, bindWindowsSessionWrite, bindWindowsToolResult, hasWindowsSessionOwner, windowsJournalIdentity, windowsTurnOwnerSignal, withRestoredSessionOwner } from "../shared/ave-home-configuration-access.js";
import { publishWindowsIndex, readWindowsSearchIndex, readWindowsSessionCatalog, type SearchOwner } from "./session-search-core-win32.js";
import { join } from "node:path";
import { isValidSessionId } from "../shared/session-id.js";
import type { ScheduleRunRecord } from "../shared/routines-types.js";
import type { SessionSearchIndexPolicy, SessionSearchIndexPolicySource } from "./session-search-index.js";
import { createLogger } from "../lib/logger.js";
import { isRecord } from "../shared/is-record.js";
import type { SessionSearchUnanswered } from "../shared/session-search.js";
import { parseStrictJsonText } from "../shared/strict-json.js";
import { encodeAppendRows, type AppendOptions, type AppendedTranscriptState, turnInflightPath, writeTurnInflightRecord, type TurnInflightRecord, type TurnInflightPartial } from "./session-turn-journal.js";
import {
  SessionRepository, liveTurnJournals, versionOf,
  parseCheckedSessionMetadata, SessionMetadataCorruptError,
  type SessionSearchEntry, type ListSessionsOptions, type SessionMetadata, type TranscriptReplacement,
} from "./session-repository.js";

const log = createLogger("memory");
type SearchAnswer = SessionSearchEntry[] | SessionSearchUnanswered;

function readSessionMetadataObject(path: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && lstatSync(path, { throwIfNoEntry: false }) === undefined) return null;
    throw error;
  }
  return parseCheckedSessionMetadata(raw);
}

// The probe epoch belongs to the process, not the repository. runIndexTransaction
// serializes native transactions, so at most one can be publishing at a time.
let publishingIndex = false;
function waitForPublication(): Promise<void> | undefined {
  return publishingIndex ? indexTransactionsIdle() : undefined;
}

export class WindowsSessionRepository extends SessionRepository {
  protected override readonly reuseIndex = false;

  override beginOwnedTurn(sessionId: string) {
    return beginWindowsSessionTurn(this.aveDir, sessionId);
  }

  protected override sessionCatalog(names: string[]) {
    if (names.length > 20_000 || !hasWindowsSessionOwner(this.aveDir)) return;
    const owner = bindWindowsSessionSearch(this.aveDir);
    if (!owner) throw new Error("Session catalog owner unavailable");
    return { read: () => readWindowsSessionCatalog(owner, names), current: owner.current };
  }

  private readonly getSearchIndexPolicy: () => SessionSearchIndexPolicy;
  private readonly currentInteractiveSearchPolicy: SessionSearchIndexPolicySource["currentInteractiveSearchPolicy"];
  private readonly admission?: WindowsSearchAdmission;
  /** Rows the index still owes. Full saves request projection when the journal closes. Reads always drain all rows. */
  private readonly pendingSearchWrites = new Map<string, boolean>();
  // The index no longer contains these rows. Keep the durable repair intent
  // through restart, but don't rebuild every healthy row on each keystroke.
  private readonly excludedSearchRows = new Set<string>();
  private excludedMarker?: string;
  private searchSourceRevision = 0;
  private searchSourceWrites = 0;
  private readonly searchWaiters = new Set<(ready: boolean) => void>();
  private publishingRepair?: Promise<void>;
  private removingRepair?: Promise<void>;
  private readonly liveSearchRecovery = new Set<string>();
  private livePartialWrites = 0;
  private searchIndexState: "current" | "publishing" | "stale" | "discarded" = "current";
  private searchIndexChecked = false;
  private searchClosed = false;
  private localIndexIdentity?: string;
  /** Conversations whose last save failed, and whether the person was told. */
  private readonly unsaved = new Map<string, boolean>();
  /** The exact journal each loaded history was folded from. */
  private readonly foldedJournals = new Map<string, string>();

  constructor(options?: { aveDir?: string } & SessionSearchIndexPolicySource) {
    super(options);
    this.getSearchIndexPolicy = options?.getSearchIndexPolicy ?? (() => "enabled");
    if (options?.refreshSearchIndexPolicy) {
      this.currentInteractiveSearchPolicy = options.currentInteractiveSearchPolicy;
      this.admission = new WindowsSearchAdmission(options.refreshSearchIndexPolicy,
        () => this.searchSourceWrites ? undefined : this.searchSourceRevision,
        waitForPublication);
    }
  }

  override closeSearchIndex(): void {
    this.searchClosed = true;
    this.cancelSearchReconciliation();
    // The last close can checkpoint the WAL. Release handles inside admitted operations, never at shutdown.
    this.admission?.close();
    for (const finish of this.searchWaiters) finish(false);
    this.searchSourceRevision++;
    // A publication can still be sealing an earlier snapshot. Its completion
    // must see every later write, or it could erase their only recovery marker.
    this.lastProjection = undefined;
  }

  private withSearchIndexPolicy(work: SearchIndexWork, read?: { bootQuery?: symbol; signal?: AbortSignal }): void {
    if (this.searchClosed) work(() => "inactive", () => "inactive");
    else if (this.admission) this.admission.enqueue(work, read);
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

  async searchIndexIdle(): Promise<void> {
    await this.admission?.idle();
    await indexTransactionsIdle();
  }

  /** A scheduling hint only. The read still claims and checks its own admission. */
  canJoinSearchAdmission(): boolean {
    return this.admission?.canJoinRead() ?? false;
  }

  // A wake-up carries no read permission. A replacement query or shutdown
  // releases its waiter even if the writer never comes back.
  private waitForSearchWrites(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (!this.searchSourceWrites) return Promise.resolve(true);
    return new Promise(resolve => {
      const finish = (ready: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.searchWaiters.delete(finish);
        resolve(ready);
      };
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, 200);
      signal.addEventListener("abort", cancel, { once: true });
      this.searchWaiters.add(finish);
    });
  }

  /** Says why the index could not be read, so that a refused search is never shown as one without matches. */
  async searchSessionsWithCurrentPolicy(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped"> = {},
    onAdmission?: (assertLive: () => void) => void, signal?: AbortSignal, bootQuery?: symbol,
    canResume?: () => boolean): Promise<SessionSearchEntry[] | SessionSearchUnanswered> {
    // A write gives the admission batch no stable revision. A native start
    // cannot make that batch readable, even if the write finishes meanwhile.
    if ([...query.trim()].length < 2) return [];
    if (signal?.aborted) return { unanswered: "busy" };
    // Waiting for an active writer does not start a probe. A source change
    // during the first probe allows one fresh admission with no boot proof.
    const resume = async (checked: boolean): Promise<SessionSearchEntry[] | SessionSearchUnanswered> => {
      if (!signal || !canResume || !await this.waitForSearchWrites(signal) || signal.aborted
        || this.searchSourceWrites || !canResume()) {
        return { unanswered: "busy" };
      }
      return this.searchSessionsWithCurrentPolicy(query, options, onAdmission, signal, undefined, checked ? undefined : canResume);
    };
    if (this.searchSourceWrites) return resume(false);
    const requested = this.searchSourceRevision;
    // Never put a reused proof into the admission queue: a write, repair or
    // noninteractive reader could otherwise join this query's batch.
    let current: (() => SessionSearchIndexPolicy) | undefined;
    if (canResume && signal && !bootQuery && !this.searchClosed && this.currentInteractiveSearchPolicy
      && this.searchIndexChecked && this.searchIndexState === "current" && !this.pendingSearchWrites.size && !this.excludedSearchRows.size) {
      try {
        current = await this.currentInteractiveSearchPolicy();
        if (signal.aborted || this.searchClosed || !canResume()) return { unanswered: "busy" };
        if (current && current() !== "enabled-with-recovery") current = undefined;
        if (requested !== this.searchSourceRevision) return resume(true);
        if (current && (this.hasSearchRepairIntent() || this.excludedSearchRows.size ||
          (this.localIndexIdentity && this.indexIdentity() !== this.localIndexIdentity))) current = undefined;
      } catch {
        if (signal.aborted || this.searchClosed || !canResume()) return { unanswered: "busy" };
        current = undefined;
      }
    }
    const answer = (admit: () => SessionSearchIndexPolicy, readPolicy: () => SessionSearchIndexPolicy): SearchAnswer | Promise<SearchAnswer> => {
      if (signal?.aborted) return { unanswered: "busy" };
      const revision = this.searchSourceRevision;
      const policy = admit();
      if (policy === "inactive" && requested !== revision && readPolicy() !== "inactive") return resume(true);
      let scope: ReturnType<typeof bindWindowsSessionSearch>;
      if (policy !== "inactive") {
        try { scope = bindWindowsSessionSearch(this.aveDir); } catch { return { unanswered: "unavailable" }; }
      }
      if (!scope && !current && policy !== "inactive") {
        this.queueRecoveredRows(policy);
        this.flushSearchWrites(admit, readPolicy);
      }
      if (!scope && (current ? !this.localIndexIdentity || policy === "inactive" : !this.canUseSearchIndex("read", admit))) {
        if (this.searchSourceWrites > 0) return { unanswered: "busy" };
        if (policy === "paused") return { unanswered: "off" };
        return { unanswered: policy === "inactive" && readPolicy() !== "inactive" ? "busy" : "unavailable" };
      }
      const assertLive = () => {
        signal?.throwIfAborted();
        scope?.current();
        if (revision !== this.searchSourceRevision || this.searchSourceWrites !== 0 || admit() !== policy) throw new Error("Session search authorization changed");
      };
      const owner = scope;
      if (owner && policy === "paused") {
        return runIndexTransaction(async (): Promise<SessionSearchUnanswered> => {
          try { await this.syncNativeIndex(owner, policy, assertLive, readPolicy); } catch { return { unanswered: "unavailable" }; }
          return { unanswered: "off" };
        });
      }
      onAdmission?.(assertLive);
      // Both sides of the asynchronous read must use the same project and kind.
      const filter = owner ? { ...options } : options;
      return this.searchAdmittedHistory(query, filter, assertLive, signal, owner ? () => runIndexTransaction(async () => {
        assertLive();
        if (!current) this.queueRecoveredRows(policy);
        if (this.needsNativeSync(policy)) {
          if (current) throw new Error("Session index needs fresh admission");
          await this.syncNativeIndex(owner, policy, assertLive, readPolicy);
        }
        assertLive();
        return readWindowsSearchIndex(owner.read, query, filter);
      }) : undefined);
    };
    return current ? answer(current, current) : this.answerFromSearchIndex(answer, { bootQuery, signal });
  }

  override searchSessionsIncludingHistory(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped"> = {},
    signal?: AbortSignal): Promise<SessionSearchEntry[] | SessionSearchUnanswered> {
    return this.searchSessionsWithCurrentPolicy(query, options, undefined, signal);
  }

  override searchSessions(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped"> = {}): SessionSearchEntry[] {
    // Require two code points; exactly two use LIKE because trigram MATCH requires three.
    if (this.searchClosed || [...query.trim()].length < 2) return [];
    // The synchronous compatibility API cannot acquire a native read. Never
    // open a second SQLite connection on behalf of an attached profile.
    if (!this.admission) {
      try { if (bindWindowsSessionSearch(this.aveDir)) return []; } catch { return []; }
    }
    const admit = this.admission === undefined ? this.getSearchIndexPolicy : (): SessionSearchIndexPolicy => "inactive";
    if (this.excludedSearchRows.size && this.queueRecoveredRows(admit())) this.flushSearchWrites(admit, admit);
    return this.canUseSearchIndex("read", admit) ? super.searchSessions(query, options) : [];
  }

  protected override bindToolResultWriter(sessionId: string) {
    return bindWindowsToolResult(this.aveDir, sessionId, () => this.assertSessionWritable(sessionId));
  }

  protected override bindTranscriptReplacement(sessionId: string, targetPath: string, archiveNumber?: number): TranscriptReplacement {
    const local = super.bindTranscriptReplacement(sessionId, targetPath, archiveNumber);
    return bindWindowsSessionWrite(this.aveDir, sessionId, targetPath, () => this.assertSessionWritable(sessionId), archiveNumber) ?? local;
  }

  override async saveSession(sessionId: string, messages: unknown[], hint?: "before-journal"): Promise<void> {
    await this.withLiveOwner(sessionId, () => super.saveSession(sessionId, messages, hint));
  }

  override appendSessionProgress(sessionId: string, readMessages: unknown[] | (() => unknown[])): Promise<"appended" | "rewritten" | "unchanged"> {
    return this.withLiveOwner(sessionId, () => super.appendSessionProgress(sessionId, readMessages));
  }

  private async withLiveOwner<T>(sessionId: string, save: () => Promise<T>): Promise<T> {
    try {
      const result = await withRestoredSessionOwner(this.aveDir, sessionId, save);
      this.unsaved.delete(sessionId);
      return result;
    } catch (error) {
      if (hasWindowsSessionOwner(this.aveDir) && !this.unsaved.has(sessionId)) this.unsaved.set(sessionId, false);
      throw error;
    }
  }

  override get turnOwnerSignal(): AbortSignal | undefined {
    return windowsTurnOwnerSignal();
  }

  override claimUnsavedNotice(sessionId: string): boolean {
    if (this.unsaved.get(sessionId) !== false) return false;
    this.unsaved.set(sessionId, true);
    return true;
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
    options.observe?.(receipt);
    const { after } = receipt;
    const { size, mtimeNs } = after;
    const mtimeMs = Number(mtimeNs / 1_000_000n) + Number(mtimeNs % 1_000_000n) / 1_000_000;
    return { size: Number(size), mtimeMs, version: versionOf(after) };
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

  override beginTurnJournal(sessionId: string, startedAt: number): Promise<void> {
    return withRestoredSessionOwner(this.aveDir, sessionId, () => this.openTurnJournal(sessionId, startedAt));
  }

  private async openTurnJournal(sessionId: string, startedAt: number): Promise<void> {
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
          if (previous) {
            // A failed input save can leave the only copy of a recovered answer
            // in this journal. Only a later durable save can supersede it.
            if (!await previous.settle("retire") && (previous.identity === this.foldedJournals.get(sessionId)
              || !await previous.settle("aside"))) throw new Error("An earlier journal still needs recovery");
            this.foldedJournals.delete(sessionId);
          }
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

  protected override recoverOrphanedTurn(sessionId: string, messages: unknown[]): unknown[] | null {
    const before = windowsJournalIdentity(this.aveDir, sessionId);
    const recovered = super.recoverOrphanedTurn(sessionId, messages);
    if (recovered && before && before === windowsJournalIdentity(this.aveDir, sessionId)) this.foldedJournals.set(sessionId, before);
    return recovered;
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
      try {
        if (await journal.retire(this.foldedJournals.get(sessionId))) this.foldedJournals.delete(sessionId);
        else log.warn({ sessionId }, "Journal kept because the saved conversation does not hold its turn");
      } catch { log.warn("Journal retirement unconfirmed after transcript save"); }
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

  protected override prepareDeletionMarker(sessionId: string) {
    return bindWindowsDeletionMarker(this.aveDir, sessionId);
  }

  protected override prepareSessionDeletion(sessionId: string) {
    return bindWindowsSessionDeletion(this.aveDir, sessionId);
  }

  protected override deleteSessionSearchSource(sessionId: string, write: () => Promise<void>): Promise<void> {
    return this.mutateSessionSearchSource(sessionId, write);
  }

  private scheduleSearchWrites(savedId?: string, messages?: unknown[]): void {
    this.withSearchIndexPolicy((admit, readPolicy) => {
      try {
        const native = this.scheduleNativeSync(admit, readPolicy);
        if (native) {
          void native.catch(error => log.warn({ error }, "Session projection remains pending"));
        } else this.flushSearchWrites(admit, readPolicy, savedId, messages);
      } catch (error) {
        log.warn({ error }, "Could not admit session projection");
      }
    });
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
        for (const finish of this.searchWaiters) finish(true);
        // The answer and its usage summary can both replace the same row.
        // Closing the journal schedules the final version. A concurrent
        // search or another completed turn can still project it earlier.
        for (const [id, due] of this.pendingSearchWrites) {
          if (!due || (this.admission && this.isTurnJournalLive(id))) continue;
          if (this.admission) this.scheduleSearchWrites();
          else this.scheduleSearchWrites(sessionId, messages);
          break;
        }
      }
    }
  }

  private markerVersion(): string | undefined {
    const marker = lstatSync(join(this.sessionsDir, ".search-repair.json"), { bigint: true, throwIfNoEntry: false });
    if (!marker) return;
    if (!marker.isFile() || marker.nlink !== 1n) throw new Error("Invalid search repair marker");
    return versionOf(marker);
  }

  private needsFullRepair(): boolean {
    // A replacement marker may cover other conversations, even if another
    // local write is already queued. Only our exact marker has a known debt.
    return this.excludedMarker ? this.excludedMarker !== this.markerVersion()
      : !this.pendingSearchWrites.size && !this.liveSearchRecovery.size && this.hasSearchRepairIntent();
  }

  private retainExcludedRows(discard: boolean): boolean {
    this.excludedMarker = undefined;
    // Discard may retire the marker, not turn an unknown scope into an absent one.
    if (discard || !this.excludedSearchRows.size) return false;
    this.excludedMarker = this.markerVersion();
    if (!this.excludedMarker) throw new Error("Search repair marker disappeared");
    return true;
  }

  private queueRecoveredRows(policy: SessionSearchIndexPolicy): boolean {
    if (!this.excludedSearchRows.size || policy === "paused" || policy === "inactive"
      || this.searchSourceWrites || this.searchIndexState !== "current" || !this.excludedMarker) return false;
    // Rotate a bounded number of probes. A locked row must not starve later
    // ones. Projection re-reads the scope under the usual write admission.
    let left = Math.min(8, this.excludedSearchRows.size);
    let recovered = false;
    for (const id of this.excludedSearchRows) {
      if (!left--) break;
      this.excludedSearchRows.delete(id);
      this.excludedSearchRows.add(id);
      if (this.pendingSearchWrites.has(id) || this.isTurnJournalLive(id)) continue;
      // A probe never authorizes a write. Inconclusive reads leave the
      // existing exclusion and marker intact for the next admission.
      try { if (this.searchScope(id) === undefined) continue; } catch { continue; }
      this.pendingSearchWrites.set(id, false);
      recovered = true;
    }
    return recovered;
  }

  private needsNativeSync(policy: SessionSearchIndexPolicy): boolean {
    return this.searchIndexState !== "current" || this.pendingSearchWrites.size !== 0
      || this.needsFullRepair()
      || (policy === "enabled-with-recovery" && !this.searchIndexChecked);
  }

  private scheduleNativeSync(admit: () => SessionSearchIndexPolicy, readPolicy: () => SessionSearchIndexPolicy,
    reason: "write" | "detach" | "boot" = "write"): Promise<void> | undefined {
    const policy = admit();
    if (policy === "inactive") return;
    const owner = bindWindowsSessionSearch(this.aveDir);
    if (!owner) return;
    const revision = this.searchSourceRevision;
    const current = () => {
      owner.current();
      if (admit() !== policy || this.searchSourceWrites || revision !== this.searchSourceRevision) throw new Error("Session projection changed");
    };
    return runIndexTransaction(async () => {
      // The marker already covers queued projections. Only a publication
      // that began before shutdown may use the remaining owner lifetime.
      if (this.searchClosed && reason === "write") return;
      current();
      if (reason !== "write" || policy === "paused" || this.needsNativeSync(policy)) {
        await this.syncNativeIndex(owner, policy, current, readPolicy, reason);
      }
    });
  }

  private *pendingProjections(ids: Iterable<string>) {
    for (const id of ids) {
      yield this.sessionSearchInput(id, this.readSessionMetadataForSearch(id, true)) ?? { remove: id };
    }
  }

  private async clearNativeRepair(owner: SearchOwner, current: () => void, discard = false): Promise<void> {
    // Rows owed by a save that landed meanwhile still need the marker after a crash.
    if (this.searchSourceWrites || this.livePartialWrites || this.liveSearchRecovery.size
      || this.pendingSearchWrites.size || this.searchIndexState !== "publishing") return;
    const stamp = owner.repairStamp();
    current();
    if (this.retainExcludedRows(discard) || !stamp) return;
    this.removingRepair = owner.update(JSON.stringify({ op: "clear", stamp })).then(response => {
      if (response !== "ok") throw new Error("Session repair marker changed");
    }).finally(() => { this.removingRepair = undefined; });
    await this.removingRepair;
  }

  private async syncNativeIndex(owner: SearchOwner, policy: SessionSearchIndexPolicy, current: () => void,
    readPolicy: () => SessionSearchIndexPolicy, reason: "write" | "detach" | "boot" = "write"): Promise<void> {
    current();
    this.lastProjection = undefined;
    if (policy === "paused") {
      if (this.searchIndexState === "discarded" && !this.hasSearchRepairIntent()) return;
      await this.publishOwed(async () => {
        if (await owner.update('{"op":"discard"}') !== "ok") throw new Error("Session index discard refused");
        current();
        await this.clearNativeRepair(owner, current, true);
        current();
      });
      this.searchIndexState = "discarded";
      return;
    }
    if (reason === "boot") this.queueRecoveredRows(policy);
    let rebuild = reason === "detach" || this.searchIndexState !== "current" || this.needsFullRepair();
    if (!rebuild) {
      const state = await owner.update('{"op":"check"}');
      current();
      if (state !== "present" && state !== "empty" && state !== "repair") throw new Error("Session index check refused");
      if (reason === "boot" && state === "present") this.scheduleSearchReconciliation();
      rebuild = state === "repair" || (state === "empty" && (policy === "enabled-with-recovery"
        || (reason === "boot" && this.listSessionJsonlFiles().length > 0)));
    }
    if (rebuild || this.pendingSearchWrites.size) {
      // The stage stays private until it is committed. A save that lands in the
      // meantime is owed to the next update and does not start this one over.
      const live = (phase?: "begin" | "seal") => {
        owner.current();
        if (this.searchClosed && (phase === "begin" || (phase === "seal" && rebuild))) {
          throw new Error("Session search index closed");
        }
        if (readPolicy() !== policy) throw new Error("Session search policy changed");
      };
      await this.publishOwed(owed => this.publishNativeRows(owner, live, rebuild, owed));
    }
    this.searchIndexChecked = true;
  }

  private async publishOwed(publish: (owed: string[]) => Promise<void>): Promise<void> {
    const owed = new Map(this.pendingSearchWrites);
    this.pendingSearchWrites.clear();
    this.searchIndexState = "publishing";
    publishingIndex = true;
    try {
      await publish([...owed.keys()]);
      if (this.searchIndexState === "publishing") this.searchIndexState = "current";
    } catch (error) {
      for (const [id, due] of owed) this.pendingSearchWrites.set(id, due || this.pendingSearchWrites.get(id) === true);
      this.searchIndexState = "stale";
      throw error;
    } finally {
      publishingIndex = false;
    }
  }

  private async publishNativeRows(owner: SearchOwner, current: (phase?: "begin" | "seal") => void, rebuild: boolean, owed: string[]): Promise<void> {
    // A crash before the final receipt must force recovery, even if the
    // directory already contained a valid older index when repair began.
    const publishing = this.persistSearchRepairIntent(owner);
    if (publishing) {
      await publishing;
      current();
    }
    if (!rebuild && owed.length === 1) {
      const rows = [...this.pendingProjections(owed)];
      const row = rows[0];
      let matches = false;
      if (row && "content" in row && row.content.length < 256 * 1024) {
        current();
        const state = await owner.update(JSON.stringify({ op: "matches", row }));
        current();
        if (state !== "same" && state !== "changed") throw new Error("Unverified search row");
        matches = state === "same";
      }
      if (!matches) await publishWindowsIndex(owner, current, false, rows);
    } else {
      await publishWindowsIndex(owner, current, rebuild, rebuild ? this.sessionSearchInputs() : this.pendingProjections(owed));
    }
    current();
    await this.clearNativeRepair(owner, current);
    current();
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
      // Windows holds the file until close. A different database cannot inherit
      // the checked rows, even if it contains a row for the same conversation.
      const identity = this.indexIdentity();
      if (!identity || (this.localIndexIdentity && this.localIndexIdentity !== identity)) throw new Error("Session index changed before update");
      this.localIndexIdentity = identity;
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

  protected override publishSearchRepair(): Promise<boolean> {
    const publish = bindWindowsSearchRepair(this.aveDir);
    return publish ? publish() : super.publishSearchRepair();
  }

  private persistSearchRepairIntent(rebuildOwner?: SearchOwner): Promise<void> | undefined {
    // A writer arriving during native retirement must publish its own durable
    // intent before touching a source. It cannot borrow the retiring marker.
    if (this.removingRepair) return this.removingRepair.then(() => this.persistSearchRepairIntent(rebuildOwner));
    if (this.publishingRepair) return this.publishingRepair;
    let promote: (() => Promise<boolean>) | undefined;
    if (this.hasSearchRepairIntent()) {
      // The caller has already counted itself. A pre-existing marker with no other owner means crash recovery.
      if (this.searchSourceWrites + this.livePartialWrites === 1 && !this.pendingSearchWrites.size && !this.liveSearchRecovery.size
        && this.searchIndexState !== "publishing" && this.needsFullRepair()) {
        this.searchIndexState = "stale";
      }
      if (!rebuildOwner) return undefined;
      const prior = rebuildOwner.repairStamp();
      if (!prior) throw new Error("Search repair marker disappeared");
      if (!this.readOwedMarker()) return undefined;
      promote = bindWindowsSearchRepair(this.aveDir, prior);
      if (!promote) throw new Error("Search repair owner lost");
    }
    this.publishingRepair = (promote ? promote() : this.publishSearchRepair()).then(written => {
      if (!written) throw new Error("Session directory changed before search repair marker publication");
    }).finally(() => { this.publishingRepair = undefined; });
    return this.publishingRepair;
  }

  protected override clearSearchRepairIntent(discard = false): void {
    if (this.searchSourceWrites > 0 || this.livePartialWrites > 0 || this.liveSearchRecovery.size > 0) return;
    if (!discard && this.excludedSearchRows.size) this.markSearchRepair();
    if (!this.retainExcludedRows(discard)) super.clearSearchRepairIntent();
  }

  private pauseSearchIndex(): void {
    if (this.searchIndexState === "discarded" && !this.hasSearchRepairIntent()) return;
    this.searchIndexState = "stale";
    this.lastProjection = undefined;
    this.searchIndex.discard();
    this.localIndexIdentity = undefined;
    this.clearSearchRepairIntent(true);
    this.pendingSearchWrites.clear();
    this.searchIndexState = "discarded";
  }

  private indexIdentity(): string | undefined {
    const file = statSync(this.searchIndex.getDbPath(), { bigint: true, throwIfNoEntry: false });
    if (file?.isFile()) return `${file.dev}:${file.ino}:${file.birthtimeNs}`;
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
      const identity = this.indexIdentity();
      if (this.searchIndexState !== "current" || (this.localIndexIdentity && identity !== this.localIndexIdentity)
        || this.needsFullRepair()) {
        this.rebuildSessionSearchRows();
      } else {
        this.localIndexIdentity = identity;
        if (policy === "enabled-with-recovery" && !this.searchIndexChecked) {
          if (!identity || !this.hasUsableIndex("recovery")) this.rebuildSessionSearchRows();
          this.searchIndexChecked = true;
        }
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
      if (check === "boot" && rows > 0) this.scheduleSearchReconciliation();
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
      this.localIndexIdentity = this.indexIdentity();
      if (!this.localIndexIdentity) throw new Error("Missing rebuilt session index");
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
    return this.answerFromSearchIndex((admit, readPolicy) => {
      const native = this.scheduleNativeSync(admit, readPolicy, "boot");
      if (native) return native;
      if (this.excludedSearchRows.size && this.queueRecoveredRows(admit())) this.flushSearchWrites(admit, readPolicy);
      if (this.canUseSearchIndex("read", admit) && !this.hasUsableIndex("boot")) this.rebuildSessionSearchRows();
    });
  }

  protected override reconcileMissingSearchRows(signal: AbortSignal): Promise<boolean> {
    return this.answerFromSearchIndex<boolean>((admit, readPolicy) => {
      const policy = admit();
      if (signal.aborted || policy === "paused" || this.excludedSearchRows.size) return false;
      if (policy === "inactive") {
        if (readPolicy() !== "inactive") throw new SearchReconciliationInterrupted("Session source changed");
        return false;
      }
      const revision = this.searchSourceRevision;
      const owner = bindWindowsSessionSearch(this.aveDir);
      const current = () => {
        signal.throwIfAborted();
        owner?.current();
        if (this.searchSourceWrites || revision !== this.searchSourceRevision || this.pendingSearchWrites.size
          || this.livePartialWrites || this.liveSearchRecovery.size || this.searchIndexState === "publishing") {
          throw new SearchReconciliationInterrupted("Session source changed");
        }
        if (admit() !== policy || this.searchIndexState !== "current"
          || (!owner && (hasWindowsSessionOwner(this.aveDir) || this.localIndexIdentity !== this.indexIdentity()))) {
          throw new Error("Session search authorization changed");
        }
      };
      if (!owner) return this.reconcileAdmittedRows(current);
      let generation: string | undefined;
      return this.reconcileAdmittedRows(current, {
        page: afterRowId => runIndexTransaction(async () => {
          current();
          const raw = await owner.read(JSON.stringify({ afterRowId }));
          current();
          // Older owners return null for this request. Decline the entire pass,
          // never fall back to another connection or infer an empty page.
          if (raw.length > 64 * 1024) throw new Error("Invalid session index page");
          const page = parseStrictJsonText(raw, {
            maxDepth: 4, forbiddenKeys: new Set(), nullPrototypeObjects: true,
            rejectNonFiniteNumbers: true, fail: () => { throw new Error("Invalid session index page"); },
          });
          if (!isRecord(page) || Object.keys(page).length !== 2 || typeof page.generation !== "string"
            || !/^0x[0-9a-f]{16}:0x[0-9a-f]{32}:0x[0-9a-f]{16}$/.test(page.generation)) {
            throw new Error("Invalid session index page");
          }
          if (afterRowId === "0") generation = page.generation;
          if (page.generation !== generation) throw new Error("Session index changed");
          return page.rows;
        }),
        // No source mutation or marker completion. Interrupted repairs can
        // safely leave the original missing rows for a later idle pass.
        publish: (rows, validate) => runIndexTransaction(async () => {
          if (!generation) throw new Error("Missing session index generation");
          await publishWindowsIndex(owner, validate, false, rows, generation);
        }),
      });
    });
  }

  protected override bindCheckpointSnapshot(id: string, number: number, path: string) {
    const publish = bindWindowsCheckpointSnapshot(this.aveDir, id, number, path, () => this.assertSessionWritable(id))
      ?? (async (lines: string) => { await this.replaceSessionFile(path, lines); });
    return (lines: string) => this.withSearchSourceChange(() => publish(lines));
  }

  protected override bindSessionRecovery(id: string, kind: "session" | "metadata") {
    return bindWindowsSessionRecovery(this.aveDir, id, kind, () => this.assertSessionWritable(id));
  }

  protected override bindMetadataOwner() {
    return bindWindowsMetadataOwner(this.aveDir);
  }

  protected override bindMetadataReplacement(sessionId: string, target: string, current: () => boolean) {
    // Only a changed project generation before grant can request a restage.
    // Lost ownership, a different file or an uncertain commit must escape.
    const detached = new Error("Project detached during metadata save");
    const replace = bindWindowsMetadataWrite(this.aveDir, sessionId, target, () => {
      this.assertSessionWritable(sessionId);
      if (!current()) throw detached;
    });
    if (!replace) return;
    return async (body: string) => {
      try {
        await replace(body);
        return true;
      } catch (error) {
        if (error === detached) return false;
        throw error;
      }
    };
  }

  protected override readMetadataObject(targetPath: string): Record<string, unknown> | null {
    return readSessionMetadataObject(targetPath);
  }

  protected override repairAllSessionSearchRowsForProjectDetach(): void {
    this.withSearchIndexPolicy((admit, readPolicy) => {
      const native = this.scheduleNativeSync(admit, readPolicy, "detach");
      if (native) void native.catch(error => log.warn({ error }, "Detached session index repair remains pending"));
      else this.repairAdmittedSearchRowsForProjectDetach(admit);
    });
  }

  protected override saveActiveStateDocument(targetPath: string, body: string): Promise<void> {
    const save = bindWindowsActiveSession(this.aveDir, targetPath);
    return save
      ? save(body, publish => this.preserveActiveState(targetPath, publish))
      : super.saveActiveStateDocument(targetPath, body);
  }

  protected override checkpointRetirement(sessionId: string, recovering = false) {
    return bindWindowsCheckpointRetirement(this.aveDir, sessionId, () => {
      if (this.isSessionDeletionActive(sessionId)) throw new Error("Session deletion in progress");
      // Recovery itself clears the unavailable-archive flag under the transcript lock.
      if (!recovering) this.assertSessionWritable(sessionId);
    });
  }

  override touchSessionTranscript(sessionId: string, options: { bump: boolean }): boolean | Promise<boolean> {
    const target = join(this.sessionsDir, `${sessionId}.jsonl`);
    const touch = bindWindowsSessionTouch(this.aveDir, sessionId, target, () => this.assertSessionWritable(sessionId));
    if (!touch) return super.touchSessionTranscript(sessionId, options);
    // Do not let a query certify the old mtime between intent and the owner's receipt.
    return touch(options.bump, write => this.withSearchSourceWrite(sessionId, write));
  }

  protected override beforeTranscriptBump(): void {
    // Card delivery and promotion of its conversation are one synchronous operation.
    // A terminal failure refuses the bump before it can invalidate durable search results.
    this.markSearchRepair();
    this.searchIndexState = "stale";
    this.searchSourceRevision += 1;
  }

  protected override readSessionMetadataForSearch(sessionId: string, projecting = false): SessionMetadata | null | undefined {
    const metadata = this.searchScope(sessionId);
    if (projecting) {
      if (metadata === undefined) this.excludedSearchRows.add(sessionId);
      else this.excludedSearchRows.delete(sessionId);
    }
    return metadata;
  }

  private searchScope(sessionId: string): SessionMetadata | null | undefined {
    if (this.isIsolatedChild(sessionId)) return null;
    const path = join(this.sessionsDir, `${sessionId}.meta.json`);
    const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!before) {
      // Removing a damaged sidecar does not prove its conversation is unscoped.
      if (this.excludedSearchRows.has(sessionId)
        && lstatSync(join(this.sessionsDir, `${sessionId}.jsonl`), { throwIfNoEntry: false })) return undefined;
      return null;
    }
    if (!before.isFile() || before.nlink !== 1n) throw new Error("Invalid session metadata source");
    let metadata: SessionMetadata | undefined;
    try {
      metadata = this.normalizeSearchMetadata(parseCheckedSessionMetadata(readFileSync(path, "utf-8")));
    } catch (error) {
      // Only a stable damaged or temporarily locked sidecar is row-local.
      // Permission errors and a changed source still abort the transaction.
      if (!(error instanceof SessionMetadataCorruptError)
        && !["EBUSY", "EIO", "ENOENT", "EAGAIN"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    if (versionOf(before) !== versionOf(lstatSync(path, { bigint: true }))) throw new Error("Session metadata changed");
    return metadata;
  }
}
