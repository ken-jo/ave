import { NOT_TYPED, ownAddressesIn, pasteCounts } from "../../../shared/typed-own-address.js";

const TYPED = "1";
const OTHER = "0";
const REMEMBERED_MAX = 20;
/** Drafts with a typed address that left a composer, by their conversation and exact text: a refused send, a parked draft and a recalled message come back whole. */
const remembered = new Map<string, string>();

/**
 * Which characters of a composer's draft the user typed there. A suggestion, a prefilled draft, a marker and a paste are not typed.
 * Input events tell typing apart; whatever else changes the text counts as not typed.
 */
export class TypedDraft {
  private conversation = "";
  private text = "";
  /** One mark for each character of `text`. */
  private marks = "";

  /** The text changed by an input event of the field. `replaced` is the selection that a paste took the place of. */
  input(conversation: string, before: string, after: string, inputType: string | undefined, replaced?: { start: number; end: number }): void {
    this.enter(conversation);
    this.adopt(before);
    if (inputType === undefined || inputType.startsWith("history")) this.adopt(after);
    else if (/^delete|^insert(?:Text|CompositionText|FromComposition|LineBreak|Paragraph)$/.test(inputType)) this.change(after, () => TYPED);
    else this.change(after, (added) => inputType === "insertFromPaste" && pasteCounts(added) ? TYPED : OTHER, replaced);
  }

  /** The addresses of this computer in the draft that were typed as a whole. */
  addresses(conversation: string, text: string): string[] {
    this.enter(conversation);
    this.adopt(text);
    return this.remember();
  }

  /** The composer shows this conversation now. A chat that had no id yet keeps its draft when it gets one. */
  private enter(conversation: string): void {
    if (conversation === this.conversation) return;
    this.remember();
    if (this.conversation !== "") this.text = this.marks = "";
    this.conversation = conversation;
  }

  /** The text is this now, whoever set it. */
  private adopt(text: string): void {
    if (text === this.text) return;
    this.remember();
    const known = remembered.get(this.key(text));
    if (known === undefined) {
      this.change(text, () => OTHER, "app");
      return;
    }
    this.text = text;
    this.marks = known;
  }

  private change(next: string, mark: (added: string) => string, replaced?: "app" | { start: number; end: number }): void {
    const { text, marks } = this;
    const shorter = Math.min(text.length, next.length);
    let start = 0;
    while (start < shorter && text[start] === next[start]) start++;
    let end = 0;
    while (end < shorter - start && text[text.length - 1 - end] === next[next.length - 1 - end]) end++;
    // Text set by the app keeps marks only where it adds to the draft or cuts from it.
    if (replaced === "app" && start + end < shorter) start = end = 0;
    // What a paste took the place of is gone, also where both texts are alike.
    if (typeof replaced === "object") {
      start = Math.min(start, replaced.start);
      end = Math.min(end, text.length - replaced.end);
    }
    const added = next.slice(start, next.length - end);
    this.marks = marks.slice(0, start) + mark(added).repeat(added.length) + marks.slice(marks.length - end);
    this.text = next;
  }

  private key(text: string): string {
    return `${this.conversation}\n${text}`;
  }

  private remember(): string[] {
    if (!this.marks.includes(TYPED)) return [];
    let written = "";
    let from = 0;
    for (const { 0: run, index } of this.marks.matchAll(/0+/g)) {
      written += this.text.slice(from, index) + NOT_TYPED;
      from = index + run.length;
    }
    const addresses = ownAddressesIn(written + this.text.slice(from));
    if (addresses.length > 0 && this.conversation !== "") {
      remembered.delete(this.key(this.text));
      remembered.set(this.key(this.text), this.marks);
      if (remembered.size > REMEMBERED_MAX) remembered.delete(remembered.keys().next().value ?? "");
    }
    return addresses;
  }
}
