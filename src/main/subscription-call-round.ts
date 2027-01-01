// The calls of one answer on every sign-in route. The bridge proves each call; what the program's own stream says only orders the calls, names the
// missing ones and tells when the answer is complete. Order, permission and limits belong to the engine, which gets all calls in one step.
import { randomUUID } from "node:crypto";
import type { InvalidToolCallInput, StreamEvent } from "../engine/llm/types.js";
import type { SubscriptionHostToolCall } from "./subscription-tool-bridge.js";

/** Wait after the last sign of life, where the program does not say that its answer is complete. */
export const CALL_QUIET_MS = 250;
/** The same where the program is known to say so. Long arguments are written without any sign, so this only ends a wait for a signal that is gone. */
const PROMISED_END_MS = 30_000;
/** The answer is complete, but an announced call has not reached the bridge. */
const MISSING_CALL_MS = 1_000;
const PROGRAM_STOP_MS = 500;
const MAX_REFUSED_INPUT_CHARS = 200;
const MAX_HELD_CALLS = 64;
const MAX_HELD_BYTES = 4 * 1024 * 1024;

type Refusal = Omit<InvalidToolCallInput, "reason"> & { readonly reason: "unknown-tool" | "non-object" | "not-run" };
const NOT_RUN: Refusal = { raw: "", rawChars: 0, reason: "not-run" };

interface Announcement {
  readonly name: string;
  readonly refusal?: Refusal;
  /** The program answered this call itself, so it will not reach the bridge. */
  settled?: boolean;
}

export interface SubscriptionCallRoundOptions {
  /** Takes the calls and the end of the turn in one step. Not asked again afterwards. */
  readonly deliver: (calls: readonly StreamEvent[]) => void;
  readonly stopProgram: () => void | Promise<void>;
  /** Nothing can be handed over: the turn was stopped or failed, or none of the calls belongs to this answer. Ends the turn, if it has not ended. */
  readonly fail: () => void;
  /** The turn was stopped or failed. */
  readonly blocked: () => boolean;
  /** Only calls that the program also announced may run. */
  readonly announcedOnly?: boolean;
  /** The program has shown in this turn that it will say when the answer is complete. */
  readonly endPromised?: () => boolean;
  readonly onPromiseBroken?: () => void;
}

export class SubscriptionCallRound {
  private readonly announced = new Map<string, Announcement>();
  private readonly held: SubscriptionHostToolCall[] = [];
  private heldBytes = 0;
  private phase: "open" | "complete" | "closing" | "done" = "open";
  private timer: NodeJS.Timeout | undefined;
  private scheduled: NodeJS.Immediate | undefined;

  constructor(private readonly options: SubscriptionCallRoundOptions) {}

  /** The calls are on their way to the engine; nothing of this answer follows. */
  get closed(): boolean { return this.phase === "closing" || this.phase === "done"; }

  /** A call waits here that has not been handed over. */
  get holding(): boolean { return !this.closed && this.held.length > 0; }

  /** From the program's stream, in the order of the answer. It never makes a call run. */
  announce(id: string, name: string, refusal?: Refusal): void {
    if (this.closed || this.announced.has(id)) return;
    // A wrong name goes into the history, which other providers read too; they take only these characters.
    const shown = refusal ? name.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 64) || "unknown" : name;
    this.announced.set(id, { name: shown, ...(refusal ? { refusal: { ...refusal, raw: refusal.raw.slice(0, MAX_REFUSED_INPUT_CHARS) } } : {}) });
    this.seen();
  }

  /** The program has its own answer for this call. */
  settle(id: string): void {
    const call = this.announced.get(id);
    if (!call) return;
    call.settled = true;
    this.check();
  }

  /** The program starts the answer again. Calls that already arrived stay open; they count only when they are announced again. */
  restart(): void {
    if (this.phase === "open") this.announced.clear();
  }

  /** The answer is complete. A cut answer may hold half a call that looks whole, so none of its calls runs. */
  end(cut = false): void {
    if (this.phase !== "open" || this.announced.size + this.held.length === 0) return;
    if (cut) this.held.length = 0;
    this.phase = "complete";
    clearTimeout(this.timer);
    if (cut) { this.schedule(); return; }
    this.timer = setTimeout(() => this.schedule(), MISSING_CALL_MS);
    this.check();
  }

  /** The program ended by itself: nothing more will arrive. False when no complete answer waits here. */
  finishWaiting(): boolean {
    this.schedule();
    return this.phase === "complete";
  }

  /** Any sign of the program in this answer: more may come. */
  seen(): void {
    if (this.phase !== "open" || this.held.length === 0) return;
    clearTimeout(this.timer);
    const promised = this.options.endPromised?.() === true;
    this.timer = setTimeout(() => {
      if (promised) this.options.onPromiseBroken?.();
      void this.closeUnannounced();
    }, promised ? PROMISED_END_MS : CALL_QUIET_MS);
  }

  /** From the bridge. The call stays open: an answer would let the program send another model request before it ends. */
  hold(call: SubscriptionHostToolCall): Promise<never> {
    if (this.phase === "done" || this.options.blocked()) throw new Error("subscription-host-tool-unavailable");
    if (call.programCallId !== undefined && this.held.some(({ programCallId }) => programCallId === call.programCallId)) {
      throw new Error("subscription-host-tool-repeated");
    }
    const bytes = Buffer.byteLength(JSON.stringify(call.input), "utf8");
    const fits = this.held.length < MAX_HELD_CALLS && this.heldBytes + bytes <= MAX_HELD_BYTES;
    if (!fits && this.held.length >= 2 * MAX_HELD_CALLS) throw new Error("subscription-host-tool-unavailable");
    // A call after the hand-over began, or one too many, is named to the model and does not run.
    const runs = fits && this.phase !== "closing";
    this.held.push(runs ? call : { ...call, input: {}, invalidInput: NOT_RUN });
    if (runs) this.heldBytes += bytes;
    if (this.phase === "closing") throw new Error("subscription-host-tool-unavailable");
    this.seen();
    this.check();
    return new Promise<never>(() => undefined);
  }

  stop(): void {
    this.phase = "done";
    clearTimeout(this.timer);
    if (this.scheduled) clearImmediate(this.scheduled);
  }

  private check(): void {
    if (this.phase !== "complete" || this.scheduled) return;
    const { missing } = this.match();
    if (!missing) this.schedule();
  }

  private schedule(): void {
    if (this.phase !== "complete" || this.scheduled) return;
    clearTimeout(this.timer);
    this.scheduled = setImmediate(() => {
      this.handOver();
      void Promise.resolve().then(() => this.options.stopProgram()).catch(() => undefined);
    });
  }

  /** Without a known end, a further call can still arrive while the program stops. It is waited for, so that it is named. */
  private async closeUnannounced(): Promise<void> {
    if (this.phase !== "open") return;
    this.phase = "closing";
    let limit: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.resolve().then(() => this.options.stopProgram()).catch(() => undefined),
      new Promise<void>((resolve) => { limit = setTimeout(resolve, PROGRAM_STOP_MS); }),
    ]);
    clearTimeout(limit);
    this.handOver();
  }

  private handOver(): void {
    if (this.phase === "done") return;
    const { events } = this.match();
    this.stop();
    if (this.options.blocked() || events.length === 0) this.options.fail();
    else this.options.deliver(events);
  }

  private match(): { events: StreamEvent[]; missing: boolean } {
    const open = [...this.held];
    const events: StreamEvent[] = [];
    let missing = false;
    const add = (name: string, call?: SubscriptionHostToolCall, refusal?: Refusal) => {
      const invalidInput = refusal ?? call?.invalidInput;
      events.push({
        type: "tool_call", id: call?.id ?? `subscription_${randomUUID()}`, name,
        input: call && !invalidInput ? call.input : {}, ...(invalidInput ? { invalidInput } : {}),
      });
    };
    for (const [id, { name, refusal, settled }] of this.announced) {
      if (refusal) { add(name, undefined, refusal); continue; }
      const own = open.filter((call) => call.name === name);
      // Not every program passes the id of its call on to the bridge.
      const match = own.find(({ programCallId }) => programCallId === id) ?? own.find(({ programCallId }) => programCallId === undefined);
      const index = match ? open.indexOf(match) : -1;
      const call = index < 0 ? undefined : open.splice(index, 1)[0];
      if (!call && !settled) missing = true;
      add(name, call, call ? undefined : NOT_RUN);
    }
    if (!this.options.announcedOnly) for (const call of open) add(call.name, call);
    return { events, missing };
  }
}
