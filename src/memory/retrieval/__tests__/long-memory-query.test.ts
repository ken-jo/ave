import { describe, expect, it } from "vitest";
import { embeddingQueryText, vectorOnlyFloor } from "../long-memory-query.js";

describe("embeddingQueryText", () => {
  it("keeps normal turns in order and never duplicates a standalone question", () => {
    expect(embeddingQueryText("why?", "first\nsecond\nwhy?", 2_000)).toBe("first\nsecond\nwhy?");
    const standalone = "a".repeat(900);
    expect(embeddingQueryText(standalone, standalone, 2_000)).toBe(standalone);
  });

  it("leaves ordinary history intact through 1,024 characters", () => {
    const context = `${"a".repeat(1_022)}\n?`;
    expect(embeddingQueryText("?", context, 2_000)).toBe(context);
    expect(embeddingQueryText("?", `a${context}`, 2_000)).toBe(`?\n${"a".repeat(32)}`);
  });

  it("retains the current question and a bounded recent hint when older turns fill the input", () => {
    const current = "테스트 실행 명령";
    const recent = "b".repeat(1_000);
    const context = ["a".repeat(1_000), recent, current].join("\n");
    expect(embeddingQueryText(current, context, 2_000)).toBe(`${current}\n${recent.slice(-32)}`);
  });

  it("puts the current question first even below the character cap for token-dense context", () => {
    const current = "Which color goes on each?";
    const history = "한 글 ".repeat(450);
    const text = embeddingQueryText(current, `${history}\n${current}`, 2_000);
    expect(text).toBe(`${current}\n${history.slice(-current.length * 2)}`);
  });

  it("respects the character budget without splitting an emoji at either edge", () => {
    expect(embeddingQueryText("abc😀", "abc😀", 4)).toBe("abc");
    expect(embeddingQueryText("a", "older😀bc\na", 5)).toBe("a\nbc");
    expect(embeddingQueryText("abc", "history\nabc", 4)).toBe("abc");
  });
});

describe("vectorOnlyFloor", () => {
  it("narrows the admitted tail only when the embedding text was shortened", () => {
    expect(vectorOnlyFloor(0.9, 0.82, 0.05, false)).toBeCloseTo(0.85);
    expect(vectorOnlyFloor(0.9, 0.82, 0.05, true)).toBeCloseTo(0.89);
  });

  it("respects stricter provider limits", () => {
    expect(vectorOnlyFloor(0.9, 0.82, 0.005, true)).toBeCloseTo(0.895);
    expect(vectorOnlyFloor(0.825, 0.82, 0.05, true)).toBe(0.82);
  });
});
