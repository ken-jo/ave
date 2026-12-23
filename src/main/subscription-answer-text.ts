export interface SubscriptionAnswerEvent {
  readonly type: "text_delta" | "text_replaced" | "reasoning_delta";
  readonly text: string;
}

// The answer of one request so far: what complete records confirmed, and what partial records showed of the block that is still being written.
export class SubscriptionAnswerText {
  private confirmedText = "";
  private partialText = "";
  private partialThinking = "";

  get confirmed(): string { return this.confirmedText; }

  append(text: string): readonly SubscriptionAnswerEvent[] {
    this.partialText += text;
    return text ? [{ type: "text_delta", text }] : [];
  }

  // A complete record decides the text of its blocks. Partial text that it does not begin with was written for an answer the CLI gave up;
  // an empty text drops a block that will not be finished.
  settle(text: string): readonly SubscriptionAnswerEvent[] {
    const shown = this.partialText;
    this.partialText = "";
    this.confirmedText += text;
    if (!text.startsWith(shown)) return [{ type: "text_replaced", text: this.confirmedText }];
    return text.length > shown.length ? [{ type: "text_delta", text: text.slice(shown.length) }] : [];
  }

  appendThinking(text: string): readonly SubscriptionAnswerEvent[] {
    this.partialThinking += text;
    return text ? [{ type: "reasoning_delta", text }] : [];
  }

  // Thinking that was shown stays. A complete record adds only what the partial records did not have.
  settleThinking(text: string): readonly SubscriptionAnswerEvent[] {
    if (!text) return [];
    const shown = this.partialThinking;
    this.partialThinking = "";
    return text.startsWith(shown) && text.length > shown.length ? [{ type: "reasoning_delta", text: text.slice(shown.length) }] : [];
  }

  // A new message begins; the block that was open will not be finished.
  restart(): readonly SubscriptionAnswerEvent[] {
    this.partialThinking = "";
    return this.settle("");
  }
}
