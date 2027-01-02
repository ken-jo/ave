/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See THIRD-PARTY-NOTICES.md in the project root.
 *  Adapted from revision 23b94fbe23629aac2378d692c7e7d6f698ac19fb:
 *  src/vs/platform/agentHost/node/chatContributions/queueDrain/queueDrainContribution.ts
 *  src/vs/platform/agentHost/common/state/protocol/channels-chat/reducer.ts
 *--------------------------------------------------------------------------------------------*/

import { createDlpSafeUuid } from "../shared/dlp-safe-id.js";
import { isAppMessageOrigin } from "../shared/mcp-app-message-source.js";
import { groupQueueItems } from "../shared/conversation-input-grouping.js";
import { CONVERSATION_INPUT_MAX_CHARS, CONVERSATION_INPUT_MAX_ROWS, CONVERSATION_INPUT_MAX_TOTAL_CHARS } from "../shared/conversation-input-limits.js";

export type ConversationInputMode = "steer" | "queue";

type Delivery =
  | { readonly state: "pending"; readonly steerRefusal?: string }
  | { readonly state: "reserved"; readonly requestId: string }
  | { readonly state: "handed-off"; readonly turnId: string; readonly handoffId: string }
  | { readonly state: "paused"; readonly reason: string };

export interface ConversationInputRow {
  readonly terminalWaiting?: true;
  readonly id: string;
  readonly text: string;
  readonly appSource?: string;
  /** Sent from a paired page: it goes out alone, as a turn of its own, with the authority of that page. */
  readonly fromPage?: true;
  /** A person is known to have typed or pasted the whole text. It decides only what a summary keeps word for word. */
  readonly typed?: true;
  /** The addresses of this computer in the text that were typed in the composer. */
  readonly typedAddresses?: readonly string[];
  readonly mode: ConversationInputMode;
  readonly selected: boolean;
  readonly createdAt: number;
  /** Absent for a message the user typed: it waits as long as the queue does. */
  readonly expiresAt?: number;
  readonly delivery: Delivery;
}

export interface ConversationInputClaim {
  readonly requestId: string;
  readonly rows: readonly ConversationInputRow[];
  readonly turnId?: string;
}

const APP_ROW_TTL_MS = 30 * 60 * 1000;
const PENDING = { state: "pending" } as const;

function isExpired(row: ConversationInputRow, now: number): boolean {
  return row.expiresAt !== undefined && row.expiresAt <= now;
}

/** Created and retired by the authorized conversation holder, once per session generation. */
export class ConversationInputQueue {
  readonly generation = createDlpSafeUuid();
  private rows: readonly ConversationInputRow[] = [];
  private claim: ConversationInputClaim | undefined;
  private paused = false;
  private retired = false;
  private lastRefusedSteeringTurn: string | undefined;

  snapshot() {
    return { generation: this.generation, retired: this.retired, paused: this.paused, rows: this.rows };
  }

  /** Whether a row with `text` no longer fits. */
  isFull(text: string): boolean {
    this.prune();
    return this.rows.length >= CONVERSATION_INPUT_MAX_ROWS || this.exceedsTotal(this.rows, text);
  }

  add(text: string, mode: ConversationInputMode, appSource?: string, terminalWaiting = false, typed = false, typedAddresses: readonly string[] = [], fromPage = false): string | undefined {
    if (this.retired) return;
    const value = text.trim();
    if (!value || value.length > CONVERSATION_INPUT_MAX_CHARS || this.isFull(value)) return;
    if (appSource !== undefined && !isAppMessageOrigin(appSource)) return;
    const now = Date.now();
    const id = createDlpSafeUuid();
    this.rows = [...this.rows, {
      id, text: value, mode, ...(appSource === undefined ? {} : { appSource }), selected: false,
      ...(terminalWaiting ? { terminalWaiting: true as const } : {}),
      ...(fromPage ? { fromPage: true as const } : {}),
      ...(typed && appSource === undefined ? { typed: true as const, ...(typedAddresses.length > 0 ? { typedAddresses } : {}) } : {}),
      createdAt: now, ...(appSource === undefined ? {} : { expiresAt: now + APP_ROW_TTL_MS }), delivery: PENDING,
    }];
    return id;
  }

  releaseTerminalRows(ids: ReadonlySet<string>): void {
    this.rows = this.rows.map(row => {
      if (!row.terminalWaiting || !ids.has(row.id)) return row;
      const { terminalWaiting: _, ...ready } = row;
      return ready;
    });
  }

  /** An edit without its own proof ends the row's; one with it cannot give a proof to words the row had before. */
  edit(id: string, text: string, typed = false): "invalid-input" | "queue-full" | "stale-row" | undefined {
    const value = text.trim();
    if (!value || value.length > CONVERSATION_INPUT_MAX_CHARS) return "invalid-input";
    if (this.exceedsTotal(this.rows.filter(row => row.id !== id), value)) return "queue-full";
    if (!this.update(id, ({ typed: was, typedAddresses, ...row }) => ({ ...row, text: value, ...(typed && was ? { typed: was, ...(typedAddresses ? { typedAddresses } : {}) } : {}), delivery: PENDING }))) return "stale-row";
  }

  select(id: string, selected: boolean): void {
    this.update(id, row => ({ ...row, selected }));
  }

  remove(id: string): boolean {
    this.prune();
    const next = this.rows.filter(row => row.id !== id || !this.isEditable(row));
    if (next.length === this.rows.length) return false;
    this.rows = next;
    return true;
  }

  move(id: string, direction: -1 | 1): void {
    this.prune();
    const index = this.rows.findIndex(row => row.id === id);
    if (index < 0 || !this.isEditable(this.rows[index])) return;
    const mode = this.rows[index].mode;
    let target = index + direction;
    while (this.rows[target] && (!this.isEditable(this.rows[target]) || this.rows[target].mode !== mode)) {
      target += direction;
    }
    if (!this.rows[target]) return;
    const rows = [...this.rows];
    [rows[index], rows[target]] = [rows[target], rows[index]];
    this.rows = rows;
  }

  clear(): void {
    this.rows = this.rows.filter(row => !this.isEditable(row));
  }

  resume(): void {
    this.paused = false;
    this.rows = this.rows.map(row => row.delivery.state === "paused" ? { ...row, delivery: PENDING } : row);
  }

  pause(): void {
    this.paused = true;
  }

  retire(): void {
    this.retired = true;
    this.rows = [];
    this.claim = undefined;
  }

  /** The adapter checks authorization, holds and readiness, then acquires its lease in this call. */
  tryClaim(
    acquire: (claim: ConversationInputClaim) => boolean,
    intent: { readonly ids?: ReadonlySet<string>; readonly turnId?: string; readonly single?: boolean } = {},
  ): boolean {
    if (this.retired || this.claim || (this.paused && intent.ids === undefined)) return false;
    this.prune();
    if (this.rows.some(row => row.delivery.state === "handed-off")) return false;
    if (intent.turnId !== undefined && this.lastRefusedSteeringTurn === intent.turnId) return false;

    const eligible = intent.ids === undefined
      ? this.rows.filter(row => row.delivery.state === "pending" && !row.terminalWaiting)
      : this.rows.filter(row => this.isEditable(row) && intent.ids?.has(row.id));
    // A message too long for the running turn waits for its end; the steers after it still go to the turn.
    const steering = eligible.filter(row => row.mode === "steer"
      && !(intent.turnId !== undefined && row.delivery.state === "pending" && row.delivery.steerRefusal === "too-long"));
    const rows = intent.ids !== undefined || steering.length > 0 || intent.turnId !== undefined
      ? groupQueueItems(intent.ids !== undefined ? eligible : steering)[0]?.slice(0, intent.single ? 1 : undefined)
      : eligible.slice(0, 1);
    if (!rows?.length) return false;

    const claim: ConversationInputClaim = {
      requestId: createDlpSafeUuid(), rows, ...(intent.turnId === undefined ? {} : { turnId: intent.turnId }),
    };
    const previous = new Map(rows.map(row => [row.id, row]));
    this.claim = claim;
    this.rows = this.rows.map(row => previous.has(row.id)
      ? { ...row, delivery: { state: "reserved", requestId: claim.requestId } }
      : row);
    let acquired = false;
    try {
      acquired = acquire(claim);
      return acquired;
    } finally {
      if (!acquired && this.claim === claim) {
        this.claim = undefined;
        this.rows = this.rows.map(row => previous.get(row.id) ?? row);
      }
    }
  }

  admit(requestId: string): boolean {
    if (this.claim?.requestId !== requestId || this.claim.turnId !== undefined) return false;
    this.consume(this.claim.rows);
    this.claim = undefined;
    return true;
  }

  handOff(requestId: string, handoffId: string): boolean {
    const turnId = this.claim?.turnId;
    if (turnId === undefined) return false;
    return this.finishClaim(requestId, { state: "handed-off", turnId, handoffId });
  }

  refuse(requestId: string, reason?: string): boolean {
    const claim = this.claim;
    if (!claim || claim.requestId !== requestId) return false;
    if (claim.turnId !== undefined) this.lastRefusedSteeringTurn = claim.turnId;
    return this.finishClaim(requestId, reason === undefined ? PENDING : { state: "paused", reason });
  }

  refuseSteering(requestId: string, reason: string): void {
    const turnId = this.claim?.requestId === requestId ? this.claim.turnId : undefined;
    if (turnId === undefined) return;
    if (reason !== "too-long") this.lastRefusedSteeringTurn = turnId;
    this.finishClaim(requestId, { state: "pending", steerRefusal: reason });
  }

  settleHandoff(turnId: string, handoffId: string, consumed: boolean): ReadonlySet<string> {
    const restored = new Set<string>();
    const rows = this.rows.filter(({ delivery }) => delivery.state === "handed-off"
      && delivery.turnId === turnId && delivery.handoffId === handoffId);
    if (rows.length === 0) return restored;
    if (consumed) {
      this.consume(rows);
      return restored;
    }
    this.lastRefusedSteeringTurn = turnId;
    const now = Date.now();
    const handedOff = new Set(rows);
    this.rows = this.rows.flatMap(row => {
      if (!handedOff.has(row)) return [row];
      if (isExpired(row, now)) return [];
      restored.add(row.id);
      return [{ ...row, delivery: PENDING }];
    });
    return restored;
  }

  restoreUndeliveredHandoffs(): void {
    if (!this.rows.some(row => row.delivery.state === "handed-off")) return;
    this.rows = this.rows.map(row => row.delivery.state === "handed-off" ? { ...row, delivery: PENDING } : row);
  }

  private consume(rows: readonly ConversationInputRow[]): void {
    const ids = new Set(rows.map(row => row.id));
    this.rows = this.rows.filter(row => !ids.has(row.id));
  }

  private finishClaim(requestId: string, delivery: Delivery): boolean {
    if (this.claim?.requestId !== requestId) return false;
    this.rows = this.rows.map(row => row.delivery.state === "reserved" && row.delivery.requestId === requestId
      ? { ...row, delivery, selected: delivery.state === "handed-off" ? false : row.selected }
      : row);
    this.claim = undefined;
    return true;
  }

  private exceedsTotal(rows: readonly ConversationInputRow[], text: string): boolean {
    return rows.reduce((total, row) => total + row.text.length, text.length) > CONVERSATION_INPUT_MAX_TOTAL_CHARS;
  }

  private isEditable(row: ConversationInputRow): boolean {
    return row.delivery.state === "pending" || row.delivery.state === "paused";
  }

  private update(id: string, fn: (row: ConversationInputRow) => ConversationInputRow): boolean {
    this.prune();
    const row = this.rows.find(candidate => candidate.id === id && this.isEditable(candidate));
    if (!row) return false;
    this.rows = this.rows.map(candidate => candidate === row ? fn(row) : candidate);
    return true;
  }

  private prune(): void {
    const now = Date.now();
    if (this.rows.some(row => this.isEditable(row) && isExpired(row, now))) {
      this.rows = this.rows.filter(row => !this.isEditable(row) || !isExpired(row, now));
    }
  }
}
