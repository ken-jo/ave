import { describe, expect, it } from "vitest";
import { nameStage, type StageWord } from "../rules/named-program.js";
import { parsePowerShellCommand, powerShellStartedCommands } from "../rules/powershell-exfiltration.js";

const fixed = (text: string): StageWord => ({ known: "fixed", text }), open = (text: string): StageWord => ({ known: "open", text });
const name = (...words: StageWord[]) => nameStage(words, { source: "", depth: 0, readPowerShell: (text) => powerShellStartedCommands(parsePowerShellCommand(text)) });

describe("the name of a program", () => {
  it("says so when nothing names it", () => {
    expect(name(open("$x"), fixed("push"))).toEqual({ kind: "unknown" });
  });

  it("takes the last part behind an open folder and keeps open words open", () => {
    expect(name({ known: "ending", text: "$dir\\git.exe", name: "git.exe" }, fixed("push"), open("$b")))
      .toEqual({ kind: "program", words: [".\\git.exe", "push", null], openFolder: true, started: [], more: false });
  });

  it.each([
    [[fixed("powershell"), fixed("-Command"), fixed("git push origin $b")]], [[fixed("powershell"), fixed("-Command"), open("git push origin $b")]],
    [[fixed("cmd"), fixed("/c"), fixed("git"), fixed("push"), fixed("origin"), open("$b")]], [[fixed("cmd"), fixed("/c"), open("git push origin $b")]],
    [[fixed("bash"), fixed("-c"), open("git push origin $b")]], [[fixed("Start-Process"), fixed("git"), fixed("push"), fixed("origin"), open("$b")]],
  ])("finds the command in a text that is handed on: %j", (words) => {
    const named = name(...words);
    expect(named.kind === "program" && named.started.map((command) => command.words)).toContainEqual(["git", "push", "origin", null]);
  });
});

describe("the program in a variable", () => {
  const program = (line: string) => powerShellStartedCommands(parsePowerShellCommand(line))?.find(({ words }) => words.at(-1) === "push")?.words[0];

  it.each([
    ["$p = 'git'; & $p push", "git"], ['$p = "$dir\\git.exe"; & $p push', ".\\git.exe"], ["$p = 'node'; $p = 'git'; & $p push", "git"], ["$p = 'git'; if ($x) { & $p push }", "git"],
  ])("knows the value written before: %s", (line, known) => { expect(program(line)).toBe(known); });

  it.each([
    "& $p push", "& $p push; $p = 'git'", "$p = 'git'; $p += $x; & $p push", "$p = 'git'; if ($x) { $p = $y }; & $p push", "$p = 'git'; foreach ($p in $list) { & $p push }",
    "$p = 'git'; Set-Variable p $y; & $p push", "$p = 'git'; . .\\other.ps1; & $p push", "$p = 'git'; iex $y; & $p push", "$p = 'git'; Get-Item x -OutVariable p; & $p push",
    "$p = 'git'; $script:p = $y; & $p push", "$p = 'git' + $x; & $p push",
  ])("does not guess where it may have changed: %s", (line) => { expect(program(line)).toBeNull(); });
});
