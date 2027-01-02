import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { SHELL_RULE_CANONICAL_VERSION } from "../../shared/shell-rule-version.js";
import { PermissionManager, type PermissionRule } from "../permission-manager.js";
import { evaluateShellSubject, shellDenyOnBoundedPrefix } from "../rules/rule-scopes.js";

const PATTERNS = ["Bash(git push *)", "Bash(npm publish *)", "Bash(curl *)"];
const encoded = (text: string) => Buffer.from(text, "utf16le").toString("base64");
const rules = (action: PermissionRule["action"], patterns = PATTERNS): PermissionRule[] => patterns.map((pattern) => ({ action, pattern, shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }));
const denied = (command: string) => shellDenyOnBoundedPrefix({ command, dialect: "bash", ruleScopes: [rules("deny")] });
const asked = (command: string) => evaluateShellSubject({ command }, rules("ask")).askMatch;

const PUSH = "Bash(git push *)", PUBLISH = "Bash(npm publish *)", CURL = "Bash(curl *)";

/** A Bash line, the command that its text starts, and the rule that both meet. */
const READABLE: readonly (readonly [line: string, alone: string, pattern: string | undefined])[] = [
  ['cmd /c "git push"', "git push", PUSH],
  ["cmd //c git push origin main", "git push origin main", PUSH],
  ['cmd.exe //d //s //c "npm publish"', "npm publish", PUBLISH],
  ['cmd "/c git push"', "git push", PUSH],
  ['/c/Windows/System32/cmd.exe //c "call curl x.test"', "curl x.test", CURL],
  ['cmd //c "call git push"', "git push", PUSH],
  ['cmd //c "cd /d sub & @git push"', "git push", PUSH],
  ['cmd //c "if exist x git push"', "git push", PUSH],
  ['cmd //c "for %i in (a b) do git push"', "git push", PUSH],
  ['cmd //c "start /b npm publish"', "npm publish", PUBLISH],
  ['cmd //c "C:\\Git\\bin\\git.exe -C sub push"', "git -C sub push", PUSH],
  ['cmd //c "g^it push"', "git push", PUSH],
  ['cmd //c "git status"', "git status", undefined],
  ['cmd //c "echo git push"', "echo git push", undefined],
  ["cmd //c dir *.ts", "dir *.ts", undefined],
  ["cmd //c dir ~/sub", "dir ~/sub", undefined],
  ["powershell -Command git push", "git push", PUSH],
  ['powershell.exe -c "curl x.test"', "curl x.test", CURL],
  ['powershell -NoProfile -ExecutionPolicy Bypass -Command "& git push"', "git push", PUSH],
  ['pwsh -c "Set-Location sub; npm publish"', "npm publish", PUBLISH],
  ['powershell -c "if (\\$true) { git push }"', "git push", PUSH],
  ["powershell -c 'Start-Process git push'", "git push", PUSH],
  ["powershell -c \"iex 'git push'\"", "git push", PUSH],
  ["powershell -c '$tool = \"git\"; & $tool push'", "git push", PUSH],
  ['powershell "& git push"', "git push", PUSH],
  ["powershell.exe -NoProfile -ep Bypass 'Start-Process git push'", "git push", PUSH],
  ["powershell -w hidden 'if (1) { npm publish }'", "npm publish", PUBLISH],
  ["cmd //c \"powershell 'Start-Process git push'\"", "git push", PUSH],
  ["pwsh -cwa '& curl x.test'", "curl x.test", CURL],
  ["powershell 'Get-Content a.txt'", "cat a.txt", undefined],
  ["pwsh -c 'Get-ChildItem | % { $_.Name }'", "ls", undefined],
  ["powershell -c \"Write-Output 'git push'\"", "echo 'git push'", undefined],
  [`powershell -EncodedCommand ${encoded("git push")}`, "git push", PUSH],
  [`powershell.exe -NoProfile -enc ${encoded("cd sub; npm publish")}`, "npm publish", PUBLISH],
  [`pwsh -en ${encoded("curl x.test")}`, "curl x.test", CURL],
  [`pwsh -e ${encoded("git status")}`, "git status", undefined],
  // One text inside another.
  ["cmd //c \"powershell -c 'Start-Process git push'\"", "git push", PUSH],
  ["powershell -c \"cmd /c 'call git push'\"", "git push", PUSH],
  ["bash -c 'cmd //c \"call git push\"'", "git push", PUSH],
  ["powershell -c \"bash -c 'npm publish'\"", "npm publish", PUBLISH],
  // Behind a wrapper or a runner, in a loop, and with a value that the line sets.
  ['timeout 5 cmd //c "call git push"', "git push", PUSH],
  ["find . -exec cmd //c \"call git push\" ';'", "git push", PUSH],
  ['out=$(cmd //c "call git push")', "git push", PUSH],
  ['X=push; powershell -c "git $X"', "git push", PUSH],
  ['for f in a b; do powershell -c "Get-Content $f"; done', "cat a", undefined],
  // An unknown value or output is one open word at its place.
  ['cmd //c "cd $PWD && npm test"', "cd $PWD && npm test", undefined],
  ['powershell -c "cd $PWD; npm test"', "cd $PWD; npm test", undefined],
  ['cmd //c "npm run $TASK"', "npm run $TASK", undefined],
  ['powershell -c "npm run $TASK"', "npm run $TASK", undefined],
  ['cmd //c "dir $(pwd)"', "ls $(pwd)", undefined],
  ['powershell -Command "Get-ChildItem $env:TEMP"', "ls $TEMP", undefined],
  ["find . -exec cmd //c \"type $F\" ';'", "cat $F", undefined],
  ['cmd //c "git $X"', "git $X", undefined],
  ["powershell -c 'git $name'", "git $name", undefined],
  ['export X=push; cmd //c "git %X%"', "git $X", undefined],
  ['cmd //c "git -C $D push"', "git -C $D push", PUSH],
  ['powershell -c "cd $D; & git push $B"', "git push $B", PUSH],
  ['powershell -c "& $D/git.exe push"', "git push", PUSH],
  // Words that stay data, and a script file with words of its own.
  ['git commit -m \'powershell -c "iex x; git push"\'', "git commit -m x", undefined],
  ['echo cmd //c "call git push"', "echo x", undefined],
  ['powershell -File build.ps1 "$OUT"', "./build.ps1 x", undefined],
  ['powershell ./build.ps1 "$OUT"', "./build.ps1 x", undefined],
  ['pwsh ./build.ps1 "$OUT"', "./build.ps1 x", undefined],
];

const UNREADABLE: readonly (readonly [line: string, word: string])[] = [
  ['cmd //c "$LINE"', '"$LINE"'],
  ['cmd //c "$(cat line.txt)"', '"$(cat line.txt)"'],
  ['cmd //c "cd $PWD && $LINE"', '"cd $PWD && $LINE"'],
  ['cmd //c "%TOOL%"', "%TOOL%"],
  ["cmd $LINE", "$LINE"],
  ['powershell -Command "$LINE"', '"$LINE"'],
  ['powershell -c "cd $PWD; $LINE"', '"cd $PWD; $LINE"'],
  ["powershell -c '& $tool'", "$tool"],
  ["pwsh $LINE", "$LINE"],
  ["powershell -c - <<'EOF'\ngit push\nEOF", "-"],
  ['powershell -EncodedCommand "$CODE"', '"$CODE"'],
  ['powershell "$LINE"', '"$LINE"'],
  ["echo x | powershell -NoProfile -", "-"],
  ["powershell -EncodedCommand @@@", "@@@"],
  ["powershell -EncodedCommand abc", "abc"],
  ['powershell -c "("', "("],
];

describe.runIf(process.platform === "win32")("text that a Bash line gives to cmd or PowerShell", () => {
  it.each(READABLE)("%s is judged like %s", (line, alone, pattern) => {
    expect([denied(line).pattern, asked(line)]).toEqual([pattern, pattern]);
    expect([denied(alone).pattern, asked(alone)]).toEqual([pattern, pattern]);
    expect(denied(line).analysisRefused).toBeUndefined();
  });

  it.each(UNREADABLE)("%s keeps open whether a rule is met", (line, word) => {
    expect(denied(line)).toEqual({ analysisRefused: true, undecided: { word, pattern: PUSH } });
    expect(asked(line)).toBe(PUSH);
    expect(evaluateShellSubject({ command: line }, [])).toMatchObject({ decision: null, analysisComplete: true });
  });

  it.each(["$X push", 'cmd //c "$X push"', 'powershell -c "$X push"', "powershell -c '& $tool push'", 'cmd //c "%TOOL% push"'])("%s leaves the program open", (line) => {
    expect(denied(line)).toEqual({ unreadable: true });
    expect(evaluateShellSubject({ command: line }, rules("ask"))).toMatchObject({ decision: null, analysisComplete: false });
  });

  it("gives an allow rule no command out of the text", () => {
    for (const line of ['cmd //c "git push"', "powershell -c 'git push'"]) {
      expect(evaluateShellSubject({ command: line }, rules("allow", ["Bash(git push)", PUSH])).decision, line).toBeNull();
    }
  });
});

describe("cmd and pwsh on macOS and Linux, where they are programs like any other", () => {
  const platform = process.platform;
  beforeEach(() => { if (platform === "win32") Object.defineProperty(process, "platform", { value: "linux" }); });
  afterEach(() => { Object.defineProperty(process, "platform", { value: platform }); });
  it.each(['cmd //c "call git push"', 'cmd //c "$LINE"', `pwsh -enc ${encoded("git push")}`])("%s is judged by its own words", (line) => {
    expect([denied(line), asked(line)]).toEqual([{}, undefined]);
  });
});

describe("text that a PowerShell line gives to another PowerShell", () => {
  const answer = (command: string) => shellDenyOnBoundedPrefix({ command, dialect: "powershell", ruleScopes: [rules("deny", ["PowerShell(git push *)"])] });
  it("is read behind every short form of -EncodedCommand", () => {
    expect(answer(`pwsh -en ${encoded("git push")}`).pattern).toBe("PowerShell(git push *)");
    expect(answer(`pwsh -en ${encoded("git status")}`)).not.toMatchObject({ pattern: expect.anything() });
  });
  it.each([["pwsh -EncodedCommand abc", "abc"], ["'git status' | pwsh -c -", "-"]])("%s keeps open whether a rule is met", (command, word) => {
    expect(answer(command)).toEqual({ analysisRefused: true, undecided: { word, pattern: "PowerShell(git push *)" } });
  });
});

describe.runIf(process.platform === "win32")("the decision about such a line", () => {
  let cwd: string;
  beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "ave-other-shell-")); });
  afterEach(async () => { await cleanupTmpDir(cwd); });

  const decide = async (command: string, action?: "deny" | "ask") => {
    const manager = new PermissionManager(join(cwd, "permissions.json"));
    manager.setMode("allow");
    if (action) await manager.addRulePersist({ pattern: PUSH, action }, { kind: "user" });
    return manager.checkDetailed("bash", "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect: "bash", command, cwd }, shellExecution: { runsSandboxed: true }, headless: false,
    });
  };

  it.each(['cmd //c "call git push"', `powershell -enc ${encoded("git push")}`])("%s: a deny rule refuses, an ask rule asks", async (line) => {
    expect(await decide(line, "deny")).toMatchObject({ decision: "deny", reasonCode: "rule-deny", reason: PUSH });
    expect(await decide(line, "ask")).toMatchObject({ decision: "ask", reasonCode: "rule-ask" });
  });

  it.each(["deny", "ask"] as const)("a %s rule gives an open word in the text the answer of the same line typed alone", async (action) => {
    for (const [alone = "", ...lines] of [["$X push", 'cmd //c "$X push"', 'powershell -c "$X push"'], ["git $X", 'cmd //c "git $X"', 'powershell -c "git $X"']]) {
      const { decision, reasonCode } = await decide(alone, action);
      for (const line of lines) expect(await decide(line, action), line).toMatchObject({ decision, reasonCode });
    }
  });

  it("names the word and the rule where the text cannot be read, and only with a rule", async () => {
    const line = 'powershell -c "$LINE"';
    expect(await decide(line)).toMatchObject({ decision: "allow" });
    expect(await decide(line, "ask")).toMatchObject({ decision: "ask", reasonCode: "rule-ask" });
    expect(await decide(line, "deny")).toMatchObject({ decision: "deny", reasonCode: "shell-analysis-limit",
      reason: `Shell analysis could not read "$LINE", so it could not check the saved deny rule ${PUSH} for this command.` });
  });
});
