import type { VerifiedUserKeyboardIntent } from "../../shared/keyboard-intent.js";
import { t } from "../../i18n/runtime.js";
import type { TerminalPaneInput } from "./terminal-pane-input.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
import { formatQueueDisplay, formatQueueInject, queueAppSource, queueTypedAddresses, queueTypedText } from "../../shared/conversation-input-grouping.js";
import { createDlpSafeUuid } from "../../shared/dlp-safe-id.js";
import { parseFileMentionReferences } from "../../shared/file-mention-reference.js";
import { formatAppMessageEnvelope } from "../../shared/mcp-app-message-source.js";
import type { ConversationLoop } from "../../engine/conversation-loop.js";
import { llmSettingsForRoute } from "../../engine/conversation-route.js";
import { onSubscriptionRuntimeStatusChanged } from "../../main/subscription-runtime-service.js";
import type { QueueDelivery } from "../../shared/chat-origin.js";
import type { IpcDeps } from "../types.js";
import type { SendFromPage } from "../../engine/conversation-surface-runtime.js";
import { type ConversationInputClaim, ConversationInputQueue } from "../../engine/conversation-input-queue.js";
import { ConversationInputCommandSchema, type ConversationInputState } from "../../shared/conversation-input-command.js";

export function createConversationInputSteerer(
  loop: ConversationLoop,
  activeTurn: () => Promise<unknown> | null,
  sanitize: (input: string, target: "model" | "display") => string | undefined,
  reconcile: () => void,
  terminal?: TerminalPaneInput,
): (queue: ConversationInputQueue) => void {
  const turnIds = new WeakMap<Promise<unknown>, string>();
  return queue => {
    const active = activeTurn();
    if (!active || !loop.hasActiveTurn()) return;
    const turnId = turnIds.get(active) ?? createDlpSafeUuid();
    turnIds.set(active, turnId);
    let next = "all" as "all" | "one" | "none";
    while (next !== "none") {
      const single = next === "one";
      next = "none" as typeof next;
      queue.tryClaim(claim => {
        const source = queueAppSource(claim.rows);
        const input = formatQueueInject(claim.rows);
        try {
          if (parseFileMentionReferences(input).length > 0) {
            queue.refuseSteering(claim.requestId, "file-reference-unsupported");
            return true;
          }
        } catch {
          queue.refuse(claim.requestId, "file-reference-invalid");
          return true;
        }
        const text = sanitize(source === undefined ? input : formatAppMessageEnvelope(input, source), "model");
        if (text === undefined) return false;
        const display = terminal?.interrupted(claim.rows)
          ? [formatQueueDisplay(claim.rows) ?? input, t("be_conversationInput.terminalReleased")].join("\n")
          : formatQueueDisplay(claim.rows);
        const displayText = display === undefined ? undefined
          : sanitize(source === undefined ? display : formatAppMessageEnvelope(display, source), "display");
        const handoffId = claim.requestId;
        const enqueue = source === undefined && terminal?.isTyped(claim.rows)
          ? loop.queueUserGuidance.bind(loop) : loop.queueGuidanceWithDisposition.bind(loop);
        const result = enqueue(text, {
          ...(source === undefined ? { steering: true as const } : {}),
          ...(displayText === undefined ? {} : { displayText }),
          typedAddresses: queueTypedAddresses(claim.rows),
          typedText: queueTypedText(claim.rows).flatMap(typed => sanitize(typed, "display") ?? []),
          onInjected: () => {
            queue.settleHandoff(turnId, handoffId, true);
            reconcile();
          },
          onDropped: () => {
            const restored = queue.settleHandoff(turnId, handoffId, false);
            reconcile();
            if (restored.size === claim.rows.length) return "restored";
            if (restored.size === 0) return;
            const dropped = claim.rows.filter(row => !restored.has(row.id));
            return { displayText: sanitize(formatQueueDisplay(dropped) ?? dropped[0].text, "display") };
          },
        });
        if (result === "queued") {
          queue.handOff(claim.requestId, handoffId);
          terminal?.admitted(claim.rows);
          logPermissionEvent("chat_utterance_queued", { sessionId: permissionLogId(loop.getSessionId(), "session") });
        } else if (result === "too-long" && claim.rows.length > 1) {
          // Each row may fit alone.
          next = "one";
          return false;
        } else {
          queue.refuseSteering(claim.requestId, result);
          if (result === "too-long") next = "all";
        }
        return true;
      }, { turnId, single });
    }
  };
}

export interface ConversationInputAdmission {
  readonly delivery: QueueDelivery;
  readonly displayText?: string;
  readonly typedText: readonly string[];
  readonly typedAddresses: readonly string[];
  canEnter(): boolean;
  enter(): void;
}

interface ConversationInputOwner {
  terminal?: TerminalPaneInput;
  allowDraftAfterStop?: true;
  getSessionId(): string;
  isCurrent(): boolean;
  isHeld(): boolean;
  isReady(): boolean;
  isResetting?(): boolean;
  isBusy(): boolean;
  isTurnRunning(): boolean;
  send(claim: ConversationInputClaim, admission: ConversationInputAdmission, finish: (result: unknown) => void, keyboardIntent?: VerifiedUserKeyboardIntent, sendFromPage?: SendFromPage): boolean;
  stop?(): void;
  steer?(queue: ConversationInputQueue): void;
  publish(state: ConversationInputState): void;
}

/** API credential construction and subscription account status are host facts. */
export function observeQueueReadiness(loop: ConversationLoop, deps: IpcDeps, changed: () => void) {
  let route: string | undefined;
  let connected = false;
  let revision = 0;
  const activeRuntime = () => llmSettingsForRoute(deps.settingsService, loop.conversationRoute)?.activeChatRuntime;
  const probe = (): void => {
    const selection = activeRuntime();
    const request = ++revision;
    route = JSON.stringify(selection);
    connected = selection?.kind !== "subscription";
    changed();
    if (selection?.kind !== "subscription") return;
    void Promise.resolve(deps.isSubscriptionConnected?.(selection.provider)).then(result => {
      if (request !== revision) return;
      connected = result === true;
      changed();
    }, () => undefined);
  };
  const offProvider = loop.onProviderReadinessChanged?.(probe);
  const offSubscription = onSubscriptionRuntimeStatusChanged(provider => {
    const selection = activeRuntime();
    if (selection?.kind === "subscription" && selection.provider === provider) probe();
  });
  return {
    // A conversation on its own route that cannot be used still sends: the turn names what is missing, Settings would not.
    isReady: () => !loop.providerPending && (loop.conversationRoute !== undefined
      || (loop.hasProvider?.() === true && JSON.stringify(activeRuntime()) === route && connected)),
    probe,
    dispose: () => { ++revision; offProvider?.(); offSubscription(); },
  };
}

function queueRefusal(result: unknown): string | undefined {
  if (result instanceof Error) {
    switch (result.message) {
      case "session-owner-paused":
      case "session-owner-retry":
      case "session-owner-unavailable":
      case "turn-cancelled-before-start":
        return result.message;
      default:
        return "send-failed";
    }
  }
  if (typeof result === "object" && result !== null && "error" in result && typeof result.error === "string") return result.error;
  return undefined;
}

/** Tracks the queue across renderer attachments to a single live session holder. */
export class ConversationInputBinding {
  private queue = new ConversationInputQueue();
  private epoch: number;
  private intent: { ids: ReadonlySet<string>; keyboardIntent?: VerifiedUserKeyboardIntent; interrupting: boolean; afterStopId?: string; ownWindow?: () => boolean } | undefined;
  private stopRequested = false;
  private settlementStopRequested = false;
  private releaseRequested = false;
  private cleanup: (() => void)[] = [];
  private revision = 0;
  private lastState: ConversationInputState | undefined;
  private disposed = false;
  private readonly pageSenders = new Map<string, SendFromPage>();

  constructor(private readonly sessionEpoch: () => number, private readonly owner: ConversationInputOwner) {
    this.epoch = sessionEpoch();
  }

  current(): ConversationInputQueue {
    const epoch = this.sessionEpoch();
    if (epoch !== this.epoch) {
      this.queue.retire();
      this.owner.terminal?.prune();
      this.queue = new ConversationInputQueue();
      this.intent = undefined;
      this.stopRequested = false;
      this.settlementStopRequested = false;
      this.releaseRequested = false;
      this.epoch = epoch;
    }
    return this.queue;
  }

  observe(...cleanup: (() => void)[]): void {
    this.cleanup.push(...cleanup);
  }

  retire(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pageSenders.clear();
    this.queue.retire();
    this.owner.terminal?.prune();
    this.intent = undefined;
    if (this.lastState && this.owner.isCurrent()) {
      this.owner.publish({ ...this.lastState, snapshot: this.queue.snapshot(), running: false, stopping: undefined, afterStopId: undefined, held: false, revision: ++this.revision });
    }
    for (const unsubscribe of this.cleanup.splice(0)) unsubscribe();
  }

  observeOutcome(result: unknown): void {
    const queue = this.current();
    const stopped = this.stopRequested;
    const release = this.releaseRequested;
    this.stopRequested = false;
    this.releaseRequested = false;
    if (result && typeof result === "object" && "projectWorkRevoked" in result && result.projectWorkRevoked === true) {
      queue.retire();
      this.intent = undefined;
      this.settlementStopRequested = false;
      return;
    }
    const stopReason = result && typeof result === "object" && "stopReason" in result ? result.stopReason : undefined;
    // The turn has finished issuing dispositions. Any remaining handoff has no committed delivery.
    if (stopped || stopReason === "interrupted") queue.restoreUndeliveredHandoffs();
    if (!stopped && !this.intent?.interrupting
      && (result instanceof Error || (stopReason !== undefined && stopReason !== "end_turn"))) {
      this.intent = undefined;
      queue.pause();
    } else if (release && !stopped && stopReason === "end_turn") queue.resume();
  }

  waiting() {
    const { rows, paused } = this.current().snapshot();
    return { count: rows.length, held: paused };
  }

  /** A message sent from a paired page while an answer runs waits here like one typed in the window. */
  holdFromPage(text: string, send: SendFromPage): "held" | "queue-full" | undefined {
    const queue = this.current();
    if (this.disposed || !this.owner.isCurrent() || this.owner.isResetting?.()) return undefined;
    if (queue.isFull(text)) return "queue-full";
    const id = queue.add(text, "queue", undefined, false, false, [], true);
    if (!id) return undefined;
    this.pageSenders.set(id, send);
    this.reconcile();
    return "held";
  }

  releaseAfterAnswer(): void {
    this.current();
    this.releaseRequested = true;
  }

  settleDeferredStop(): void {
    const queue = this.current();
    if (!this.settlementStopRequested) return;
    this.settlementStopRequested = false;
    queue.restoreUndeliveredHandoffs();
  }

  pauseForStop(phase: "active" | "settling" = "active"): void {
    if (this.disposed) return;
    const queue = this.current();
    // A second Stop cancels a reservation even if the turn ended under an approval or goal hold.
    if (this.owner.isTurnRunning()) {
      if (phase === "active") this.stopRequested = true;
      else this.settlementStopRequested = true;
    } else if (!this.intent?.afterStopId) return;
    this.intent = undefined;
    queue.pause();
    this.publish();
  }

  private canReserve(queue: ConversationInputQueue): boolean {
    return !this.disposed && this.current() === queue && !this.settlementStopRequested && this.owner.isCurrent()
      && !this.owner.isHeld() && this.owner.isReady();
  }

  private canDispatch(queue: ConversationInputQueue): boolean {
    return this.canReserve(queue) && !this.stopRequested;
  }

  reconcile = (): void => {
    if (this.disposed) return;
    const queue = this.current();
    const busy = this.owner.isBusy();
    if (!this.canDispatch(queue)) {
      this.publish();
      return;
    }
    if (busy) {
      if (!this.intent) this.owner.steer?.(queue);
    } else {
      // Do not transfer a pending remote reservation to a different window or a revoked pairing.
      if (this.intent?.ownWindow && !this.intent.ownWindow()) {
        this.intent = undefined;
        queue.pause();
      }
      const intent = this.intent;
      const claimNext = (selected?: typeof intent) => queue.tryClaim(claim => {
        const sendFromPage = this.pageSenders.get(claim.rows[0].id);
        if (claim.rows[0].fromPage && !sendFromPage) throw new Error("A message from a paired page lost its sender");
        const displayText = formatQueueDisplay(claim.rows);
        const result = this.owner.send(claim, {
          delivery: selected ? "interrupt" : "queue",
          ...(displayText === undefined ? {} : { displayText }),
          typedText: queueTypedText(claim.rows),
          typedAddresses: queueTypedAddresses(claim.rows),
          canEnter: () => this.canDispatch(queue) && (selected?.ownWindow?.() ?? true),
          enter: () => {
            if (!queue.admit(claim.requestId)) return;
            if (selected && this.intent === selected) {
              const remaining = new Set(selected.ids);
              for (const row of claim.rows) remaining.delete(row.id);
              this.intent = remaining.size > 0 ? { ids: remaining, interrupting: false } : undefined;
            }
            this.publish();
          },
        }, receipt => {
          const refusal = queueRefusal(receipt);
          const recoverable = refusal === "queue-blocked" || refusal === "streaming-active";
          if (!queue.refuse(claim.requestId, recoverable ? undefined : refusal ?? "send-failed")) return;
          if (selected && this.intent === selected && !recoverable) {
            this.intent = undefined;
            queue.pause();
          }
          this.publish();
          // A page whose access ended is refused before its turn takes the lease, so no end of a turn sends the next message.
          if (refusal === "queue-blocked" || (sendFromPage && !recoverable)) this.reconcile();
        }, selected?.keyboardIntent, sendFromPage);
        return result;
      }, selected ?? {});
      if (!intent) claimNext();
      else if (!claimNext(intent) && !queue.snapshot().rows.some(row => intent.ids.has(row.id))) {
        this.intent = undefined;
        queue.pause();
      }
    }
    this.publish();
  };

  publish = (): ConversationInputState => {
    const snapshot = this.current().snapshot();
    this.owner.terminal?.prune(this.queue);
    for (const id of this.pageSenders.keys()) if (!snapshot.rows.some(row => row.id === id)) this.pageSenders.delete(id);
    const terminalCommand = this.owner.isCurrent() ? this.owner.terminal?.active()?.id : undefined;
    const sessionId = this.owner.getSessionId();
    const held = this.owner.isCurrent() && this.owner.isHeld();
    const running = this.owner.isCurrent() && this.owner.isTurnRunning();
    const stopping = running && this.stopRequested ? this.owner.allowDraftAfterStop : undefined;
    const afterStopId = this.intent?.afterStopId;
    const previous = this.lastState;
    if (previous && previous.stopping === stopping && previous.afterStopId === afterStopId && previous.terminalCommand === terminalCommand
      && previous.sessionId === sessionId && previous.held === held && previous.running === running && previous.snapshot.rows === snapshot.rows
      && previous.snapshot.generation === snapshot.generation && previous.snapshot.paused === snapshot.paused
      && previous.snapshot.retired === snapshot.retired) return previous;
    const state: ConversationInputState = {
      sessionId, snapshot, held, running, revision: ++this.revision,
      ...(stopping && { stopping }), ...(afterStopId && { afterStopId }), ...(terminalCommand && { terminalCommand }),
    };
    this.lastState = state;
    if (!this.disposed && this.owner.isCurrent()) this.owner.publish(state);
    return state;
  };

  /** `typed`: the person typed the command's words. A proof says so too, but it alone also lets a command stop a turn. */
  command(raw: unknown, allowAppSource: boolean, keyboardIntent?: VerifiedUserKeyboardIntent, typed = keyboardIntent !== undefined, ownWindow?: () => boolean) {
    const parsed = ConversationInputCommandSchema.safeParse(raw);
    if (!parsed.success) return { ok: false as const, error: "invalid-input" };
    const command = parsed.data;
    const queue = this.current();
    if (command.kind !== "snapshot" && (command.generation !== queue.generation || this.owner.isResetting?.())) {
      return { ok: false as const, error: "session-changed" };
    }
    if (("id" in command && this.intent?.ids.has(command.id)) || (command.kind === "clear" && this.intent)) {
      return { ok: false as const, error: command.kind === "edit" || command.kind === "remove" ? "stale-row" : "streaming-active" };
    }
    switch (command.kind) {
      case "snapshot": return { ok: true as const, ...this.publish() };
      case "add": {
        if (queue.isFull(command.text)) return { ok: false as const, error: "queue-full" };
        if (!allowAppSource && command.appSource !== undefined) return { ok: false as const, error: "invalid-input" };
        const id = this.owner.terminal
          ? this.owner.terminal.add(queue, command, keyboardIntent, typed)
          : queue.add(command.text, command.mode, command.appSource, false, typed, command.typedAddresses);
        if (!id) return { ok: false as const, error: "invalid-input" };
        break;
      }
      case "edit": {
        const error = queue.edit(command.id, command.text, typed);
        if (error) return { ok: false as const, error };
        this.owner.terminal?.edited(command.id);
        break;
      }
      case "remove":
        if (!queue.remove(command.id)) return { ok: false as const, error: "stale-row" };
        break;
      case "move": queue.move(command.id, command.direction); break;
      case "select": queue.select(command.id, command.selected); break;
      case "resume": queue.resume(); break;
      case "clear": queue.clear(); break;
      case "interrupt": {
        // An owner on a paired desktop may reserve fresh text, never interrupt with a remote gesture.
        if (!this.owner.stop || (!keyboardIntent && !(command.afterStop && ownWindow?.()))) {
          return { ok: false as const, error: "user-keyboard-required" };
        }
        if (this.intent || !this.canReserve(queue)) return { ok: false as const, error: "queue-blocked" };
        // Stop owns the old lease until persistence settles. Only a fresh, explicitly typed draft
        // may reserve the next turn. If Stop just settled, never interrupt a replacement turn.
        if (command.afterStop) {
          if (!this.owner.allowDraftAfterStop || !typed || command.ids.length !== 0 || !command.draft
            || command.draft.appSource !== undefined || command.draft.text.trimStart().startsWith("/")
            || !queue.snapshot().paused || (!this.stopRequested && this.owner.isTurnRunning())) {
            return { ok: false as const, error: "queue-blocked" };
          }
        } else if (this.stopRequested) return { ok: false as const, error: "queue-blocked" };
        const ids = new Set(command.ids);
        let afterStopId: string | undefined;
        if (command.draft !== undefined) {
          if (queue.isFull(command.draft.text)) return { ok: false as const, error: "queue-full" };
          if (!allowAppSource && command.draft.appSource !== undefined) return { ok: false as const, error: "invalid-input" };
          const id = queue.add(command.draft.text, "queue", command.draft.appSource, false, typed, command.draft.typedAddresses);
          if (!id) return { ok: false as const, error: "invalid-input" };
          ids.add(id);
          if (command.afterStop) afterStopId = id;
        }
        if (ids.size === 0 || !queue.snapshot().rows.some(row => ids.has(row.id)
          && (row.delivery.state === "pending" || row.delivery.state === "paused"))) {
          return { ok: false as const, error: "invalid-input" };
        }
        const interrupting = !command.afterStop && this.owner.isBusy();
        this.intent = { ids, keyboardIntent, interrupting, afterStopId, ownWindow };
        if (interrupting) this.owner.stop();
        break;
      }
    }
    this.reconcile();
    return { ok: true as const, ...this.publish() };
  }
}
