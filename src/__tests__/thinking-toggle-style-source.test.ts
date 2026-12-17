import { describe, expect, it } from "vitest";
import { getLlmThinkingBudgetRungs } from "../shared/llm-vendor-defaults.js";
import { readRepoFile } from "./test-helpers.js";

describe("chat Thinking toggle styles", () => {
  it("defines one fill token per depth rung", () => {
    // Check the full reasoning-color ladder; missing variables silently render enabled levels as off.
    const rungs = getLlmThinkingBudgetRungs(Number.MAX_SAFE_INTEGER, true);
    const styles = readRepoFile("src/styles.css");

    const fills = Array.from(styles.matchAll(/^\s*(--reasoning-fill-\d+):/gmu), (match) => match[1]);
    expect(rungs.length).toBeGreaterThan(0);
    expect(fills).toEqual(rungs.map((_, index) => `--reasoning-fill-${index + 1}`));
  });

  it("keeps the depth ramp inside the yellow window it documents", () => {
    // Keep reasoning hues within their semantic range so they do not resemble warnings.
    const styles = readRepoFile("src/styles.css");
    const ramp = Array.from(styles.matchAll(/--reasoning-fill-\d+:\s*hsl\(var\((--p-yellow-\d+)\)\);/gu), (match) => {
      const m = styles.match(new RegExp(`${match[1]}:\\s*(\\d+)`, "u"));
      return m ? Number(m[1]) : NaN;
    });
    expect(ramp).toHaveLength(getLlmThinkingBudgetRungs(Number.MAX_SAFE_INTEGER, true).length);
    expect(ramp.every((hue) => hue >= 42 && hue <= 48)).toBe(true);
  });
});
