/** Keep token estimation dependency-free below both prompts and engine so neither layer needs an upward import. */

export function countHangul(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xac00 && c <= 0xd7a3) count++;
  }
  return count;
}

/** Hundredths of a token for one character of a kind, in the middle of tokenizers that differ by about two times on the same text. */
const HANGUL = 100;
const IDEOGRAPH = 90;
const KANA = 70;
/** ASCII digits and punctuation: tables, code and JSON cost more than prose. */
const DIGIT_OR_SIGN = 70;
const OTHER = 25;
const MIN_WEIGHT = Math.min(HANGUL, IDEOGRAPH, KANA, DIGIT_OR_SIGN, OTHER);
/** By character code, so that Latin text costs one lookup a character. */
const ASCII = Uint8Array.from({ length: 128 }, (_, c) => /[!-@[-`{-~]/.test(String.fromCharCode(c)) ? DIGIT_OR_SIGN : OTHER);

/** Lower bound for pruning candidates only. Match estimateTokens' UTF-16 units and per-string rounding. */
export function minimumTokens(length: number): number {
  return Math.ceil(length * MIN_WEIGHT / 100) + 1;
}

/** What a text costs a model, about: whether a request fits, and what it will be billed. A provider's own count goes before it. */
export function estimateTokens(text: string): number {
  let hundredths = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 128) hundredths += ASCII[c] ?? OTHER;
    else if (c < 0x1100) hundredths += OTHER;
    else if ((c >= 0xac00 && c <= 0xd7a3) || c <= 0x11ff || (c >= 0x3130 && c <= 0x318f)) hundredths += HANGUL;
    else if (c >= 0x3040 && c <= 0x30ff) hundredths += KANA;
    // Ideographs, and the full-width punctuation written between them.
    else if ((c >= 0x3000 && c <= 0x303f) || (c >= 0x3400 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) hundredths += IDEOGRAPH;
    else hundredths += OTHER;
  }
  return Math.ceil(hundredths / 100) + 1;
}

/**
 * The size of a text against a fixed budget (memory, the skill catalog, one tool result). The budgets were chosen in this measure, which
 * keeps about as many characters of a Korean, Japanese or Chinese text as of an English one; whether a request fits is never asked here.
 */
export function budgetTokens(text: string): number {
  if (text.length === 0) return 1;
  const hangul = countHangul(text);
  const ratio = hangul / text.length;
  const weight = ratio >= 0.5 ? 1.3 : 1.0;
  return Math.ceil((text.length * weight) / 4) + 1;
}
