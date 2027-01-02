// Serialize row appends in history order and throttle partial snapshots to bound crash loss.
// Host exit aborts running turns and waits for bounded settlement; final saves remain the commit point.
import { HostExitAbortError } from "../../shared/host-exit-abort.js";
import { createDlpSafeUuid } from "../../shared/dlp-safe-id.js";
import { createLogger } from "../../lib/logger.js";
import type { MemoryManager } from "../../memory/memory-manager.js";
import { FILE_BATCH_READERS } from "../../shared/file-batch-targets.js";
import { MAX_TURN_PARTIAL_CHARS } from "../../memory/session-turn-journal.js";
import type { ConversationHistory, StoredMessage } from "../conversation-history.js";

const log = createLogger("turn-journal");

const DEFAULT_PARTIAL_INTERVAL_MS = 1_000;
/** How long a round that only reads files may wait for its results, to be written with them. */
const READ_ROUND_WAIT_MS = 250;
/** Host tools that change nothing, by the names a stored call carries. */
const FILE_READER_TOOLS: ReadonlySet<string> = new Set(Object.values(FILE_BATCH_READERS));

/** A round whose calls change nothing leaves no effect to account for after a crash, so its row need not be on disk before they run. */
export function onlyReadsFiles(calls: readonly { name: string }[] | undefined): boolean {
  return calls !== undefined && calls.length > 0 && calls.every((call) => FILE_READER_TOOLS.has(call.name));
}

type JournalStore = { sessions: Pick<
  MemoryManager["sessions"],
  "appendSessionProgress" | "beginTurnJournal" | "writeTurnPartial" | "endTurnJournal" | "clearTurnJournal"
> };

export interface TurnJournalOptions {
  partialIntervalMs?: number;
  now?: () => number;
}

export class TurnJournal {
  private readonly startedAt: number;
  private readonly partialIntervalMs: number;
  private readonly now: () => number;
  private chain: Promise<void> = Promise.resolve();
  private observed = 0;
  private savedResults: { through: number; rows: WeakSet<object> } | undefined;
  private open = false;
  /** Whether the history holds rows that nothing could bring back: what a change did, or what a person wrote meanwhile. */
  private irreplaceable = false;
  private roundRowId: string | undefined;
  private pendingPartial: (() => { content: string; thought?: string }) | undefined;
  private partialTimer: ReturnType<typeof setTimeout> | undefined;
  private readRoundTimer: ReturnType<typeof setTimeout> | undefined;
  private waitingReadRound: (() => void) | undefined;
  private lastPartialWriteAt = Number.NEGATIVE_INFINITY;
  private lastWrittenPartialId: string | undefined;

  constructor(
    private readonly store: JournalStore,
    private readonly sessionId: string,
    private readonly history: ConversationHistory,
    options: TurnJournalOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.partialIntervalMs = options.partialIntervalMs ?? DEFAULT_PARTIAL_INTERVAL_MS;
    this.startedAt = this.now();
  }

  // Start after accepted input is durable so progress appends extend the correct baseline.
  // The mark is written beside the first request. Everything the journal writes comes after it, and the first change waits
  // for both (`settled`).
  begin(): void {
    if (this.open) return;
    this.open = true;
    this.history.setAppendObserver((message) => this.onAppend(message));
    this.chain = this.writeMark();
  }

  private async writeMark(): Promise<void> {
    try {
      await this.store.sessions.beginTurnJournal(this.sessionId, this.startedAt);
    } catch (err) {
      // Journal setup is best-effort and must not take down the turn.
      log.warn("turn journal could not open: %s", err);
      this.open = false;
      this.history.setAppendObserver(undefined);
    }
  }

  // Share snapshot and committed row IDs so recovery can suppress already-committed partials.
  currentRoundRowId(): string {
    this.roundRowId ??= createDlpSafeUuid();
    return this.roundRowId;
  }

  // Every committed, interrupted, or notice row starts a fresh round ID and clears pending text.
  private roundEnded(): string | undefined {
    const ended = this.roundRowId;
    this.roundRowId = undefined;
    this.pendingPartial = undefined;
    if (this.partialTimer !== undefined) {
      clearTimeout(this.partialTimer);
      this.partialTimer = undefined;
    }
    return ended;
  }

  private onAppend(message: StoredMessage): void {
    const sequence = ++this.observed;
    const endedRoundId = message.role === "assistant" ? this.roundEnded() : undefined;
    if (message.role !== "tool_result") this.irreplaceable = !onlyReadsFiles(message.role === "assistant" ? message.toolCalls : undefined);
    // Persist replacement rows before clearing partials or a crash can lose both copies.
    const write = () => {
      this.chain = this.chain.then(async () => {
        // Keep each settlement barrier, even if an earlier write already persisted this result.
        if (message.role === "tool_result" && this.savedResults &&
            sequence <= this.savedResults.through && this.savedResults.rows.has(message)) return;
        const persisted = await this.syncRows(sequence);
        if (persisted && endedRoundId !== undefined && message.meta.messageId !== endedRoundId) {
          await this.clearPartialIfStill(endedRoundId);
        }
      });
    };
    this.writeReadRound();
    if (message.role !== "assistant" || this.irreplaceable) {
      write();
      return;
    }
    // One append then holds the calls and their first result. A read that waits for a person does not keep the row in memory.
    this.waitingReadRound = write;
    this.readRoundTimer = setTimeout(() => this.writeReadRound(), READ_ROUND_WAIT_MS);
    this.readRoundTimer.unref?.();
  }

  private writeReadRound(): void {
    const write = this.waitingReadRound;
    clearTimeout(this.readRoundTimer);
    this.readRoundTimer = undefined;
    this.waitingReadRound = undefined;
    write?.();
  }

  private async clearPartialIfStill(roundId: string): Promise<void> {
    if (!this.open || this.lastWrittenPartialId !== roundId) return;
    this.savedResults = undefined;
    try {
      await this.store.sessions.writeTurnPartial(this.sessionId, this.startedAt, undefined);
      this.lastWrittenPartialId = undefined;
    } catch (err) {
      log.warn("turn partial clear failed: %s", err);
    }
  }

  // Render only when writing a snapshot so burst deltas cost one render per interval.
  notePartial(render: () => { content: string; thought?: string }): void {
    if (!this.open) return;
    this.pendingPartial = render;
    if (this.partialTimer !== undefined) return;
    const wait = Math.max(0, this.lastPartialWriteAt + this.partialIntervalMs - this.now());
    this.partialTimer = setTimeout(() => {
      this.partialTimer = undefined;
      this.writePartial();
    }, wait);
    this.partialTimer.unref?.();
  }

  private writePartial(): void {
    const render = this.pendingPartial;
    if (!this.open || render === undefined) return;
    this.pendingPartial = undefined;
    this.lastPartialWriteAt = this.now();
    const { content, thought } = render();
    const messageId = this.currentRoundRowId();
    const partial = {
      messageId,
      content: content.slice(0, MAX_TURN_PARTIAL_CHARS),
      ...(thought ? { thought: thought.slice(0, MAX_TURN_PARTIAL_CHARS) } : {}),
      updatedAt: this.lastPartialWriteAt,
    };
    // Serialize snapshots with row appends so superseded data reaches disk in order.
    this.writeReadRound();
    this.chain = this.chain.then(async () => {
      if (!this.open) return;
      this.savedResults = undefined;
      try {
        await this.store.sessions.writeTurnPartial(this.sessionId, this.startedAt, partial);
        this.lastWrittenPartialId = messageId;
      } catch (err) {
        log.warn("turn partial snapshot failed: %s", err);
      }
    });
  }

  private async syncRows(sequence = this.observed): Promise<boolean> {
    // Read under the transcript lock so queued appends cannot overwrite a newer save.
    if (!this.open) return false;
    try {
      this.savedResults = undefined;
      let covered: TurnJournal["savedResults"];
      const status = await this.store.sessions.appendSessionProgress(this.sessionId, () => {
        const rows = this.history.getMessages();
        // Siblings can arrive out of call order. Only cover exact rows present at the locked read.
        covered = undefined;
        if (this.observed > sequence && rows.at(-1)?.role === "tool_result") {
          const tail = new WeakSet<object>();
          for (let i = rows.length - 1; i >= 0 && rows[i].role === "tool_result"; i--) tail.add(rows[i]);
          covered = { through: this.observed, rows: tail };
        }
        return rows;
      });
      if (status === "appended" || status === "rewritten") this.savedResults = covered;
      return true;
    } catch (err) {
      log.warn("turn progress append failed: %s", err);
      return false;
    }
  }

  async settled(): Promise<void> {
    this.writeReadRound();
    await this.chain;
  }

  /**
   * Before the next request. What a change did cannot be found out again, so its result is on disk first. A round that only
   * read files can be read again: its rows are being written beside the request, and the next change waits for them. The
   * mark that the turn is running is written in the same way, and the first change waits for it too.
   */
  async settledUnlessOnlyRead(): Promise<void> {
    if (this.irreplaceable) await this.settled();
  }

  // Remove recovery sidecars only after successful transcript sync; best-effort final saves may fail.
  async end(): Promise<void> {
    if (!this.open) return;
    this.history.setAppendObserver(undefined);
    this.roundEnded();
    this.writeReadRound();
    await this.chain;
    // The journal could not open.
    if (!this.open) return;
    const persisted = await this.syncRows();
    this.open = false;
    try {
      this.store.sessions.endTurnJournal(this.sessionId);
      if (persisted) await this.store.sessions.clearTurnJournal(this.sessionId);
    } catch (err) {
      log.warn("turn journal could not close: %s", err);
    }
  }
}

export { isHostExitAbort } from "../../shared/host-exit-abort.js";

interface RunningTurn {
  readonly abort: (reason: Error) => void;
  readonly settled: Promise<void>;
}

const runningTurns = new Set<RunningTurn>();

// Settle registration in finally after the last persistence step.
export function registerRunningTurn(abort: (reason: Error) => void): { settle(): void } {
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  const entry: RunningTurn = { abort, settled };
  runningTurns.add(entry);
  return {
    settle(): void {
      runningTurns.delete(entry);
      settle();
    },
  };
}

function abortTurnsForExit(turns: readonly RunningTurn[]): void {
  for (const turn of turns) {
    try {
      turn.abort(new HostExitAbortError());
    } catch (err) {
      log.warn("running turn abort failed: %s", err);
    }
  }
}

export function abortRunningTurnsForExit(): void {
  abortTurnsForExit([...runningTurns]);
}

/** Abort every running loop on host exit and wait within the deadline for interrupted records.
 * Timed-out turns retain their crash journal. */
export async function interruptRunningTurnsForExit(
  timeoutMs: number,
): Promise<{ turns: number; settled: boolean }> {
  const turns = [...runningTurns];
  if (turns.length === 0) return { turns: 0, settled: true };
  abortTurnsForExit(turns);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  const settled = await Promise.race([
    Promise.all(turns.map((turn) => turn.settled)).then(() => true as const),
    deadline,
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return { turns: turns.length, settled };
}
