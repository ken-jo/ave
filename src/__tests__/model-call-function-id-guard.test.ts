// Every production model call names its call class, so no caller lands in "ave.unclassified" or inside chat-round usage.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");

// Provider entry points. A call either names `functionId` or forwards its caller's own request object unchanged.
// A subscription session's `streamTurn(text, ...)` is a different protocol and is not matched.
const CALL = /(?:\.streamTurn(?=\(\s*(?:\{|params\b))|\bcollectRoundStream|\bcollectActiveRuntimeRoundStream|\bgenerateTextForRoute|\.generateText|\bgenerateText|\.generateStructured)\(/g;
const FORWARDED_WHOLE = /^\s*(?:params|request|options|\{\s*\.\.\.(?:params|rest|options)\b[\s\S]*)\s*$/;

function productionFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" || name === "ui" ? [] : productionFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
  });
}

function argumentsAt(source: string, open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return source.slice(open + 1, i);
  }
  return source.slice(open + 1);
}

function isDefinition(source: string, index: number): boolean {
  const lineStart = source.lastIndexOf("\n", index) + 1;
  const prefix = source.slice(lineStart, index);
  return /\b(?:async\s+\*?|function\s*\*?\s*)$/.test(prefix);
}

describe("model-call class guard", () => {
  it("names a functionId at every production provider call site", () => {
    const unnamed: string[] = [];
    let checked = 0;
    for (const file of productionFiles(SRC)) {
      const source = readFileSync(file, "utf8");
      if (!CALL.test(source)) continue;
      CALL.lastIndex = 0;
      for (const match of source.matchAll(CALL)) {
        const index = match.index;
        if (isDefinition(source, index)) continue;
        const args = argumentsAt(source, index + match[0].length - 1);
        checked++;
        if (/\bfunctionId\b/.test(args)) continue;
        if (args.split(",").some((arg) => FORWARDED_WHOLE.test(arg))) continue;
        const line = source.slice(0, index).split("\n").length;
        unnamed.push(`${relative(SRC, file)}:${line}`);
      }
    }
    expect(checked).toBeGreaterThan(10);
    expect(unnamed).toEqual([]);
  });
});
