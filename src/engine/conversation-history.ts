import { normalizeToolOutputArtifactInfo } from "../shared/tool-output-artifact.js";

import type { GenericMessage } from "./llm/types.js";
import { createDlpSafeUuid } from "../shared/dlp-safe-id.js";
import {
  assertToolResultCaps,
  MAX_TOOL_RESULT_TOKENS,
  MIN_TOOL_RESULT_TOKENS,
  measureToolResult,
  TOOL_RESULT_STUB_TOKENS,
  toolResultWorthStubbing,
  trimOversizedToolResult,
  type ToolResultCaps,
} from "../shared/tool-result-trim.js";
import { budgetTokens } from "../shared/token-estimate.js";
import { isBoundedSkillReadResult } from "../main/skill-overlay.js";
import { normalizeLocalUserContentParts } from "../main/subscription-attachment-input.js";
import { createHash } from "node:crypto";
import { noteOtherPrincipalGuidance, noteToolResultsReturnedToModel } from "../tools/host-terminal-turn.js";
import { canonicalStringify } from "../shared/canonical-json.js";

export interface ConversationHistoryOptions {
  maxMessages?: number;
}

/** Appended rows are addressable through meta.messageId without a presence check. */
export type StoredMessage = GenericMessage & {
  meta: NonNullable<GenericMessage["meta"]> & { messageId: string };
};

const DEFAULT_MAX_MESSAGES = Number.POSITIVE_INFINITY;

/** Who put a live row into the history. Only the drain of guidance the user typed passes `user-keyboard`; leaving it out means
 * another principal, so a producer that forgets it fails closed. `host-instruction` is the host's own fixed text with nothing from
 * outside the host in it (the reasoning-only re-prompt): no other principal speaks, and it can never carry user quotation evidence. */
export interface HistoryAppendProvenance {
  principal: "user-keyboard" | "host-instruction";
  /** Original text supplied by the human input producer, before prompt or attachment augmentation. */
  userText?: { readonly sessionId: string; readonly text: string };
}

/** A host transform that rewrites rows the history already holds, declared by the transform itself, never inferred from the rows.
 * `image-placeholder`: a tool result becomes exactly what {@link dropToolResultImage} makes of the committed row (its image
 * dropped, so the wire sends a placeholder); any other change under the same ids is new content. A user row's withheld
 * image count is a metadata-only patch made in place, never part of this restore.
 * `metadata-only`: only row metadata changes; role, content, tool structure and provenance are as committed. */
export type DeclaredHistoryTransform = "image-placeholder" | "metadata-only";

/** How rows enter: a live append (a model reply, a tool result, injected guidance) or a host transform (restore after compaction,
 * eviction, reload or wire input; a removal), which may declare what kind of rewrite it is. */
type HistoryEntry =
  | { via: "append"; row: StoredMessage; digest: CommittedRow; provenance: HistoryAppendProvenance | undefined }
  | { via: "transform"; declared?: DeclaredHistoryTransform };

/** A commitment and a cached-prefix snapshot may outlive the row. Neither owns its content. */
interface CommittedRow { id: string; full: string; bare: string; withoutImage?: string }
/** Opaque: only {@link ConversationHistory.holdsUnchanged} reads it. */
export type HeldRowsSnapshot = readonly object[];

export class ConversationHistory {
  /** Written only by commit(); every other method builds the next array and hands it there. */
  private messages: readonly GenericMessage[] = [];
  /** Every row id this history has held, with what was committed under it. It survives clear(), so a clear() then restore() of the
   * same rows is not new content; an id is proof of nothing by itself, so a row under a held id is compared with what was committed. */
  private readonly committed = new Map<string, CommittedRow>();
  /** Only the current rows own content. A transform replaces this index along with the array. */
  private heldById = new Map<string, GenericMessage>();
  private readonly sentMessageIds = new Set<string>();
  private readonly maxMessages: number;
  private userQuoteSessionId: string | undefined;
  private userQuoteEvidence = new WeakMap<GenericMessage, { text: string; bare: string; messageId: string; revoked: boolean }>();
  /** Limits applied when a tool result is appended. The floor until a model round sets its window's limits. */
  private toolResultCaps: ToolResultCaps = { perResult: MIN_TOOL_RESULT_TOKENS, perRound: MIN_TOOL_RESULT_TOKENS };
  /** The largest an unmarked tool result held here may be: the largest cap applied at append, or the ceiling for rows a
   * restore brought in. A smaller new cap than this is a shrink, and only a shrink re-measures held rows. */
  private unmarkedToolResultBound = MIN_TOOL_RESULT_TOKENS;

  constructor(options?: ConversationHistoryOptions) {
    // Default history is unbounded; token compaction owns context reduction.
    this.maxMessages = normalizeMaxMessages(options?.maxMessages);
  }

  /**
   * Set by each model round from its route's window before any result of that round enters.
   * A cap at or above the held rows' bound changes no row, so the request prefix stays append-only. A smaller cap (a
   * switch to a smaller window) marks every held unmarked result over it: one cache break at that turn, after which
   * every request fits the new window and append-only resumes.
   */
  setToolResultCaps(caps: ToolResultCaps): void {
    this.toolResultCaps = assertToolResultCaps(caps);
    if (caps.perResult >= this.unmarkedToolResultBound) return;
    for (const row of this.messages) {
      if (row.role !== "tool_result" || !toolResultIsMarkable(row)) continue;
      const trimmed = trimOversizedToolResult(row.content, caps.perResult);
      if (trimmed.truncated !== undefined) this.updateRowMeta(row, { truncated: trimmed.truncated });
    }
    this.unmarkedToolResultBound = caps.perResult;
  }

  getToolResultCaps(): ToolResultCaps {
    return this.toolResultCaps;
  }

  /**
   * Hold one round's results to the round budget before the next request carries them. Over budget, the largest
   * results are stubbed (still recoverable by toolUseId) until the round fits; ties go to the later call. The choice
   * depends only on the results, not on the order they finished, and these rows have not been sent yet, so the request
   * prefix stays append-only. Only results over the floor are stubbed here, so a round of small results can still pass
   * the budget; the next request's compaction check covers that case (stubLargestToolResultsUntil).
   */
  enforceToolResultRoundBudget(toolUseIds: readonly string[]): string[] {
    const ids = new Set(toolUseIds);
    const rows = this.messages.filter((row): row is ToolResultRow => row.role === "tool_result" && ids.has(row.toolUseId));
    const cost = (row: ToolResultRow): number =>
      toolResultIsStubbed(row) ? TOOL_RESULT_STUB_TOKENS : budgetTokens(row.content);
    let total = rows.reduce((sum, row) => sum + cost(row), 0);
    const stubbed: string[] = [];
    if (total <= this.toolResultCaps.perRound) return stubbed;
    for (const { row, tokens } of this.stubCandidates(rows).filter((candidate) => candidate.tokens > MIN_TOOL_RESULT_TOKENS)) {
      if (total <= this.toolResultCaps.perRound) break;
      this.markToolResultStubbed(row, "round-budget");
      total -= tokens - TOOL_RESULT_STUB_TOKENS;
      stubbed.push(row.toolUseId);
    }
    return stubbed;
  }

  /**
   * Compaction's last step when summarizing could not bring the request under its target. The protected recent rounds
   * are never summarized, so results anywhere in the history become retrievable stubs (each row stays with its call;
   * nothing is dropped) until `fits` holds or no result is larger than its stub. Results the model has already seen go
   * first, largest first; results it has not seen yet (the round the next request carries) only when those are not
   * enough, since stubbing one of those costs the model a chunk read to see it at all. The sent rows change, so this
   * breaks the cache once, as the compaction that runs it does.
   *
   * `prefixCheckedThinking` says whether the route binds each replayed thinking block to everything before it (true
   * also when unknown). It may run inside a turn with compaction having changed nothing, so on such a route a sent
   * result with sendable thinking after it is stubbed only after that thinking is left out (see markToolResultStubbed).
   */
  stubLargestToolResultsUntil(fits: () => boolean, options: { prefixCheckedThinking: boolean }): string[] {
    const stubbed: string[] = [];
    if (fits()) return stubbed;
    const rows = this.messages.filter((row): row is ToolResultRow => row.role === "tool_result");
    const candidates = this.stubCandidates(rows).map(({ row }) => row);
    const stub = (row: ToolResultRow, thinking: CompactionFitThinking): boolean => {
      this.markToolResultStubbed(row, "compaction-fit", { thinking });
      stubbed.push(row.toolUseId);
      return fits();
    };
    if (!options.prefixCheckedThinking) {
      for (const row of candidates) if (stub(row, "extended")) break;
      return stubbed;
    }
    // Preserved thinking binds each block to everything before it, and only the oldest, the newest or all blocks may be
    // left out, never one in between. First stub only results no sent thinking follows, which changes no block's prefix.
    const lastThinking = this.messages.findLastIndex(sendsReplayedThinking);
    const later = candidates.filter((row) => this.messages.indexOf(row) > lastThinking);
    for (const row of later) if (stub(row, "prefix-checked")) return stubbed;
    // Still over: before each further stub, leave out every replayed thinking block after the row, the open round's
    // included (the newest blocks, which the provider allows leaving out; adaptive thinking needs no block at the start of
    // the open turn, and a withheld block stays out). The unbroken run of older blocks keeps its unchanged prefix.
    for (const row of candidates.filter((candidate) => !later.includes(candidate))) {
      this.withholdReplayedThinkingAfter(row);
      if (stub(row, "prefix-checked")) break;
    }
    return stubbed;
  }

  /**
   * The one entry point that turns a held tool result into a stub on the wire; the full text stays in the row and is
   * recoverable by toolUseId. The reason says why, and so which mark the row gets and what happens to the signed
   * thinking after it. Its directory instructions no longer reach the model, so they are un-recorded and attach again to
   * the next eligible result. A row this history does not hold, a non-result, or one that is already a stub or must stay
   * whole is a caller error.
   *
   * Thinking: on models with preserved thinking a block is bound to everything before it, so a sent row that changes
   * invalidates every block after it. `round-budget` stubs results the next request carries for the first time: nothing
   * sent follows them, so no thinking is withheld (the round's own call, before them, keeps its thinking, which an open
   * tool round must send back). `turn-start-clear` runs before the turn's first request, with no round open, so every
   * block after the row is withheld. `compaction-fit` depends on the route (`thinking`): an extended-thinking model
   * without prefix checks keeps only the turn in progress, so blocks after a sent row are withheld except the open tool
   * round's, which must be sent back; on a model with prefix checks the caller (stubLargestToolResultsUntil) must
   * have left no sendable thinking after the row, and anything else is a contract violation.
   */
  markToolResultStubbed(
    row: GenericMessage,
    reason: ToolResultStubReason,
    options: { at?: string; thinking?: CompactionFitThinking } = {},
  ): void {
    if (row.role !== "tool_result" || !this.messages.includes(row)) {
      throw new Error(`tool result stub (${reason}): the row is not a tool result this history holds`);
    }
    if (!toolResultIsMarkable(row)) {
      throw new Error(`tool result stub (${reason}): the row is already a stub or must stay whole`);
    }
    const sent = this.wasSent(row);
    switch (reason) {
      // Both keep a bounded head/tail preview, so the model sees what it was and its size.
      case "round-budget":
        this.updateRowMeta(row, { truncated: measureToolResult(row.content), directoryInstructions: undefined });
        return;
      case "compaction-fit": {
        const thinking = options.thinking;
        if (thinking === undefined) throw new Error("tool result stub (compaction-fit): the route's thinking rule is required");
        const from = this.messages.indexOf(row);
        if (thinking === "prefix-checked" && sent && this.messages.slice(from + 1).some(sendsReplayedThinking)) {
          throw new Error("tool result stub (compaction-fit): sendable thinking follows the row on a prefix-checked route");
        }
        this.updateRowMeta(row, { truncated: measureToolResult(row.content), directoryInstructions: undefined });
        if (thinking === "extended" && sent) this.withholdReplayedThinkingAfter(row, { keepOpenToolRound: true });
        return;
      }
      // The short stub naming the result and how to read it back (owner decision 2026-12-21).
      case "turn-start-clear":
        this.updateRowMeta(row, { compactedAt: options.at ?? new Date().toISOString(), directoryInstructions: undefined });
        this.withholdReplayedThinkingAfter(row);
        return;
    }
  }

  /** The turn-start clear needs history order and applies its own wire-size floor, so skip preview ranking. */
  toolResultClearCandidates(keptFrom: number): ToolResultRow[] {
    const pinned = this.pinnedToolResults(keptFrom);
    return this.messages.slice(0, keptFrom).filter((row): row is ToolResultRow =>
      row.role === "tool_result" && toolResultIsMarkable(row) && clearable(row) && !pinned.has(row.toolUseId));
  }

  /**
   * After the host rewrites `changed` (a stub, or the turn-boundary image placeholder), stop sending the signed thinking
   * of every assistant row after it: a block after a changed row fails the provider's prefix check (a 400, or the
   * reasoning dropped), while blocks before it stay valid, so the thinking sent stays one unbroken run of the oldest
   * blocks. `keepOpenToolRound` keeps the last assistant row's when its tool round is still open, since those blocks must
   * be sent back. Metadata-only, so the history does not treat it as new content.
   */
  withholdReplayedThinkingAfter(changed: GenericMessage, options: { keepOpenToolRound?: boolean } = {}): number {
    const from = this.messages.indexOf(changed);
    if (from < 0) throw new Error("withholdReplayedThinkingAfter: the changed row is not held by this history");
    const lastAssistant = this.messages.findLastIndex((row) => row.role === "assistant");
    const last = this.messages[lastAssistant];
    const openRound = options.keepOpenToolRound === true && last?.role === "assistant" && (last.toolCalls?.length ?? 0) > 0
      ? lastAssistant : -1;
    let withheld = 0;
    this.messages.slice(from + 1).forEach((row, offset) => {
      if (from + 1 + offset === openRound) return;
      if (row.role !== "assistant" || (row.thinkingBlocks?.length ?? 0) === 0 || row.meta?.replayedThinkingWithheld === true) return;
      this.updateRowMeta(row, { replayedThinkingWithheld: true });
      withheld += 1;
    });
    return withheld;
  }

  /** A kept read_file pointer pins its target. The clear skips pinned results and preview stubs take them last
   * within each group of sent or unsent results. */
  private pinnedToolResults(keptFrom: number): Set<string> {
    const pinned = new Set<string>();
    this.messages.forEach((row, index) => {
      if (index < keptFrom) return;
      const target = row.role === "tool_result" && !toolResultIsStubbed(row) ? row.meta?.readPointerTo : undefined;
      if (target !== undefined) pinned.add(target);
    });
    return pinned;
  }

  /** Rank preview stubs by sent status, then unpinned first, largest first, with ties going to the later row. */
  private stubCandidates(rows: readonly ToolResultRow[]): Array<{ row: ToolResultRow; tokens: number }> {
    const pinned = this.pinnedToolResults(0);
    return rows
      .map((row, order) => ({
        row, order, tokens: budgetTokens(row.content), unseen: this.wasSent(row) ? 0 : 1, pin: pinned.has(row.toolUseId) ? 1 : 0,
      }))
      .filter(({ row }) => toolResultIsMarkable(row) && toolResultWorthStubbing(row.content))
      .sort((a, b) => a.unseen - b.unseen || a.pin - b.pin || b.tokens - a.tokens || b.order - a.order);
  }

  append(message: GenericMessage, provenance?: HistoryAppendProvenance): StoredMessage {
    return this.appendAt(message, this.messages.length, provenance);
  }

  /** Insert a completed result in its assistant's call order, even when siblings finish out of order. */
  appendToolResult(message: Extract<GenericMessage, { role: "tool_result" }>): StoredMessage {
    let assistantIndex = this.messages.length - 1;
    while (assistantIndex >= 0 && this.messages[assistantIndex].role === "tool_result") assistantIndex--;
    const assistant = this.messages[assistantIndex];
    const calls = assistant?.role === "assistant" ? assistant.toolCalls ?? [] : [];
    const order = calls.findIndex((call) => call.id === message.toolUseId);
    let index = this.messages.length;
    // Nothing can rank after the last declared call. Keep the first match for duplicate ids.
    if (order >= 0 && order < calls.length - 1) {
      for (let i = assistantIndex + 1; i < this.messages.length; i++) {
        const sibling = this.messages[i];
        if (sibling.role === "tool_result" && calls.findIndex((call) => call.id === sibling.toolUseId) > order) {
          index = i;
          break;
        }
      }
    }
    return this.appendAt(message, index, undefined);
  }

  private appendAt(message: GenericMessage, index: number, provenance: HistoryAppendProvenance | undefined): StoredMessage {
    const userText = provenance?.userText;
    if (userText !== undefined && (message.role !== "user" || provenance?.principal !== "user-keyboard" ||
        typeof userText.sessionId !== "string" || !userText.sessionId.trim() || typeof userText.text !== "string")) {
      throw new Error("User quotation evidence requires a native user row, session and original text");
    }
    const stored = stampMessageId(stampCreatedAt(stampImageShown(applyToolResultCap(message, { capTokens: this.toolResultCaps.perResult }))));
    if (stored.role === "tool_result") {
      this.unmarkedToolResultBound = Math.max(this.unmarkedToolResultBound, this.toolResultCaps.perResult);
    }
    const next = [...this.messages];
    next.splice(index, 0, stored);
    const digest = rowDigests(stored);
    this.commit(next, { via: "append", row: stored, digest, provenance });
    if (userText !== undefined) {
      const { sessionId, text } = userText;
      if (this.userQuoteSessionId !== sessionId) {
        this.clearUserQuoteEvidence();
        this.userQuoteSessionId = sessionId;
      }
      if (text.length > 0) this.userQuoteEvidence.set(stored, { text, bare: digest.bare, messageId: stored.meta.messageId, revoked: false });
    }
    this.trim();
    this.appendObserver?.(stored);
    return stored;
  }

  /** The one write of the history array. Each row it has not held before is classified for the active user turn, if any, before it
   * becomes model-visible: a tool result, or any row a host transform brings in, means content the user did not type (host terminal
   * commands then need a fresh card); a live user row not typed by the user means another principal spoke (host terminal commands are
   * then refused). Rows it already held, re-written by eviction, compaction or repair, are not new; an appended row is always new,
   * whatever id it carries. */
  private commit(next: GenericMessage[], entry: HistoryEntry): void {
    const held = entry.via === "append" ? this.heldById : new Map<string, GenericMessage>();
    // appendAt inserts exactly one row. An intact, unique index already covers the unchanged rows.
    // Keep the ordered pass for duplicate IDs (including an insertion before the existing owner).
    const rows = entry.via === "append" && held.size === this.messages.length && !held.has(entry.row.meta.messageId)
      ? [entry.row] : next;
    for (const row of rows) {
      const id = row.meta?.messageId;
      // The same row object is unchanged (a removal, a reorder, a re-commit of the array); only a new object needs comparing.
      if (typeof id === "string" && this.heldById.get(id) === row &&
          (entry.via === "append" ? row !== entry.row : !held.has(id))) {
        if (entry.via === "transform") held.set(id, row);
        continue;
      }
      const prior = typeof id === "string" ? this.committed.get(id) : undefined;
      const appended = entry.via === "append" && row === entry.row;
      const current = appended ? entry.digest : rowDigests(row);
      if (appended) {
        if (row.role === "tool_result") noteToolResultsReturnedToModel();
        else if (row.role === "user" && entry.provenance?.principal !== "user-keyboard"
          && entry.provenance?.principal !== "host-instruction") noteOtherPrincipalGuidance();
      } else if (!(prior && entry.via === "transform" && isDeclaredRewrite(prior, current, entry.declared))) {
        noteToolResultsReturnedToModel();
      }
      if (typeof id === "string") {
        this.committed.set(id, current);
        held.set(id, row);
      }
    }
    this.heldById = held;
    this.messages = next;
  }

  private appendObserver: ((message: StoredMessage) => void) | undefined;

  /** The single append observer may schedule writes, never throw or mutate history. */
  setAppendObserver(observer: ((message: StoredMessage) => void) | undefined): void {
    this.appendObserver = observer;
  }

  /** Typed summary attachment is a no-op without an assistant row.
   * Shared row references make later attachment visible through earlier array snapshots. */
  attachTurnSummaryToLastAssistant(
    turnSummary: NonNullable<NonNullable<GenericMessage["meta"]>["turnSummary"]>,
  ): boolean {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i]!;
      if (m.role === "assistant") {
        this.updateRowMeta(m, { turnSummary });
        return true;
      }
    }
    return false;
  }

  /** The one in-place change of a held row: merge metadata into it, so snapshots sharing the row see it. It is declared metadata-only and
   * checked as such against the committed digest; a row this history does not hold is refused. */
  updateRowMeta(row: GenericMessage, patch: Partial<NonNullable<GenericMessage["meta"]>>): void {
    const id = row.meta?.messageId;
    const prior = typeof id === "string" ? this.committed.get(id) : undefined;
    if (!prior || typeof id !== "string" || this.heldById.get(id) !== row) throw new Error("updateRowMeta: the row is not held by this history");
    row.meta = { ...(row.meta ?? {}), ...patch };
    if (row.meta.messageId !== id) this.heldById.delete(id);
    const current = rowDigests(row);
    if (!isDeclaredRewrite(prior, current, "metadata-only")) noteToolResultsReturnedToModel();
    this.committed.set(id, current);
  }

  /** Only a live, unchanged native user row supplies citation evidence. */
  getUserQuoteTexts(sessionId: string): readonly string[] {
    if (this.userQuoteSessionId !== sessionId) return [];
    return this.messages.flatMap(row => {
      const evidence = this.userQuoteEvidence.get(row);
      return evidence && !evidence.revoked && row.meta?.messageId === evidence.messageId && rowDigests(row).bare === evidence.bare
        ? [evidence.text] : [];
    });
  }

  clearUserQuoteEvidence(): void {
    this.userQuoteSessionId = undefined;
    this.userQuoteEvidence = new WeakMap();
  }

  /** Return a shallow array copy; later row metadata mutations remain visible to snapshots. */
  getMessages(): GenericMessage[] {
    return [...this.messages];
  }

  /** Roll back an injected row by identity without truncating later unrelated history. */
  removeExact(message: GenericMessage): boolean {
    this.revokeUserQuoteRows([message]);
    const index = this.messages.indexOf(message);
    if (index < 0) return false;
    this.commit(this.messages.filter((_, i) => i !== index), { via: "transform" });
    return true;
  }

  /** True when every row of the snapshot is still held and unchanged: not removed, rewritten or given new metadata since. */
  holdsUnchanged(snapshot: HeldRowsSnapshot): boolean {
    return snapshot.every((entry) => {
      const { id } = entry as CommittedRow;
      return this.committed.get(id) === entry && this.heldById.get(id)?.meta?.messageId === id;
    });
  }

  /** Mark only carried rows still held here. Capture the same request's compaction evidence in that pass:
   * schedule and host rows can contribute coverage keys even when they are not held by the history. */
  noteRequestSent(requestRows: readonly GenericMessage[], capturePrefix = false):
    { heldRows: HeldRowsSnapshot; coveredKeys: ReadonlySet<string> } | undefined {
    const prefix = capturePrefix ? { heldRows: [] as CommittedRow[], coveredKeys: new Set<string>() } : undefined;
    for (const { meta } of requestRows) {
      const id = meta?.messageId;
      if (typeof id === "string") {
        prefix?.coveredKeys.add(`id:${id}`);
        if (this.heldById.get(id)?.meta?.messageId === id) {
          this.sentMessageIds.add(id);
          const entry = prefix && this.committed.get(id);
          if (prefix && entry) prefix.heldRows.push(entry);
        }
      }
      if (meta?.scheduleRunId !== undefined) prefix?.coveredKeys.add(`run:${meta.scheduleRunId}`);
    }
    return prefix;
  }

  /** Retire a host injection of a turn that did not commit: rows a sent request carried stay, marked `failedTurn`, so the
   * next request still repeats the last one; rows never sent are removed. Reports how many rows changed either way. */
  retireHostInjection(hostInjectionId: string): { removed: number; marked: number } {
    const rows = this.messages.filter((message) => message.meta?.hostInjectionId === hostInjectionId);
    // A failed turn's text never becomes quote evidence, kept or not, exactly as when every such row was removed.
    this.revokeUserQuoteRows(rows);
    const sent = rows.filter((row) => typeof row.meta?.messageId === "string" && this.sentMessageIds.has(row.meta.messageId));
    let marked = 0;
    for (const row of sent) {
      if (row.meta?.failedTurn === true) continue;
      this.updateRowMeta(row, { failedTurn: true });
      marked += 1;
    }
    const unsent = new Set(rows.filter((row) => !sent.includes(row)));
    if (unsent.size > 0) {
      this.commit(this.messages.filter((message) => !unsent.has(message)), { via: "transform" });
    }
    return { removed: unsent.size, marked };
  }

  /** Whether a request carrying this row has been handed to the provider. */
  wasSent(row: GenericMessage): boolean {
    const id = row.meta?.messageId;
    return typeof id === "string" && this.sentMessageIds.has(id);
  }

  // Compaction replaces row identities; remove every clone when rolling back an injection.
  removeByHostInjectionId(hostInjectionId: string): number {
    const before = this.messages.length;
    this.revokeUserQuoteRows(this.messages.filter(message => message.meta?.hostInjectionId === hostInjectionId));
    this.commit(
      this.messages.filter((message) => message.meta?.hostInjectionId !== hostInjectionId),
      { via: "transform" },
    );
    return before - this.messages.length;
  }

  repairToolPairInvariant(): { removedMessages: number; removedToolCalls: number } {
    const { messages, removedMessages, removedToolCalls } = normalizeToolPairInvariant(this.messages);
    if (removedMessages > 0 || removedToolCalls > 0) {
      this.commit(messages, { via: "transform" });
    }
    return { removedMessages, removedToolCalls };
  }

  clear(): void {
    // Sent ids outlive clear(): compaction, the image placeholder and restore clear and refill the same rows, and the
    // model has still seen them.
    this.commit([], { via: "transform" });
  }

  /** Only on deletion or replacement by a different session. Compaction and reload use clear(). */
  clearSessionHistory(): void {
    this.clear();
    this.committed.clear();
    this.sentMessageIds.clear();
    this.clearUserQuoteEvidence();
  }

  /** `declared` names the host transform this restore is, when it rewrites rows already held; without one, any changed row counts as new content. */
  restore(messages: GenericMessage[], declared?: DeclaredHistoryTransform): void {
    /** Preserve original timestamps and re-derive tool caps from untrusted disk content.
     * Discard remote or malformed user binary parts before any provider replay. */
    const capped: GenericMessage[] = [];
    // Re-mint duplicate IDs so row lookup cannot silently return the wrong row.
    const seenIds = new Set<string>();
    for (const message of messages) {
      const normalized = normalizeRestoredUserContent(
        applyToolResultCap(message, { recompute: true }),
      );
      // Mint missing legacy IDs while retaining existing IDs across reload.
      if (normalized) {
        const stored = stampMessageId(normalized, seenIds);
        const evidence = this.userQuoteEvidence.get(message);
        // A host-held source snapshot can survive a restore; an unsigned clone cannot recreate its provenance.
        if (evidence && !evidence.revoked && stored.meta.messageId === evidence.messageId && rowDigests(stored).bare === evidence.bare) {
          this.userQuoteEvidence.set(stored, evidence);
        }
        capped.push(stored);
      }
    }
    this.commit(normalizeToolPairInvariant(capped).messages, { via: "transform", ...(declared ? { declared } : {}) });
    for (const row of this.messages.filter(({ meta }) => meta?.imageNotSaved === true)) {
      this.withholdReplayedThinkingAfter(row);
      this.updateRowMeta(row, { imageNotSaved: undefined });
    }
    // Restored rows were capped elsewhere (a reload, a summary); only the ceiling bounds them.
    this.unmarkedToolResultBound = MAX_TOOL_RESULT_TOKENS;
    this.trim();
  }

  truncate(count: number): void {
    if (count < 0) return;
    if (count >= this.messages.length) return;
    this.revokeUserQuoteRows(this.messages.slice(count));
    this.commit(this.messages.slice(0, count), { via: "transform" });
  }

  private revokeUserQuoteRows(rows: readonly GenericMessage[]): void {
    for (const row of rows) {
      const evidence = this.userQuoteEvidence.get(row);
      if (evidence) evidence.revoked = true;
    }
  }

  get length(): number {
    return this.messages.length;
  }

  /** Default history has no count cap; token compaction must not silently evict transcript rows. */
  getCapacityRemaining(): number {
    if (!Number.isFinite(this.maxMessages)) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.maxMessages - this.messages.length);
  }

  getLastAssistantText(): string {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i];
      if (msg.role === "assistant") return msg.content;
    }
    return "";
  }

  /** Non-empty reasoning counts as spend even when the last assistant text is empty. */
  getLastAssistantThought(): string {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i];
      if (msg.role === "assistant") return msg.thought ?? "";
    }
    return "";
  }

  private trim(): void {
    if (Number.isFinite(this.maxMessages) && this.messages.length > this.maxMessages) {
      this.commit(
        normalizeToolPairInvariant(this.messages.slice(-this.maxMessages), { preserveOpenToolTail: true }).messages,
        { via: "transform" },
      );
    }
  }
}

/** The one host rewrite of a held tool result: drop its image at the turn boundary. Content, call id, tool name, error state and
 * metadata (including the imageShown mark the wire turns into a placeholder) are kept. A restore declared
 * `image-placeholder` is accepted only when each changed row is this function applied to what was committed. */
export function dropToolResultImage(
  row: Extract<GenericMessage, { role: "tool_result" }>,
  change: { dropImage?: boolean },
): Extract<GenericMessage, { role: "tool_result" }> {
  const { image, ...rest } = row;
  return { ...rest, ...(change.dropImage || image === undefined ? {} : { image }) };
}

/** Digests of a row with and without its metadata. Row id and creation time are bookkeeping, never content. */
function rowDigests(row: GenericMessage): CommittedRow {
  const { meta, ...body } = row;
  const { messageId, createdAt: _created, ...rest } = meta ?? {};
  const hash = (value: unknown) => createHash("sha256").update(canonicalStringify(value)).digest("hex");
  const entry: CommittedRow = { id: messageId ?? "", full: hash({ body, meta: rest }), bare: hash(body) };
  // Verify a later placeholder against the original commitment, even after the source row is gone.
  if (row.role === "tool_result" && row.image !== undefined) {
    const { meta: _meta, ...withoutImage } = dropToolResultImage(row, { dropImage: true });
    entry.withoutImage = hash({ body: withoutImage, meta: rest });
  }
  return entry;
}

/** Whether a changed row under a held id is the rewrite its transform declared; anything else is new content. */
function isDeclaredRewrite(prior: CommittedRow, current: CommittedRow, declared: DeclaredHistoryTransform | undefined): boolean {
  if (prior.full === current.full) return true;
  if (declared === "metadata-only") return prior.bare === current.bare;
  return declared === "image-placeholder" && prior.withoutImage === current.full;
}

interface NormalizeToolPairOptions {
  preserveOpenToolTail?: boolean;
}

/** Mark a tool result that arrives with an image, so the row still says so after the image is dropped or not reloaded. */
function stampImageShown(message: GenericMessage): GenericMessage {
  if (message.role !== "tool_result" || message.image === undefined || message.meta?.imageShown === true) return message;
  return { ...message, meta: { ...(message.meta ?? {}), imageShown: true } };
}

/** Stamp missing creation times at append; preserve timestamps already supplied. */
function stampCreatedAt(message: GenericMessage): GenericMessage {
  if (message.meta?.createdAt !== undefined) return message;
  return { ...message, meta: { ...(message.meta ?? {}), createdAt: Date.now() } };
}

/** Preserve supplied row IDs and mint missing in-memory IDs randomly; file legacy IDs are deterministic.
 * UUIDs are structural keys and must survive content redaction unchanged. */
function stampMessageId(message: GenericMessage, taken?: Set<string>): StoredMessage {
  const existing = message.meta?.messageId;
  // Only non-empty, unique string IDs are usable after restore.
  const usable =
    typeof existing === "string" && existing.length > 0 && !(taken?.has(existing) ?? false);
  const messageId = usable ? existing : createDlpSafeUuid();
  taken?.add(messageId);
  return { ...message, meta: { ...(message.meta ?? {}), messageId } };
}

function normalizeMaxMessages(maxMessages: number | undefined): number {
  if (maxMessages === undefined) return DEFAULT_MAX_MESSAGES;
  if (!Number.isFinite(maxMessages) || maxMessages <= 0) return DEFAULT_MAX_MESSAGES;
  return Math.floor(maxMessages);
}

/** Mark oversized tool results without replacing raw inspection content.
 * Append measures against the round's cap and is idempotent. Restore re-measures and strips forged truncation or
 * serializedStub claims, but never against the current cap: a row was capped once, by the round that appended it, and
 * a later restore (reload, compaction, image placeholder) under a smaller cap must not change what was already sent.
 * So a restored mark stays while its content is larger than its stub (a round budget or a compaction fit may have
 * stubbed a result under the cap), and an unmarked row is marked only over the ceiling. */
function applyToolResultCap(
  message: GenericMessage,
  opts: { recompute: true } | { capTokens: number },
): GenericMessage {
  if (message.role !== "tool_result") return message;
  if (message.meta?.outputArtifact !== undefined) {
    const outputArtifact = normalizeToolOutputArtifactInfo(message.meta.outputArtifact);
    const { outputArtifact: _oldArtifact, ...meta } = message.meta;
    message = { ...message, meta: { ...meta, ...(outputArtifact ? { outputArtifact } : { outputArtifactUnavailable: true as const }) } };
  }
  const recompute = "recompute" in opts;
  if (!recompute && message.meta?.truncated !== undefined) return message;
  const keepHeldMark = recompute && message.meta?.truncated !== undefined;
  // Host-bounded skill instructions must not be clipped; also strip forged truncation flags.
  const trimmed = isBoundedSkillReadResult(message)
    ? { truncated: undefined }
    : keepHeldMark
      ? toolResultWorthStubbing(message.content) ? { truncated: measureToolResult(message.content) } : { truncated: undefined }
      : trimOversizedToolResult(message.content, recompute ? MAX_TOOL_RESULT_TOKENS : opts.capTokens);
  if (trimmed.truncated === undefined) {
    if (!recompute) return message;
    // Sub-cap restored content still needs forged host metadata removed.
    if (message.meta?.truncated === undefined && message.meta?.serializedStub === undefined) {
      return message;
    }
    const { truncated: _t, serializedStub: _s, ...cleanMeta } = message.meta ?? {};
    return { ...message, meta: cleanMeta };
  }
  const { serializedStub: _s, ...preservedMeta } = message.meta ?? {};
  return {
    ...message,
    meta: { ...preservedMeta, truncated: trimmed.truncated },
  };
}

/** Apply the untrusted-user attachment policy while preserving trusted tool results. */
function normalizeRestoredUserContent(message: GenericMessage): GenericMessage | null {
  if (message.role !== "user" || typeof message.content === "string") return message;
  const content = normalizeLocalUserContentParts(message.content);
  return content ? { ...message, content } : null;
}

export function normalizeToolPairInvariant(
  messages: readonly GenericMessage[],
  options: NormalizeToolPairOptions = {},
): {
  messages: GenericMessage[];
  removedMessages: number;
  removedToolCalls: number;
} {
  const futureResultCounts = new Map<string, number>();
  for (const message of messages) {
    if (message.role === "tool_result") {
      futureResultCounts.set(message.toolUseId, (futureResultCounts.get(message.toolUseId) ?? 0) + 1);
    }
  }

  const availableToolCalls = new Set<string>();
  const normalized: GenericMessage[] = [];
  let removedMessages = 0;
  let removedToolCalls = 0;

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
      const isOpenToolTail =
        options.preserveOpenToolTail === true &&
        messages.slice(i + 1).every((next) => next.role === "tool_result");
      const pairedToolCalls = isOpenToolTail
        ? message.toolCalls
        : message.toolCalls.filter((toolCall) => (futureResultCounts.get(toolCall.id) ?? 0) > 0);
      removedToolCalls += message.toolCalls.length - pairedToolCalls.length;

      if (pairedToolCalls.length > 0) {
        for (const toolCall of pairedToolCalls) {
          availableToolCalls.add(toolCall.id);
        }
        normalized.push({ ...message, toolCalls: pairedToolCalls });
        continue;
      }

      const { toolCalls: _toolCalls, ...withoutToolCalls } = message;
      const hasVisibleAssistantPayload =
        withoutToolCalls.content.length > 0 ||
        Boolean(withoutToolCalls.thought && withoutToolCalls.thought.length > 0) ||
        Boolean(withoutToolCalls.thinkingBlocks && withoutToolCalls.thinkingBlocks.length > 0);
      if (hasVisibleAssistantPayload) {
        normalized.push(withoutToolCalls);
      } else {
        removedMessages += 1;
      }
      continue;
    }

    if (message.role === "tool_result") {
      const count = futureResultCounts.get(message.toolUseId) ?? 0;
      if (count <= 1) {
        futureResultCounts.delete(message.toolUseId);
      } else {
        futureResultCounts.set(message.toolUseId, count - 1);
      }
      if (availableToolCalls.has(message.toolUseId)) {
        normalized.push(message);
        availableToolCalls.delete(message.toolUseId);
      } else {
        removedMessages += 1;
      }
      continue;
    }

    normalized.push(message);
  }

  return {
    messages: normalized,
    removedMessages,
    removedToolCalls,
  };
}

type ToolResultRow = Extract<GenericMessage, { role: "tool_result" }>;

/** Why the host stubs a held tool result (see markToolResultStubbed). */
export type ToolResultStubReason = "round-budget" | "compaction-fit" | "turn-start-clear";

/** How the route treats replayed thinking when compaction-fit stubs a row (see stubLargestToolResultsUntil). */
type CompactionFitThinking = "prefix-checked" | "extended";

/** An assistant row whose signed thinking the wire still sends. */
function sendsReplayedThinking(row: GenericMessage): boolean {
  return row.role === "assistant" && (row.thinkingBlocks?.length ?? 0) > 0 && row.meta?.replayedThinkingWithheld !== true;
}

/**
 * The turn-start clear's own exclusions, beyond what every reason requires: an error, an image, a `skill` result
 * (compaction pins those, see structured-compact collectPinned), and a row carrying directory instructions, which would
 * attach again to the next result on every turn.
 */
function clearable(row: ToolResultRow): boolean {
  return row.isError !== true && row.image === undefined && row.toolName !== "skill" && row.meta?.directoryInstructions === undefined;
}

/** Whether the wire sends a tool result as a stub (marked, compacted, artifact-backed, or already a persisted stub). */
function toolResultIsStubbed(row: Extract<GenericMessage, { role: "tool_result" }>): boolean {
  const meta = row.meta;
  return meta !== undefined && (meta.truncated !== undefined || meta.compactedAt !== undefined
    || meta.outputArtifact !== undefined || meta.outputArtifactUnavailable === true || meta.serializedStub === true);
}

/** A tool result the host may still mark: sent whole and not a host-bounded skill read, which is never clipped. */
function toolResultIsMarkable(row: Extract<GenericMessage, { role: "tool_result" }>): boolean {
  return !toolResultIsStubbed(row) && !isBoundedSkillReadResult(row);
}

/** When the conversation began, by the time its first message was stored with. 0, older than every file, when that is not known: its first messages were summarized. */
export function conversationBegan(messages: readonly GenericMessage[]): number | undefined {
  if (messages.length === 0) return undefined;
  return messages.some(({ meta }) => meta?.compactBoundary === true) ? 0 : messages[0]?.meta?.createdAt ?? 0;
}
