import { describe, expect, it } from "vitest";
import { parseGlobFilesText, renderGlobFilesText, renderListFilesText } from "../file-listing-text.js";

const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);
const C1_NEXT_LINE = String.fromCharCode(0x85);

describe("file listing text", () => {
  it.each([
    ["a line separator", `a${LINE_SEPARATOR}b.ts`, '"a\\u2028b.ts"'],
    ["a paragraph separator", `a${PARAGRAPH_SEPARATOR}b.ts`, '"a\\u2029b.ts"'],
    ["a C1 control", `a${C1_NEXT_LINE}b.ts`, '"a\\u0085b.ts"'],
    ["DEL", "a\u007fb.ts", '"a\\u007fb.ts"'],
    ["a tab", "a\tb.ts", '"a\\tb.ts"'],
    ["a leading space", " a.ts", '" a.ts"'],
    ["a trailing space", "a.ts ", '"a.ts "'],
    ["a leading quote", '"a.ts', '"\\"a.ts"'],
  ])("quotes and escapes a name with %s, and reads it back", (_label, name, written) => {
    const text = renderGlobFilesText({ root: "/r", pattern: "*", relativePaths: [name], truncated: false });
    const [, line] = text.split("\n");
    expect(line).toBe(written);
    // Nothing a line or field splitter could see is left raw.
    expect([...text].filter((character) => ["\n", "\r", LINE_SEPARATOR, PARAGRAPH_SEPARATOR].includes(character)).length).toBe(1);
    expect(parseGlobFilesText(text)).toEqual([`/r/${name}`]);
  });

  it("writes an ordinary name verbatim", () => {
    expect(renderGlobFilesText({ root: "/r", pattern: "*", relativePaths: ["src/a b.ts"], truncated: true }))
      .toBe("/r\t*\ttruncated\nsrc/a b.ts");
  });

  it("keeps the partial scan notice in the header and out of the parsed paths", () => {
    const text = renderGlobFilesText({
      root: "/r", pattern: "*", relativePaths: ["a.ts"], truncated: true,
      skippedUnreadable: { count: 0, paths: [], scope: "scanned portion only" },
      laterUnreadableDirectories: { count: 1, paths: [`a${LINE_SEPARATOR}b\t\nc`] },
    });
    const [header] = text.split("\n");
    expect(header).toContain("Page stopped early.");
    expect(header).toContain('laterUnreadableDirectories={"count":1,"paths":["a\\u2028b\\t\\nc"]}');
    expect(parseGlobFilesText(text)).toEqual(["/r/a.ts"]);
  });

  it("renders a pre-1970 modification time", () => {
    const text = renderListFilesText({
      root: "/r", entries: [{ relativePath: "old.txt", type: "file", size: 1, mtimeMs: -86_400_000 }],
      truncated: false, includeMtime: true,
    });
    expect(text).toBe("/r\nold.txt\t1\t1969-12-31T00:00:00Z");
  });
});
