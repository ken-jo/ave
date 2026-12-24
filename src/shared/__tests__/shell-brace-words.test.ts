import { describe, expect, it } from "vitest";
import { analyzeShell, staticShellWord } from "../shell-analysis.js";

const wordsOf = (command: string): (string | undefined)[] => {
  const analysis = analyzeShell(command, "bash");
  const found: (string | undefined)[] = [];
  JSON.stringify(analysis, (key, value) => {
    if (key === "words" && Array.isArray(value) && found.length === 0) found.push(...value.map(staticShellWord));
    return value as unknown;
  });
  return found;
};

describe("literal brace lists", () => {
  it.each([
    ["mkdir -p /v/{queue,locks}", ["mkdir", "-p", "/v/queue", "/v/locks"]],
    ["cp a{,.bak}", ["cp", "a", "a.bak"]],
    ["touch {a,b}{1,2}.txt", ["touch", "a1.txt", "a2.txt", "b1.txt", "b2.txt"]],
  ])("%s", (command, words) => expect(wordsOf(command)).toEqual(words));

  it.each(["touch {1..3}", "touch {a,$x}", "touch {a,{b,c}}", "touch {,a}", "touch {a,'b c'}", "touch ~/{a,b}", "touch {a*,b}"])("leaves %s unresolved", (command) => {
    expect(wordsOf(command)).toContain(undefined);
  });
});
