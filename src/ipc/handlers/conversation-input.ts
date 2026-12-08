import type { ConversationLoop } from "../../engine/conversation-loop.js";
import { onSubscriptionRuntimeStatusChanged } from "../../main/subscription-runtime-service.js";
import type { IpcDeps } from "../types.js";
import { type ConversationInputClaim, ConversationInputQueue } from "../../engine/conversation-input-queue.js";
import { ConversationInputCommandSchema, type ConversationInputState } from "../../shared/conversation-input-command.js";

interface ConversationInputOwner {
  isCurrent(): boolean;
  isHeld(): boolean;
  isReady(): boolean;
  isBusy(): boolean;
  send(claim: ConversationInputClaim, admission: { canEnter(): boolean; enter(): void }, finish: (result: unknown) => void, keyboard: boolean): boolean;
  stop?(): void;
  steer?(queue: ConversationInputQueue): void;
  publish(state: ConversationInputState): void;
}

/** API credential construction and subscription account status are host facts. */
export function observeQueueReadiness(loop: ConversationLoop, deps: IpcDeps, changed: () => void) {
  let route: string | undefined;
  let connected = false;
  let revision = 0;
  const probe = (): void => {
    const selection = deps.settingsService.get("llm")?.activeChatRuntime;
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
    const selection = deps.settingsService.get("llm")?.activeChatRuntime;
    if (selection?.kind === "subscription" && selection.provider === provider) probe();
  });
  return {
    isReady: () => !loop.providerPending && loop.hasProvider?.() === true
      && JSON.stringify(deps.settingsService.get("llm")?.activeChatRuntime) === route && connected,
    probe,
    dispose: () => { ++revision; offProvider?.(); offSubscription(); },
  };
}

function queueRefusal(result: unknown): string | undefined {
  if (result instanceof Error) return "send-failed";
  if (typeof result === "object" && result !== null && "error" in result && typeof result.error === "string") return result.error;
  return undefined;
}

/** Tracks the queue across renderer attachments to a single live session holder. */
export class ConversationInputBinding {
  private queue = new ConversationInputQueue();
  private epoch: number;
  private intent: { ids: ReadonlySet<string>; keyboard: boolean; interrupting: boolean } | undefined;
  private cleanup: (() => void)[] = [];
  private revision = 0;
  private lastState: ConversationInputState | undefined;
  private disposed = false;

  constructor(private readonly sessionEpoch: () => number, private readonly owner: ConversationInputOwner) {
    this.epoch = sessionEpoch();
  }

  current(): ConversationInputQueue {
    const epoch = this.sessionEpoch();
    if (epoch !== this.epoch) {
      this.queue.retire();
      this.queue = new ConversationInputQueue();
      this.intent = undefined;
      this.epoch = epoch;
    }
    return this.queue;
  }

  observe(...cleanup: (() => void)[]): void {
    this.cleanup.push(...cleanup);
  }

  retire(): void {
    this.disposed = true;
    this.queue.retire();
    this.intent = undefined;
    for (const unsubscribe of this.cleanup.splice(0)) unsubscribe();
  }

  observeOutcome(result: unknown): void {
    const queue = this.current();
    if (result && typeof result === "object" && "projectWorkRevoked" in result && result.projectWorkRevoked === true) {
      queue.retire();
    } else if (!this.intent?.interrupting && (result instanceof Error || (result && typeof result === "object"
      && "stopReason" in result && result.stopReason !== undefined && result.stopReason !== "end_turn"))) {
      this.intent = undefined;
      queue.pause();
    }
  }

  private canDispatch(queue: ConversationInputQueue): boolean {
    return !this.disposed && this.current() === queue && this.owner.isCurrent()
      && !this.owner.isHeld() && this.owner.isReady();
  }

  reconcile = (): void => {
    if (this.disposed) return;
    const queue = this.current();
    const busy = this.owner.isBusy();
    if (!this.canDispatch(queue)) {
      if (!busy && this.intent?.interrupting) this.intent = undefined;
    } else if (busy) {
      if (!this.intent) this.owner.steer?.(queue);
    } else {
      const intent = this.intent;
      const claimNext = (selected?: typeof intent) => queue.tryClaim(claim => {
        const result = this.owner.send(claim, {
          canEnter: () => this.canDispatch(queue),
          enter: () => {
            if (queue.admit(claim.requestId)) this.publish();
          },
        }, receipt => {
          const refusal = queueRefusal(receipt);
          const returned = queue.refuse(claim.requestId, refusal === "queue-blocked" || refusal === "streaming-active"
            ? undefined : refusal ?? "send-failed");
          if (returned && selected) this.intent = undefined;
          this.publish();
        }, selected?.keyboard ?? false);
        if (result && selected) {
          const remaining = new Set(selected.ids);
          for (const row of claim.rows) remaining.delete(row.id);
          this.intent = remaining.size > 0 ? { ids: remaining, keyboard: false, interrupting: false } : undefined;
        }
        return result;
      }, selected ?? {});
      if (!intent) claimNext();
      else if (!claimNext(intent) && !queue.snapshot().rows.some(row => intent.ids.has(row.id))) {
        this.intent = undefined;
        claimNext();
      }
    }
    this.publish();
  };

  publish = (): ConversationInputState => {
    const snapshot = this.current().snapshot();
    const held = this.owner.isCurrent() && this.owner.isHeld();
    const previous = this.lastState;
    if (previous && previous.held === held && previous.snapshot.rows === snapshot.rows
      && previous.snapshot.generation === snapshot.generation && previous.snapshot.paused === snapshot.paused
      && previous.snapshot.retired === snapshot.retired) return previous;
    const state = { snapshot, held, revision: ++this.revision };
    this.lastState = state;
    if (!this.disposed && this.owner.isCurrent()) this.owner.publish(state);
    return state;
  };

  command(raw: unknown, allowSteering: boolean, keyboard = false) {
    const parsed = ConversationInputCommandSchema.safeParse(raw);
    if (!parsed.success) return { ok: false as const, error: "invalid-input" };
    const command = parsed.data;
    const queue = this.current();
    if (command.kind !== "snapshot" && command.generation !== queue.generation) {
      return { ok: false as const, error: "session-changed" };
    }
    if (("id" in command && this.intent?.ids.has(command.id)) || (command.kind === "clear" && this.intent)) {
      return { ok: false as const, error: "streaming-active" };
    }
    switch (command.kind) {
      case "snapshot": return { ok: true as const, ...this.publish() };
      case "add": {
        if ((!allowSteering && (command.mode === "steer" || command.appSource !== undefined))
          || queue.add(command.text, command.mode, command.appSource) === undefined) {
          return { ok: false as const, error: "invalid-input" };
        }
        break;
      }
      case "edit": queue.edit(command.id, command.text); break;
      case "remove": queue.remove(command.id); break;
      case "move": queue.move(command.id, command.direction); break;
      case "select": queue.select(command.id, command.selected); break;
      case "resume": queue.resume(); break;
      case "clear": queue.clear(); break;
      case "interrupt": {
        if (!keyboard || !this.owner.stop) return { ok: false as const, error: "user-keyboard-required" };
        if (this.intent || !this.canDispatch(queue)) return { ok: false as const, error: "queue-blocked" };
        const ids = new Set(command.ids);
        if (command.draft !== undefined) {
          if (!allowSteering && command.draft.appSource !== undefined) return { ok: false as const, error: "invalid-input" };
          const id = queue.add(command.draft.text, "queue", command.draft.appSource);
          if (!id) return { ok: false as const, error: "invalid-input" };
          ids.add(id);
        }
        if (ids.size === 0 || !queue.snapshot().rows.some(row => ids.has(row.id)
          && (row.delivery.state === "pending" || row.delivery.state === "paused"))) {
          return { ok: false as const, error: "invalid-input" };
        }
        this.intent = { ids, keyboard, interrupting: this.owner.isBusy() };
        queue.resume();
        if (this.owner.isBusy()) this.owner.stop();
        break;
      }
    }
    this.reconcile();
    return { ok: true as const, ...this.publish() };
  }
}
