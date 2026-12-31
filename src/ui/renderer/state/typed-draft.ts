import { NOT_TYPED, ownAddressesIn, pasteCounts } from "../../../shared/typed-own-address.js";

const TYPED = "1";
const OTHER = "0";
const REMEMBERED_MAX = 20;
/** Drafts with a typed address that left a composer, by their exact text: a refused send, a parked draft and a recalled message come back whole. */
const remembered = new Map<string, string>();

/**
 * Which characters of a composer's draft the user typed there. A suggestion, a prefilled draft, a marker and a paste are not typed.
 * Input events tell typing apart; whatever else changes the text counts as not typed.
 */
export class TypedDraft {
  private text = "";
  /** One mark for each character of `text`. */
  private marks = "";

  /** The text changed by an input event of the field. */
  input(before: string, after: string, inputType: string | undefined): void {
    this.adopt(before);
    if (inputType === undefined || inputType.startsWith("history")) this.adopt(after);
    else if (/^delete|^insert(?:Text|CompositionText|FromComposition|LineBreak|Paragraph)$/.test(inputType)) this.change(after, () => TYPED);
    else this.change(after, (added) => inputType === "insertFromPaste" && pasteCounts(added) ? TYPED : OTHER);
  }

  /** The addresses of this computer in the draft that were typed as a whole. */
  addresses(text: string): string[] {
    this.adopt(text);
    return this.remember();
  }

  /** The text is this now, whoever set it. */
  private adopt(text: string): void {
    if (text === this.text) return;
    this.remember();
    const known = remembered.get(text);
    if (known === undefined) {
      this.change(text, () => OTHER, true);
      return;
    }
    this.text = text;
    this.marks = known;
  }

  private change(next: string, mark: (added: string) => string, replaced = false): void {
    const { text, marks } = this;
    const shorter = Math.min(text.length, next.length);
    let start = 0;
    while (start < shorter && text[start] === next[start]) start++;
    let end = 0;
    while (end < shorter - start && text[text.length - 1 - end] === next[next.length - 1 - end]) end++;
    // Text set by the app keeps marks only where it adds to the draft or cuts from it.
    if (replaced && start + end < shorter) start = end = 0;
    const added = next.slice(start, next.length - end);
    this.marks = marks.slice(0, start) + mark(added).repeat(added.length) + marks.slice(marks.length - end);
    this.text = next;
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
    if (addresses.length > 0) {
      remembered.delete(this.text);
      remembered.set(this.text, this.marks);
      if (remembered.size > REMEMBERED_MAX) remembered.delete(remembered.keys().next().value ?? "");
    }
    return addresses;
  }
}
