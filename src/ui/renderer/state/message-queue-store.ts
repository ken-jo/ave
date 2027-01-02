export interface MessageQueueItem {
  id: string;
  text: string;
  terminalWaiting?: true;
  /** Remains bound to this item through editing, reservation and delivery. */
  appSource?: string;
  selected: boolean;
  createdAt: number;
  expiresAt?: number;
  /** "steer" reaches the running turn at a safe point; "queue" waits for the turn to end. */
  mode?: "steer" | "queue";
  paused?: boolean;
  refusalReason?: string;
  /** Reserved by the host for the next turn while the stopped one finishes. */
  afterStop?: true;
  /** Owns a guide request awaiting acceptance; these rows remain visible but cannot be sent again. */
  handoffReservationId?: string;
  /** Keep accepted guidance visible until delivered at the next round boundary; engine acceptance alone does not mean it is
   * in the transcript. */
  handedOffAs?: string;
}

export function isQueueItemPending(item: MessageQueueItem): boolean {
  return !item.afterStop && item.handedOffAs === undefined && item.handoffReservationId === undefined;
}

export interface MessageQueueView {
  getItems(): readonly MessageQueueItem[];
  subscribe(listener: () => void): () => void;
  /** Resolves to false when the edit was refused, so the row can keep what was typed. */
  update(id: string, text: string, onStale?: () => void): Promise<boolean>;
  remove(id: string, onStale?: () => void): void;
  move(id: string, direction: -1 | 1): Promise<readonly MessageQueueItem[]>;
  toggleSelect(id: string): void;
}
