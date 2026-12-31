import type { ConversationInputQueue, ConversationInputRow } from "../../engine/conversation-input-queue.js";
import { initialToolTrustOrigin } from "../../engine/turn/trust-origin.js";
import type { TerminalCommandLifetime } from "../../main/terminal/terminal-command-lifetime.js";
import type { ConversationInputCommand } from "../../shared/conversation-input-command.js";
import { consumeTerminalCorrectionIntent, type VerifiedUserKeyboardIntent } from "../../shared/keyboard-intent.js";
import { parseStagedEnvelope } from "../../shared/staged-origins.js";

interface PendingInput {
  readonly command: TerminalCommandLifetime;
  readonly turn: Promise<unknown>;
  readonly queue: ConversationInputQueue;
  readonly immediate: boolean;
  typed: boolean;
  released?: "completed" | "interrupted";
}

/** Per pane binding. The wire carries no authority, only an id for a one-command preference. */
export class TerminalPaneInput {
  private readonly rows = new Map<string, PendingInput>();
  private wake?: () => void;

  constructor(
    readonly active: () => TerminalCommandLifetime | undefined,
    private readonly turn: () => Promise<unknown> | null,
    private readonly preference: () => "queue" | "immediate",
    private readonly reconcile: () => void,
  ) {}

  add(queue: ConversationInputQueue, input: Extract<ConversationInputCommand, { kind: "add" }>, intent?: VerifiedUserKeyboardIntent, typed = false): string | undefined {
    const command = this.active();
    const turn = this.turn();
    if (!command || !turn || !intent || input.appSource !== undefined) return queue.add(input.text, input.mode, input.appSource, false, typed, input.typedAddresses);
    const override = input.terminalDelivery;
    // An override for a just-finished block cannot wake the next one.
    const immediate = override ? override.command === command.id && override.mode === "immediate" : this.preference() === "immediate";
    // Spend once here. Only this exact host row can carry the result; edits and handoff discard it.
    consumeTerminalCorrectionIntent(intent);
    const id = queue.add(input.text, "steer", undefined, !immediate, typed, input.typedAddresses);
    if (!id) return;
    const row: PendingInput = { command, queue, turn, immediate, typed: true };
    this.rows.set(id, row);
    if (!immediate) void command.ended.then(reason => {
      if (this.rows.get(id) !== row) return;
      // Release a whole block together, so two corrections admitted in the same wait keep their order.
      const ids = new Set<string>();
      for (const [key, pending] of this.rows) {
        if (pending.command !== command || pending.immediate || pending.released !== undefined) continue;
        pending.released = reason === "done" ? "completed" : "interrupted";
        ids.add(key);
      }
      if (ids.size === 0) return;
      queue.releaseTerminalRows(ids);
      this.reconcile();
      this.wake?.();
    });
    return id;
  }

  edited(id: string): void {
    const row = this.rows.get(id);
    if (row) row.typed = false;
  }

  prune(queue?: ConversationInputQueue): void {
    if (!this.rows.size) return;
    const live = queue?.snapshot().rows;
    for (const [id, row] of this.rows) {
      if (row.queue !== queue || !live?.some(item => item.id === id)) this.rows.delete(id);
    }
    if (![...this.rows.values()].some(row => !row.immediate && row.released === undefined)) this.wake?.();
  }

  interrupted(rows: readonly ConversationInputRow[]): boolean {
    return rows.some(row => this.rows.get(row.id)?.released === "interrupted");
  }

  /** The issuer's proof is single-use. A change of text, turn or source loses provenance. */
  isTyped(rows: readonly ConversationInputRow[]): boolean {
    const turn = this.turn();
    return rows.every(row => {
      const pending = this.rows.get(row.id);
      return pending?.turn === turn && pending.typed && !row.appSource && !parseStagedEnvelope(row.text)
        && initialToolTrustOrigin("user-keyboard", row.text) === "llm-tool-arg";
    });
  }

  admitted(rows: readonly ConversationInputRow[]): void {
    for (const { id } of rows) {
      const pending = this.rows.get(id);
      this.rows.delete(id);
      if (pending?.immediate && pending.turn === this.turn() && this.active() === pending.command) {
        pending.command.yieldWait();
      }
    }
    this.wake?.();
  }

  /** A tool timeout is not command completion. Wait only for corrections bound to this exact turn. */
  wait = (turnId: string, signal?: AbortSignal): Promise<void> | undefined => {
    if (signal?.aborted || ![...this.rows.values()].some(row => row.command.turnId === turnId
      && !row.immediate && row.released === undefined && row.turn === this.turn())) return;
    return new Promise<void>(resolve => {
      const done = () => {
        signal?.removeEventListener("abort", done);
        this.wake = undefined;
        resolve();
      };
      this.wake = done;
      signal?.addEventListener("abort", done, { once: true });
    });
  };
}
