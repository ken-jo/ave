import { isOneOwnAddress, NOT_TYPED, ownAddressesIn } from "../../../shared/typed-own-address.js";

const TYPED = "1";
const OTHER = "0";
/** One address pasted alone. It counts while it stays whole and the text around it does not make it another one. */
const PASTED = "2";
const WORD_MAX = 256;
const REMEMBERED_MAX = 20;
/** Drafts with a typed address that left a composer, by their conversation and exact text: a refused send, a parked draft and a recalled message come back whole. */
const remembered = new Map<string, string>();

const otherMarks = (added: string): string => OTHER.repeat(added.length);

function pastedMarks(added: string): string {
  const address = added.trim();
  if (!isOneOwnAddress(address)) return otherMarks(added);
  const at = added.indexOf(address);
  return TYPED.repeat(at) + PASTED.repeat(address.length) + TYPED.repeat(added.length - at - address.length);
}

/**
 * Which characters of a composer's draft the user typed there. A suggestion, a prefilled draft, a marker and a paste are not typed;
 * a paste that is one address and nothing else counts like typing.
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
    else if (/^delete|^insert(?:Text|CompositionText|FromComposition|LineBreak|Paragraph)$/.test(inputType)) this.change(after, (added) => TYPED.repeat(added.length));
    else this.change(after, inputType === "insertFromPaste" ? pastedMarks : otherMarks, replaced);
  }

  /** The addresses of this computer in the draft that were typed as a whole, or pasted alone. */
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
      this.change(text, otherMarks, "app");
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
    let before = marks.slice(0, start);
    let after = marks.slice(marks.length - end);
    // A pasted address that is cut, or parted by other text, is no longer the one that was pasted.
    if (marks[start - 1] === PASTED && marks[start] === PASTED) before = before.replace(/2+$/, otherMarks);
    if (marks[marks.length - end - 1] === PASTED && marks[marks.length - end] === PASTED) after = after.replace(/^2+/, otherMarks);
    this.marks = before + mark(next.slice(start, next.length - end)) + after;
    this.text = next;
  }

  private key(text: string): string {
    return `${this.conversation}\n${text}`;
  }

  /** `text` without the marked runs that `drop` names. */
  private blank(text: string, run: RegExp, drop: (from: number, to: number) => boolean = () => true): string {
    let kept = "";
    let from = 0;
    for (const { 0: { length }, index } of this.marks.matchAll(run)) {
      if (drop(index, index + length)) {
        kept += text.slice(from, index) + NOT_TYPED.repeat(length);
        from = index + length;
      }
    }
    return kept + text.slice(from);
  }

  private remember(): string[] {
    if (!/[12]/.test(this.marks)) return [];
    let written = this.blank(this.text, /0+/g);
    written = this.blank(written, /2+/g, (from, to) => {
      const word = (written.slice(Math.max(0, from - WORD_MAX), from).match(/\S*$/)?.[0] ?? "") + written.slice(from, to)
        + (written.slice(to, to + WORD_MAX).match(/^\S*/)?.[0] ?? "");
      return ownAddressesIn(word).join() !== ownAddressesIn(written.slice(from, to)).join();
    });
    const addresses = ownAddressesIn(written);
    if (addresses.length > 0 && this.conversation !== "") {
      remembered.delete(this.key(this.text));
      remembered.set(this.key(this.text), this.marks);
      if (remembered.size > REMEMBERED_MAX) remembered.delete(remembered.keys().next().value ?? "");
    }
    return addresses;
  }
}
