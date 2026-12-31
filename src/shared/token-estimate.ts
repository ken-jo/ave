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
// A single 64 KiB lookup covers every UTF-16 code unit, including each
// surrogate separately. The estimator rounds once for the whole string.
const WEIGHTS = new Uint8Array(0x10000).fill(OTHER);
WEIGHTS.set(Uint8Array.from({ length: 128 }, (_, c) => /[!-@[-`{-~]/.test(String.fromCharCode(c)) ? DIGIT_OR_SIGN : OTHER));
WEIGHTS.fill(HANGUL, 0x1100, 0x1200);
WEIGHTS.fill(HANGUL, 0x3130, 0x3190);
WEIGHTS.fill(HANGUL, 0xac00, 0xd7a4);
WEIGHTS.fill(KANA, 0x3040, 0x3100);
WEIGHTS.fill(IDEOGRAPH, 0x3000, 0x3040);
WEIGHTS.fill(IDEOGRAPH, 0x3400, 0xa000);
WEIGHTS.fill(IDEOGRAPH, 0xf900, 0xfb00);
WEIGHTS.fill(IDEOGRAPH, 0xff00, 0xfff0);

/** Lower bound for pruning candidates only. Match estimateTokens' UTF-16 units and per-string rounding. */
export function minimumTokens(length: number): number {
  return Math.ceil(length * MIN_WEIGHT / 100) + 1;
}

/** End of the longest UTF-16 prefix from start that fits estimateTokens.
 * Ceil(sum / 100) + 1 fits exactly when sum <= (floor(capacity) - 1) * 100. */
export function tokenPrefixEnd(text: string, start: number, capacity: number): number {
  const limit = (Math.floor(capacity) - 1) * 100;
  let sum = 0;
  let end = start;
  while (end < text.length) {
    sum += WEIGHTS[text.charCodeAt(end)] ?? OTHER;
    if (sum > limit) break;
    end++;
  }
  return end;
}

/** Start of the longest suffix that fits estimateTokens, as tokenPrefixEnd is for a prefix. */
export function tokenSuffixStart(text: string, capacity: number): number {
  const limit = (Math.floor(capacity) - 1) * 100;
  let sum = 0;
  let start = text.length;
  while (start > 0) {
    sum += WEIGHTS[text.charCodeAt(start - 1)] ?? OTHER;
    if (sum > limit) break;
    start--;
  }
  return start;
}

/** Count a bounded UTF-16 window without rounding. The caller rounds once after all windows. */
export function windowTokenHundredths(units: Uint16Array, length: number): number {
  let sum = 0;
  let i = 0;
  for (; i + 3 < length; i += 4) {
    sum += (WEIGHTS[units[i] ?? 0] ?? OTHER) + (WEIGHTS[units[i + 1] ?? 0] ?? OTHER)
      + (WEIGHTS[units[i + 2] ?? 0] ?? OTHER) + (WEIGHTS[units[i + 3] ?? 0] ?? OTHER);
  }
  for (; i < length; i++) sum += WEIGHTS[units[i] ?? 0] ?? OTHER;
  return sum;
}

/** What a text costs a model, about: whether a request fits, and what it will be billed. A provider's own count goes before it. */
export function estimateTokens(text: string): number {
  let hundredths = 0;
  let i = 0;
  // Long history replay spends most of its time here on large tool outputs.
  for (; i + 3 < text.length; i += 4) {
    hundredths += (WEIGHTS[text.charCodeAt(i)] ?? OTHER) + (WEIGHTS[text.charCodeAt(i + 1)] ?? OTHER)
      + (WEIGHTS[text.charCodeAt(i + 2)] ?? OTHER) + (WEIGHTS[text.charCodeAt(i + 3)] ?? OTHER);
  }
  for (; i < text.length; i++) hundredths += WEIGHTS[text.charCodeAt(i)] ?? OTHER;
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
