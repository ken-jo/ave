import { expect, it } from "vitest";
import { estimateTokens, tokenPrefixEnd } from "../token-estimate.js";

// Reference the original character classes independently of table indexes
// and the number of code units processed in one pass.
function weight(c: string) {
  if (/[!-@[-`{-~]/.test(c)) return 70;
  if (/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]/.test(c)) return 100;
  if (/[\u3040-\u30ff]/.test(c)) return 70;
  if (/[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(c)) return 90;
  return 25;
}

it("preserves every code unit weight, including unpaired surrogates", () => {
  for (let code = 0; code < 65536; code++) {
    const c = String.fromCharCode(code);
    const result = estimateTokens(c.repeat(20));
    if (result !== weight(c) / 5 + 1) throw new Error(`Unexpected token weight at ${code}`);
  }
});

it("finds the exact last fitting code unit from each offset using per-string rounding", () => {
  const text = "aaaa!9한あ中🙂\uD800.\uDC00";
  for (let start = 0; start <= text.length; start++) {
    for (let capacity = 1; capacity <= estimateTokens(text) + 1; capacity += 0.5) {
      let end = start;
      while (end < text.length && estimateTokens(text.slice(start, end + 1)) <= capacity) end++;
      expect(tokenPrefixEnd(text, start, capacity)).toBe(end);
    }
  }
});

it("rounds mixed scripts once across all block and remainder lengths", () => {
  const text = "One 42! 한글\nあいう。☕🙂繁體カナＡ".repeat(4);
  let sum = 0;
  for (let i = 0; i <= text.length; i++) {
    expect(estimateTokens(text.slice(0, i))).toBe(Math.ceil(sum / 100) + 1);
    sum += weight(text.charAt(i));
  }
});
