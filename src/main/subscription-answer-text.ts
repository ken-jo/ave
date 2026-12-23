export interface SubscriptionAnswerEvent {
  readonly type: "text_delta" | "text_replaced";
  readonly text: string;
}

// The answer of one request so far: what complete records confirmed, and what partial records showed of the block that is still being written.
export class SubscriptionAnswerText {
  private confirmedText = "";
  private partialText = "";

  get confirmed(): string { return this.confirmedText; }

  append(text: string): SubscriptionAnswerEvent | null {
    this.partialText += text;
    return text ? { type: "text_delta", text } : null;
  }

  // A complete record decides the text of its blocks. Partial text that it does not begin with was written for an answer the CLI gave up;
  // an empty text drops a block that will not be finished.
  confirm(text: string): SubscriptionAnswerEvent | null {
    const shown = this.partialText;
    this.partialText = "";
    this.confirmedText += text;
    if (!text.startsWith(shown)) return { type: "text_replaced", text: this.confirmedText };
    return text.length > shown.length ? { type: "text_delta", text: text.slice(shown.length) } : null;
  }
}
