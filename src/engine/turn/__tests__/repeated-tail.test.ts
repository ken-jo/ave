import { describe, expect, it } from "vitest";
import { withoutRepeatedTail } from "../repeated-tail.js";

const rows = (row: (n: number) => string) => Array.from({ length: 200 }, (_, n) => row(n)).join("\n");

describe("withoutRepeatedTail", () => {
  it.each([
    ["one character", "Value: 0x1f", "0".repeat(255)],
    ["a few characters", "Values: 4", ", 0".repeat(90)],
    ["a sentence, cut in the middle", "Done:", `${" Let me check the file again.".repeat(30)} Let me ch`],
    ["blank lines", "Done.", "\n".repeat(300)],
  ])("drops the repeats of %s", (_name, answer, repeats) => {
    expect(withoutRepeatedTail(answer + repeats)).toBe(answer);
  });

  it.each([
    ["a table with equal cells", rows((n) => `| ${n} | 0 | 0 | pass |`)],
    ["a data block", rows((n) => `0x${(n * 16).toString(16).padStart(4, "0")}: ${((n * 2_654_435_761) >>> 0).toString(16)}, 0, 0, 0`)],
    ["a list of like lines", rows((n) => `- item ${n}: not started`)],
    ["a table rule", `| a | b |\n|${"-".repeat(80)}|${"-".repeat(80)}|`],
    ["a short run of zeros", `1${"0".repeat(100)}`],
    ["a few equal lines", "ok\n".repeat(15)],
    ["repeats that the answer went on after", `${"0".repeat(500)} is the padding.`],
    ["nothing", ""],
  ])("keeps %s", (_name, text) => {
    expect(withoutRepeatedTail(text)).toBe(text);
  });
});
