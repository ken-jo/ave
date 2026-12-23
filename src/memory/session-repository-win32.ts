import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isValidSessionId } from "../shared/session-id.js";
import { withFileLock } from "../lib/with-file-lock.js";
import { writeUtf8FileAtomicSync, isMissingPathError } from "../lib/atomic-file.js";
import { openFeatureNamespace } from "../main/storage/feature-namespace.js";
import { projectRootKey } from "../shared/project-identity.js";
import type { SessionSearchIndexPolicy, SessionSearchIndexPolicySource } from "./session-search-index.js";
import { createLogger } from "../lib/logger.js";
import { isRecord } from "../shared/is-record.js";
import type { SessionSearchUnanswered } from "../shared/session-search.js";
import { parseStrictJsonText } from "../shared/strict-json.js";
import { removeTurnInflightRecord, turnInflightPath, writeTurnInflightRecord, type TurnInflightPartial } from "./session-turn-journal.js";
import {
  SessionRepository, liveTurnJournals, statPathIfPresent, detachProjectBinding, applyDetachedWireTerminalTombstone,
  normalizeSessionKind, normalizeSessionMetadata, sessionMetadataInProject, MAX_PROJECT_ROOT_CHARS,
  type SessionSearchEntry, type ListSessionsOptions, type SessionMetadata,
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

const SEARCH_REPAIR_INTENT = ".search-repair.json";

/** `admit` refuses while the sources moved since the check began. `policy` is that check's own answer, to tell the two apart. */
type SearchIndexWork = (admit: () => SessionSearchIndexPolicy, policy: () => SessionSearchIndexPolicy) => void;

export class WindowsSessionRepository extends SessionRepository {
  protected override readonly reuseIndex = false;
  private readonly getSearchIndexPolicy: () => SessionSearchIndexPolicy;
  private readonly refreshSearchIndexPolicy: (() => Promise<() => SessionSearchIndexPolicy>) | undefined;
  private readonly searchIndexQueue: SearchIndexWork[] = [];
  private searchIndexBatch: typeof this.searchIndexQueue = [];
  private searchIndexDrain: Promise<void> | undefined;
  /** Rows the index still owes. `turn` waits while a turn of that conversation runs, but not for a search or another row. */
  private readonly pendingSearchWrites = new Map<string, "now" | "turn">();
  private searchRepairOwed = false;
  private searchSettling = false;
  private searchSourceRevision = 0;
  private searchSourceWrites = 0;
  private readonly liveSearchRecovery = new Set<string>();
  private livePartialWrites = 0;
  private readonly sessionNamespace: ReturnType<typeof openFeatureNamespace>;
  private searchIndexState: "current" | "stale" | "discarded" = "current";
  private searchIndexChecked = false;

  constructor(options?: { aveDir?: string } & SessionSearchIndexPolicySource) {
    super(options);
    this.sessionNamespace = openFeatureNamespace("sessions", this.aveDir, { role: "ordinary" });
    this.getSearchIndexPolicy = options?.getSearchIndexPolicy ?? (() => "enabled");
    this.refreshSearchIndexPolicy = options?.refreshSearchIndexPolicy;
  }

  override closeSearchIndex(): void {
    // The last close can checkpoint the WAL. Release handles inside admitted operations, never at shutdown.
    this.runSearchBatch([...this.searchIndexBatch.splice(0), ...this.searchIndexQueue.splice(0)], () => "inactive", () => "inactive");
    this.pendingSearchWrites.clear();
    this.searchRepairOwed = false;
    this.searchSettling = false;
    this.lastProjection = undefined;
  }

  private runSearchBatch(batch: SearchIndexWork[], ...answer: Parameters<SearchIndexWork>): void {
    for (const work of batch) {
      try {
        work(...answer);
      } catch (error) {
        log.warn({ error }, "session search index work failed");
      }
    }
  }

  private withSearchIndexPolicy(work: SearchIndexWork): void {
    const refresh = this.refreshSearchIndexPolicy;
    if (refresh === undefined) {
      work(this.getSearchIndexPolicy, this.getSearchIndexPolicy);
      return;
    }
    this.searchIndexQueue.push(work);
    this.searchIndexDrain ??= this.drainSearchIndexQueue(refresh);
  }

  private async drainSearchIndexQueue(refresh: () => Promise<() => SessionSearchIndexPolicy>): Promise<void> {
    try {
      while (this.searchIndexQueue.length > 0) {
        this.searchIndexBatch = this.searchIndexQueue.splice(0);
        const revision = this.searchSourceRevision;
        const readPolicy = await refresh().catch((): (() => SessionSearchIndexPolicy) => () => "inactive");
        const admit = (): SessionSearchIndexPolicy => revision === this.searchSourceRevision && this.searchSourceWrites === 0
          ? readPolicy() : "inactive";
        this.runSearchBatch(this.searchIndexBatch.splice(0), admit, readPolicy);
        // A write that is still going on asks again when it ends.
        if (revision !== this.searchSourceRevision && this.searchSourceWrites === 0 && this.searchWritesDue()) this.scheduleSearchWrites();
      }
    } finally {
      this.searchIndexDrain = undefined;
    }
  }

  private answerFromSearchIndex<T>(work: (...answer: Parameters<SearchIndexWork>) => T): Promise<T> {
    return new Promise((resolve, reject) => {
      this.withSearchIndexPolicy((...answer) => {
        try {
          resolve(work(...answer));
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  searchIndexIdle(): Promise<void> {
    return this.searchIndexDrain ?? Promise.resolve();
  }

  /** Says why the index could not be read, so that a refused search is never shown as one without matches. */
  searchSessionsWithCurrentPolicy(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped"> = {},
    onAdmission?: (assertLive: () => void) => void): Promise<SessionSearchEntry[] | SessionSearchUnanswered> {
    return this.answerFromSearchIndex((admit, readPolicy) => {
      if ([...query.trim()].length < 2) return [];
      const revision = this.searchSourceRevision;
      const policy = admit();
      if (policy !== "inactive") this.flushSearchWrites(admit, readPolicy);
      if (!this.canUseSearchIndex("read", admit)) {
        if (this.searchSourceWrites > 0) return { unanswered: "busy" };
        if (policy === "paused") return { unanswered: "off" };
        return { unanswered: policy === "inactive" && readPolicy() !== "inactive" ? "busy" : "unavailable" };
      }
      const result = super.searchSessions(query, options);
      onAdmission?.(() => {
        if (revision !== this.searchSourceRevision || this.searchSourceWrites !== 0 || admit() !== policy) throw new Error("Session search authorization changed");
      });
      return result;
    });
  }

  override searchSessions(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped"> = {}): SessionSearchEntry[] {
    // Require two code points; exactly two use LIKE because trigram MATCH requires three.
    if ([...query.trim()].length < 2) return [];
    const admit = this.refreshSearchIndexPolicy === undefined ? this.getSearchIndexPolicy : (): SessionSearchIndexPolicy => "inactive";
    return this.canUseSearchIndex("read", admit) ? super.searchSessions(query, options) : [];
  }

  protected override async saveSessionLocked(sessionId: string, targetPath: string, messages: unknown[]): Promise<void> {
    // Keep reads inadmissible across every await, including directory sync and journal retirement.
    this.beginSearchMutation();
    this.searchSourceWrites += 1;
    try {
      await this.commitSessionLocked(sessionId, targetPath, messages);
    } catch (error) {
      this.searchIndexState = "stale";
      throw error;
    } finally {
      this.searchSourceRevision += 1;
      this.searchSourceWrites -= 1;
    }
    this.finishSearchMutation(sessionId, "turn", messages);
  }

  protected override async appendSessionProgressLocked(
    sessionId: string,
    targetPath: string,
    ids: string[],
    rows: unknown[],
  ): Promise<void> {
    await this.withSearchSourceWrite(sessionId, () => super.appendSessionProgressLocked(sessionId, targetPath, ids, rows));
  }

  protected override rewriteSessionProgressLocked(sessionId: string, targetPath: string, messages: unknown[]): Promise<void> {
    return this.withSearchSourceWrite(sessionId, () => super.rewriteSessionProgressLocked(sessionId, targetPath, messages));
  }

  override async beginTurnJournal(sessionId: string, startedAt: number): Promise<void> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`beginTurnJournal: invalid sessionId "${sessionId}"`);
    }
    const path = turnInflightPath(this.sessionsDir, sessionId);
    const hadJournal = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    liveTurnJournals.set(path, (liveTurnJournals.get(path) ?? 0) + 1);
    try {
      if (hadJournal) {
        await this.withSearchSourceWrite(sessionId, () => writeTurnInflightRecord(path, { v: 1, startedAt }));
      } else {
        await writeTurnInflightRecord(path, { v: 1, startedAt });
      }
    } catch (error) {
      // The caller goes on without a journal and never ends it.
      this.endTurnJournal(sessionId);
      throw error;
    }
  }

  override async writeTurnPartial(sessionId: string, startedAt: number, partial: TurnInflightPartial | undefined): Promise<void> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`writeTurnPartial: invalid sessionId "${sessionId}"`);
    }
    if (partial && this.isTurnJournalLive(sessionId)) {
      await this.writeLivePartial(sessionId, startedAt, partial);
      return;
    }
    await this.withSearchSourceWrite(sessionId, async () => {
      await writeTurnInflightRecord(
        turnInflightPath(this.sessionsDir, sessionId),
        partial ? { v: 1, startedAt, partial } : { v: 1, startedAt },
      );
      if (!partial) this.liveSearchRecovery.delete(sessionId);
    });
  }

  /**
   * No reader folds the sidecar of a running turn, so its text is in no search row and the write leaves the revision
   * alone. It becomes searchable when the turn ends or the process does: the end counts as a change, and the persisted
   * intent covers the crash.
   */
  private async writeLivePartial(sessionId: string, startedAt: number, partial: TurnInflightPartial): Promise<void> {
    this.adoptSearchRepairIntent();
    this.persistSearchRepairIntent();
    this.liveSearchRecovery.add(sessionId);
    this.livePartialWrites += 1;
    try {
      await writeTurnInflightRecord(turnInflightPath(this.sessionsDir, sessionId), { v: 1, startedAt, partial });
    } finally {
      this.livePartialWrites -= 1;
      if (!this.isTurnJournalLive(sessionId)) this.markSessionChanged(sessionId);
    }
  }

  protected override onTurnJournalEnded(sessionId: string): void {
    if (this.liveSearchRecovery.has(sessionId)) {
      this.markSessionChanged(sessionId);
      this.liveSearchRecovery.delete(sessionId);
    }
    this.settleSearchIndex();
  }

  override clearTurnJournal(sessionId: string): void {
    if (!isValidSessionId(sessionId) || this.isTurnJournalLive(sessionId)) return;
    const path = turnInflightPath(this.sessionsDir, sessionId);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return;
    this.markSessionChanged(sessionId);
    removeTurnInflightRecord(path);
    this.settleSearchIndex();
  }

  /** Once per end of a turn: its caller drops the sidecar right after, which would void a check started here. */
  private settleSearchIndex(): void {
    if (!this.refreshSearchIndexPolicy || this.searchSettling) return;
    this.searchSettling = true;
    queueMicrotask(() => {
      if (!this.searchSettling) return;
      this.searchSettling = false;
      if (this.searchIndexState === "stale") this.searchRepairOwed = true;
      if (this.searchSourceWrites === 0 && this.searchWritesDue()) this.scheduleSearchWrites();
    });
  }

  private searchWritesDue(): boolean {
    return this.refreshSearchIndexPolicy === undefined || this.searchRepairOwed
      || [...this.pendingSearchWrites].some(([sessionId, when]) => when === "now" || !this.isTurnJournalLive(sessionId));
  }

  private beginSearchMutation(): void {
    if (!this.refreshSearchIndexPolicy) {
      this.deferInactiveSearchWrite();
      return;
    }
    this.adoptSearchRepairIntent();
    this.persistSearchRepairIntent();
    this.searchSourceRevision += 1;
  }

  /** A marker that nothing here accounts for, neither a write nor a running turn, was left by a crash: full repair. */
  private adoptSearchRepairIntent(): void {
    if (!this.searchSourceWrites && !this.pendingSearchWrites.size && !this.liveSearchRecovery.size && this.hasSearchRepairIntent()) this.searchIndexState = "stale";
  }

  private finishSearchMutation(sessionId: string, when: "now" | "turn", messages?: unknown[]): void {
    if (!this.refreshSearchIndexPolicy && !this.searchSourceWrites && !this.pendingSearchWrites.size) {
      this.indexSessionForSearch(sessionId, messages);
      return;
    }
    this.oweSearchRow(sessionId, when);
    if (!this.searchSourceWrites && this.searchWritesDue()) this.scheduleSearchWrites();
  }

  protected override mutateSessionSearchSource(sessionId: string, write: () => void): void {
    this.beginSearchMutation();
    try {
      write();
    } catch (error) {
      this.searchIndexState = "stale";
      throw error;
    }
    this.finishSearchMutation(sessionId, "now");
  }

  private scheduleSearchWrites(): void {
    this.withSearchIndexPolicy((...answer) => this.flushSearchWrites(...answer));
  }

  private markSearchSourceChanged(): void {
    this.recordSearchRepairIntent();
    this.searchSourceRevision += 1;
  }

  /** Only this conversation's row is out of date, not the whole index. */
  private markSessionChanged(sessionId: string): void {
    if (!this.refreshSearchIndexPolicy) {
      this.markSearchSourceChanged();
      return;
    }
    this.beginSearchMutation();
    this.oweSearchRow(sessionId, "turn");
  }

  private oweSearchRow(sessionId: string, when: "now" | "turn"): void {
    if (when === "now" || !this.pendingSearchWrites.has(sessionId)) this.pendingSearchWrites.set(sessionId, when);
  }

  private async withSearchSourceWrite<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
    this.markSessionChanged(sessionId);
    this.searchSourceWrites += 1;
    try {
      return await write();
    } catch (error) {
      this.searchIndexState = "stale";
      throw error;
    } finally {
      this.searchSourceRevision += 1;
      this.searchSourceWrites -= 1;
      if (this.searchSourceWrites === 0 && this.searchWritesDue()) this.scheduleSearchWrites();
    }
  }

  protected override indexSessionForSearch(sessionId: string, messages: unknown[] | undefined): void {
    if (!this.canUseSearchIndex("write", this.getSearchIndexPolicy)) return;
    try {
      if (this.withOpenIndex(() => this.writeSessionSearchRow(sessionId, messages)) === false) this.recordSearchRepairIntent();
    } catch (error) {
      this.recordSearchRepairIntent();
      log.warn({ error }, "could not update session search row");
    }
  }

  private flushSearchWrites(...[admit, readPolicy]: Parameters<SearchIndexWork>): void {
    const pending = this.pendingSearchWrites;
    if (pending.size === 0 && !this.searchRepairOwed) return;
    // The sources moved during the check: the rows stay owed.
    if (admit() === "inactive" && readPolicy() !== "inactive") return;
    this.searchRepairOwed = false;
    if (!this.canUseSearchIndex("write", admit)) {
      if (readPolicy() === "inactive") {
        // The full repair marked on disk covers the rows. Kept, they would ask for a check again and again.
        this.recordSearchRepairIntent();
        pending.clear();
      }
      return;
    }
    // Recovery may have already projected every pending source change.
    if (pending.size === 0) return;
    try {
      if (!this.searchIndex.open()) throw new Error("could not open session search index for writing");
      for (const sessionId of pending.keys()) {
        if (!this.writeSessionSearchRow(sessionId)) {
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

  private hasSearchRepairIntent(): boolean {
    return lstatSync(join(this.sessionsDir, SEARCH_REPAIR_INTENT), { throwIfNoEntry: false }) !== undefined;
  }

  private recordSearchRepairIntent(): void {
    this.searchIndexState = "stale";
    this.persistSearchRepairIntent();
  }

  private persistSearchRepairIntent(): void {
    if (!this.hasSearchRepairIntent()) this.sessionNamespace.writeExistingJsonSync(SEARCH_REPAIR_INTENT, true);
  }

  private clearSearchRepairIntent(): void {
    if (this.searchSourceWrites > 0 || this.livePartialWrites > 0 || this.liveSearchRecovery.size > 0) return;
    try {
      unlinkSync(join(this.sessionsDir, SEARCH_REPAIR_INTENT));
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
  }

  private deferInactiveSearchWrite(): void {
    try {
      if (this.getSearchIndexPolicy() === "inactive") this.recordSearchRepairIntent();
    } catch (error) {
      log.warn({ error }, "could not persist session search repair intent");
    }
  }

  private pauseSearchIndex(): void {
    if (this.searchIndexState === "discarded" && !this.hasSearchRepairIntent()) return;
    this.searchIndexState = "stale";
    this.lastProjection = undefined;
    this.searchIndex.discard();
    this.clearSearchRepairIntent();
    this.pendingSearchWrites.clear();
    this.searchRepairOwed = false;
    this.searchIndexState = "discarded";
  }

  private canUseSearchIndex(operation: "read" | "write", admit: () => SessionSearchIndexPolicy): boolean {
    try {
      if (this.searchSourceWrites > 0) return false;
      const policy = admit();
      if (policy === "inactive") {
        this.lastProjection = undefined;
        if (operation === "write") this.recordSearchRepairIntent();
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

      this.searchIndex.writeRebuiltSessions(() => this.sessionSearchInputs());
      this.clearSearchRepairIntent();
      this.pendingSearchWrites.clear();
      this.searchRepairOwed = false;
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

  protected override writeCheckpointSnapshotLocked(targetPath: string, lines: string): void {
    this.markSearchSourceChanged();
    writeUtf8FileAtomicSync(targetPath, lines);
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

  override async detachSessionsFromProject(projectRoot: string): Promise<number> {
    const key = projectRootKey(projectRoot);
    if (!key) return 0;
    this.bumpProjectRootGeneration(key);
    this.detachedProjectRoots.add(key);

    type DetachPlan = {
      sessionId: string;
      targetPath: string;
      normalized: SessionMetadata;
      next: Record<string, unknown>;
    };
    const metadataTargets = this.sessionMetadataTargets();

    let detachedCount = 0;
    const withAllMetadataLocks = async <T>(
      index: number,
      action: () => Promise<T>,
    ): Promise<T> => {
      const target = metadataTargets[index];
      if (!target) return await action();
      return await withFileLock(
        this.sessionMetadataLockPath(target.sessionId),
        async () => await withAllMetadataLocks(index + 1, action),
      );
    };

    await withAllMetadataLocks(0, async () => {
      const plans: DetachPlan[] = [];
      // Preflight every candidate while all locks are held before rewriting any metadata.
      for (const { sessionId, targetPath } of metadataTargets) {
        try {
          const parsed = readSessionMetadataObject(targetPath);
          if (parsed === null || !sessionMetadataInProject(parsed, projectRoot)) continue;
          const normalized = normalizeSessionMetadata(parsed);
          const terminalTombstone = this.detachedWireTerminalTombstones.get(sessionId);
          const next = terminalTombstone
            ? applyDetachedWireTerminalTombstone(parsed, terminalTombstone)
            : detachProjectBinding(parsed);
          plans.push({ sessionId, targetPath, normalized, next });
        } catch (error) {
          // Return stable retryable errors; parser diagnostics may echo private source text.
          const errorName = error instanceof Error ? error.name : "UnknownError";
          log.warn("detachSessionsFromProject: invalid metadata for %s (%s)", sessionId, errorName);
          throw Object.assign(new Error("workspace session metadata detach incomplete"), {
            code: "SESSION_METADATA_INVALID",
            cause: error,
          });
        }
      }

      // Persist projection repair before detaching metadata so it survives workspace removal completion.
      this.markSearchSourceChanged();
      for (const { sessionId, targetPath, normalized, next } of plans) {
        writeUtf8FileAtomicSync(targetPath, JSON.stringify(next, null, 2));
        const sessionTombstones = this.detachedProjectRootsBySession.get(sessionId)
          ?? new Set<string>();
        sessionTombstones.add(key);
        this.detachedProjectRootsBySession.set(sessionId, sessionTombstones);
        if (!this.detachedWireTerminalTombstones.has(sessionId)) {
          this.rememberDetachedWireTerminal(sessionId, {
            ...normalized,
            subAgentTaskState: (next as Partial<SessionMetadata>).subAgentTaskState,
          });
        }
        detachedCount += 1;
      }
    });

    this.searchRepairOwed = this.refreshSearchIndexPolicy !== undefined;
    this.withSearchIndexPolicy((admit) => this.repairAdmittedSearchRowsForProjectDetach(admit));
    return detachedCount;
  }

  protected override beforeTranscriptBump(): void {
    this.markSearchSourceChanged();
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

  protected override beforeCheckpointPrune(): void {
    this.markSearchSourceChanged();
  }

  protected override deleteSessionSearchSource(sessionId: string, remove: () => void): void {
    this.mutateSessionSearchSource(sessionId, remove);
  }
}
