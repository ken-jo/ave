import type { StreamEvent } from "../engine/llm/types.js";
import { SubscriptionAnswerText, type SubscriptionAnswerEvent } from "./subscription-answer-text.js";
import { type CallRefusal, SubscriptionCallRound, type SubscriptionCallRoundOptions } from "./subscription-call-round.js";
import type { SubscriptionEventQueue } from "./subscription-event-queue.js";
import type { SubscriptionHostToolCall } from "./subscription-tool-bridge.js";

/**
 * The one owner of an answer on every sign-in route: its text and its calls begin, end and are given up together. A route only says which of its
 * records means what. Each step returns what the reader of the turn must see.
 */
export class SubscriptionAnswer {
  private readonly text = new SubscriptionAnswerText();
  private readonly round: SubscriptionCallRound | undefined;

  /** Without `calls` the turn offers no tools to anybody. */
  constructor(private readonly calls?: SubscriptionCallRoundOptions) {
    this.round = calls && new SubscriptionCallRound(calls);
  }

  /** The calls are on their way to the engine; nothing of this answer follows. */
  get closed(): boolean { return this.round?.closed ?? false; }
  get holding(): boolean { return this.round?.holding ?? false; }
  get handedOver(): boolean { return this.round?.handedOver ?? false; }
  get hasText(): boolean { return this.text.confirmed !== ""; }

  /** The program begins an answer. What was still open belongs to a try that it gave up. */
  begin(): readonly SubscriptionAnswerEvent[] { return this.giveUp(); }

  /** The program will not finish this try: its open text goes, and none of its calls runs. Finished text stays, as the program keeps it. */
  giveUp(): readonly SubscriptionAnswerEvent[] {
    if (this.round && !this.round.open) return [];
    this.round?.restart();
    return this.text.restart();
  }

  /** The answer is complete. None of the calls of a cut answer runs. */
  complete(cut = false): void { this.round?.end(cut); }

  append(text: string): readonly SubscriptionAnswerEvent[] { return this.shown(this.text.append(text)); }
  finishText(text: string): readonly SubscriptionAnswerEvent[] { return this.shown(this.text.settle(text)); }
  appendThinking(text: string): readonly SubscriptionAnswerEvent[] { return this.shown(this.text.appendThinking(text)); }
  finishThinking(text: string): readonly SubscriptionAnswerEvent[] { return this.shown(this.text.settleThinking(text)); }

  /** The program's stream names a call of this answer. */
  call(id: string, name: string, refusal?: CallRefusal): void { this.round?.announce(id, name, refusal); }

  /** The program noted a result for this call. */
  answered(id: string): readonly SubscriptionAnswerEvent[] {
    if (this.calls?.resultsFollowTheEnd && this.round?.open) return this.giveUp();
    this.round?.settle(id);
    return [];
  }

  /** A call reached the bridge. */
  hold(call: SubscriptionHostToolCall): Promise<never> {
    if (!this.round) throw new Error("subscription-host-tool-unavailable");
    return this.round.hold(call);
  }

  /** Any other sign of the program. */
  seen(): void { this.round?.seen(); }

  /** What is here is handed over, though the program cannot say that its answer is complete. */
  completeUnsaid(): void { this.round?.endUnsaid(); }

  /** The program ended by itself. True when a complete answer still hands over its calls. */
  programEnded(): boolean { return this.round?.finishWaiting() ?? false; }

  stop(): void { this.round?.stop(); }

  /** The events of a turn. When it fails, the calls that waited and did not run are named first, unless `stopped` says that nothing may follow. */
  async *read(queue: SubscriptionEventQueue, stopped: () => boolean): AsyncIterable<StreamEvent> {
    const dropped = () => stopped() ? [] : this.round?.drop() ?? [];
    try {
      for await (const event of queue) {
        if (event.type === "error") yield* dropped();
        yield event;
      }
    } catch (error) {
      yield* dropped();
      throw error;
    }
  }

  private shown(events: readonly SubscriptionAnswerEvent[]): readonly SubscriptionAnswerEvent[] {
    this.round?.seen();
    return this.closed ? [] : events;
  }
}
