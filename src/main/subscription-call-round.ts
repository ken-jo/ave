// The calls of one answer on every sign-in route. The bridge proves each call; what the program's own stream says only orders the calls, names the
// missing ones and tells when the answer is complete. Silence never says that: a model can write one long call for minutes. Order, permission and limits belong to the engine, which gets all calls in one step.
import { randomUUID } from "node:crypto";
import type { InvalidToolCallInput, StreamEvent } from "../engine/llm/types.js";
import { createLogger } from "../lib/logger.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import type { SubscriptionHostToolCall } from "./subscription-tool-bridge.js";

/** Only for a program that starts its calls after the whole answer and does not say so. The model is told that calls may be missing. */
export const CALL_QUIET_MS = 250;
/** Without any sign for this long the program counts as dead: the turn fails and none of the calls runs. */
export const CALL_SILENCE_LIMIT_MS = TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs;
/** A program whose connection broke may wait for its calls before it asks again, and say nothing. After this time without a sign it gets a reply. */
export const CALL_REPLY_MS = 120_000;
/** The answer is complete, but an announced call has not reached the bridge. */
const MISSING_CALL_MS = 1_000;
const PROGRAM_STOP_MS = 500;
const MAX_REFUSED_INPUT_CHARS = 200;
const MAX_HELD_CALLS = 64;
const MAX_HELD_BYTES = 4 * 1024 * 1024;

const log = createLogger("subscription-calls");

export type CallRefusal = Omit<InvalidToolCallInput, "reason"> & { readonly reason: "unknown-tool" | "non-object" | "not-run" };
const NOT_RUN: CallRefusal = { raw: "", rawChars: 0, reason: "not-run" };

interface Announcement {
  readonly name: string;
  readonly refusal?: CallRefusal;
  /** The program answered this call itself, so it will not reach the bridge. */
  settled?: boolean;
}

export interface SubscriptionCallRoundOptions {
  /** Takes the calls and the end of the turn in one step. Not asked again afterwards. `mayMiss`: nobody said that these are all calls. */
  readonly deliver: (calls: readonly StreamEvent[], mayMiss: boolean) => void;
  readonly stopProgram: () => void | Promise<void>;
  /** Nothing can be handed over: the turn was stopped or failed, or none of the calls belongs to this answer. Ends the turn, if it has not ended. */
  readonly fail: () => void;
  /** The turn was stopped or failed. */
  readonly blocked: () => boolean;
  /** Only calls that the program also announced may run. */
  readonly announcedOnly?: () => boolean;
  /** The program starts its calls only after the whole answer, so a quiet time ends the round. */
  readonly endsByQuiet?: boolean;
  /** The program notes the results of its calls only after the answer ended or broke off. A result before the end means that it broke off. */
  readonly resultsFollowTheEnd?: boolean;
  /** The program answers a call to an unknown tool itself. An answer with no other call does not end the turn. */
  readonly answersUnknownTools?: boolean;
}

function logRefused(calls: readonly SubscriptionHostToolCall[], why: string): void {
  log.warn({ tools: calls.map(({ name }) => name) }, `tool call refused: reached the bridge ${why}`);
}

/** The calls of an answer. Only `SubscriptionAnswer` uses it, so that calls and text share one fate. */
export class SubscriptionCallRound {
  private readonly announced = new Map<string, Announcement>();
  private readonly held: SubscriptionHostToolCall[] = [];
  private readonly rejections: ((error: Error) => void)[] = [];
  private heldBytes = 0;
  /** So many of the held calls, from the first on, got a reply. The program may have asked again since. */
  private repliedCalls = 0;
  private phase: "open" | "complete" | "closing" | "done" = "open";
  handedOver = false;
  private timer: NodeJS.Timeout | undefined;
  private scheduled: NodeJS.Immediate | undefined;

  constructor(private readonly options: SubscriptionCallRoundOptions) {}

  /** The answer is not complete yet. */
  get open(): boolean { return this.phase === "open"; }

  /** The calls are on their way to the engine; nothing of this answer follows. */
  get closed(): boolean { return this.phase === "closing" || this.phase === "done"; }

  /** A call waits here that has not been handed over. */
  get holding(): boolean { return !this.closed && this.held.length > 0; }

  /** From the program's stream, in the order of the answer. It never makes a call run. */
  announce(id: string, name: string, refusal?: CallRefusal): void {
    if (this.closed || this.announced.has(id)) return;
    this.passOver();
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

  /** The program starts the answer again. The calls of the broken try do not run; the program may wait for their answer. */
  restart(): void {
    if (this.phase !== "open") return;
    clearTimeout(this.timer);
    this.announced.clear();
    this.held.length = 0;
    this.heldBytes = 0;
    this.reply();
    this.repliedCalls = 0;
  }

  /** The answer is complete. A cut answer may hold half a call that looks whole, so none of its calls runs. */
  end(cut = false): void {
    if (this.phase !== "open" || this.announced.size + this.held.length === 0) return;
    if (this.options.answersUnknownTools && this.held.length === 0 && [...this.announced.values()].every(({ refusal }) => refusal)) {
      this.announced.clear();
      return;
    }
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
    if (this.options.endsByQuiet) this.timer = setTimeout(() => this.endUnsaid(), CALL_QUIET_MS);
    // The calls stay here. A program that still writes uses the reply only after the end of its answer, and then the turn ends.
    else if (this.options.resultsFollowTheEnd && this.rejections.length > 0) this.timer = setTimeout(() => { this.reply(); this.repliedCalls = this.held.length; this.seen(); }, CALL_REPLY_MS);
    else this.timer = setTimeout(() => { this.stop(); this.options.fail(); }, CALL_SILENCE_LIMIT_MS);
  }

  /** What is here is handed over, though the program did not say that its answer is complete. */
  endUnsaid(): void {
    void this.closeUnannounced();
  }

  /** The turn failed: the calls that waited for it, named as not run. */
  drop(): StreamEvent[] {
    if (this.handedOver) return [];
    this.stop();
    this.announced.clear();
    return this.held.splice(0).map(({ id, name }) => ({ type: "tool_call", id, name, input: {}, invalidInput: NOT_RUN }));
  }

  /** From the bridge. The call stays open: an answer would let the program send another model request before it ends. */
  hold(call: SubscriptionHostToolCall): Promise<never> {
    if (this.options.blocked()) throw new Error("subscription-host-tool-unavailable");
    if (this.phase === "done") {
      logRefused([call], "after the end of the answer");
      throw new Error("subscription-host-tool-unavailable");
    }
    if (call.programCallId !== undefined && this.held.some(({ programCallId }) => programCallId === call.programCallId)) {
      logRefused([call], "a second time");
      throw new Error("subscription-host-tool-repeated");
    }
    const bytes = Buffer.byteLength(JSON.stringify(call.input), "utf8");
    const fits = this.held.length < MAX_HELD_CALLS && this.heldBytes + bytes <= MAX_HELD_BYTES;
    if (!fits && this.held.length >= 2 * MAX_HELD_CALLS) throw new Error("subscription-host-tool-unavailable");
    this.passOver();
    // A call after the hand-over began, or one too many, is named to the model and does not run.
    const runs = fits && this.phase !== "closing";
    this.held.push(runs ? call : { ...call, input: {}, invalidInput: NOT_RUN });
    if (runs) this.heldBytes += bytes;
    if (this.phase === "closing") throw new Error("subscription-host-tool-unavailable");
    const reply = new Promise<never>((_resolve, reject) => { this.rejections.push(reject); });
    this.seen();
    this.check();
    return reply;
  }

  stop(): void {
    this.phase = "done";
    clearTimeout(this.timer);
    if (this.scheduled) clearImmediate(this.scheduled);
  }

  /** Tells the program that the calls it waits for did not run. */
  private reply(): void {
    for (const reject of this.rejections.splice(0)) reject(new Error("subscription-host-tool-unavailable"));
  }

  /** A new call after a reply may belong to a new try. So that two tries never both run, the calls with a reply are only named. */
  private passOver(): void {
    for (let index = 0; index < this.repliedCalls; index++) this.held[index] = { ...this.held[index] as SubscriptionHostToolCall, input: {}, invalidInput: NOT_RUN };
    this.repliedCalls = 0;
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
    if (this.phase !== "open" || this.held.length === 0) return;
    this.phase = "closing";
    clearTimeout(this.timer);
    let limit: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.resolve().then(() => this.options.stopProgram()).catch(() => undefined),
      new Promise<void>((resolve) => { limit = setTimeout(resolve, PROGRAM_STOP_MS); }),
    ]);
    clearTimeout(limit);
    this.handOver(true);
  }

  private handOver(mayMiss = false): void {
    if (this.phase === "done") return;
    const { events, foreign } = this.match();
    this.stop();
    if (foreign.length > 0) logRefused(foreign, "without being part of the answer");
    this.handedOver = !this.options.blocked() && events.length > 0;
    if (this.handedOver) this.options.deliver(events, mayMiss);
    else this.options.fail();
  }

  private match(): { events: StreamEvent[]; missing: boolean; foreign: SubscriptionHostToolCall[] } {
    const open = [...this.held];
    const events: StreamEvent[] = [];
    let missing = false;
    const add = (name: string, call?: SubscriptionHostToolCall, refusal?: CallRefusal) => {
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
    if (!this.options.announcedOnly?.()) for (const call of open.splice(0)) add(call.name, call);
    return { events, missing, foreign: open };
  }
}
