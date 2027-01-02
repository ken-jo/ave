import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { SHELL_RULE_CANONICAL_VERSION } from "../../shared/shell-rule-version.js";
import { PermissionManager, type PermissionRule } from "../permission-manager.js";
import { evaluatePowerShellSubject, evaluateShellSubject, shellDenyOnBoundedPrefix } from "../rules/rule-scopes.js";
import { _recordShellRestrictionWorkForTest } from "../rules/shell-rule-matcher.js";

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
  // `Start-Process` with its switches in front, and words in quotes inside its one argument text.
  ["powershell -c 'Start-Process -Wait git -ArgumentList push'", "git push", PUSH],
  ["powershell -c 'Start-Process -NoNewWindow -PassThru npm publish'", "npm publish", PUBLISH],
  ["powershell -Command \"Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile -Command \\\"git push\\\"'\"", "git push", PUSH],
  ["powershell -Command \"Start-Process powershell -ArgumentList '-Command \\\"cd sub; npm publish\\\"'\"", "npm publish", PUBLISH],
  ["powershell -Command \"Start-Process git -ArgumentList '-C \\\"C:\\my dir\\\" push'\"", "git -C 'C:/my dir' push", PUSH],
  ["powershell -Command \"Start-Process git -ArgumentList 'commit -m \\\"x; git push\\\"'\"", "git commit -m 'x; git push'", undefined],
  ["powershell -c \"Start-Process npm -ArgumentList 'run','build'\"", "npm run build", undefined],
];

/** A line and the same line with `bash`: a script file, and text on standard input. What the line does not show of them gets the same answer too. */
const TWINS: readonly (readonly [line: string, bash: string, pattern?: string])[] = [
  ['pwsh "$ROOT/scripts/a.ps1"', 'bash "$ROOT/scripts/a.sh"'],
  ["pwsh ./build-$T.ps1", "bash ./build-$T.sh"],
  ['for f in *.ps1; do pwsh "$f"; done', 'for f in *.sh; do bash "$f"; done'],
  ['powershell "$PWD/x.ps1" -Fast', 'bash "$PWD/x.sh" --fast'],
  ["pwsh $LINE", "bash $LINE"],
  ["cmd $LINE", "bash $LINE"],
  ["powershell -c 'bash $name'", "bash $NAME"],
  ["powershell <<'E'\ngit push\nE", "bash <<'E'\ngit push\nE", PUSH],
  ["powershell -NoProfile -Command - <<'E'\ncd sub\nnpm publish\nE", "bash -s <<'E'\ncd sub\nnpm publish\nE", PUBLISH],
  ["powershell -NoProfile -Command - <<'E'\nGet-Date\nE", "bash <<'E'\ndate\nE"],
  ["cmd <<'E'\n@git push\nE", "bash <<'E'\ngit push\nE", PUSH],
  ['cmd <<< "git push"', 'bash <<< "git push"', PUSH],
  ['echo "git push" | cmd', 'echo "git push" | bash', PUSH],
  ['echo "git push" | timeout 5 pwsh -NoProfile -', 'echo "git push" | timeout 5 bash -', PUSH],
  ["bash -c 'powershell' <<< 'git push'", "bash -c 'bash' <<< 'git push'", PUSH],
  ['echo "git push" | powershell -ExecutionPolicy Bypass -File a.ps1', 'echo "git push" | bash a.sh'],
  ["cat line.txt | powershell -", "cat line.txt | bash -"],
  ["pwsh -Command - <<E\ngit push $B\nE", "bash <<E\ngit push $B\nE"],
];

/** What `Start-Process` starts, as a PowerShell line, and the same command typed alone. */
const STARTED: readonly (readonly [line: string, alone: string])[] = [
  ["Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile','-Command','git push'", "git push"],
  ["Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile', '-Command', 'git push'", "git push"],
  ["Start-Process pwsh -ArgumentList '-NoExit','-Command','git push'", "git push"],
  ["Start-Process powershell -ArgumentList '-WindowStyle','Hidden','-Command','git push' -Wait", "git push"],
  ["Start-Process git -ArgumentList @('push','origin')", "git push origin"],
  ["Start-Process git -ArgumentList @('push', 'origin') -NoNewWindow -Wait", "git push origin"],
  ["Start-Process git -ArgumentList @(\n  'push'\n  'origin'\n)", "git push origin"],
  ["Start-Process git ('push','origin')", "git push origin"],
  ["Start-Process cmd -ArgumentList @('/c','git push')", "git push"],
  ["$a=@('push','origin'); Start-Process git -ArgumentList $a", "git push origin"],
  ["$a = 'push', 'origin'; Start-Process git -ArgumentList $a", "git push origin"],
  ["Start-Process -Verb RunAs powershell -ArgumentList '-Command','git push'", "git push"],
  ["Start-Process -WindowStyle Hidden git push", "git push"],
  ["Start-Process -WorkingDirectory x git -ArgumentList push", "git push"],
  ["Start-Process -Wait -ArgumentList push,origin -FilePath git", "git push origin"],
  ["Start-Process -ArgumentList 'push' git", "git push"],
  ["Start-Process -ErrorAction Stop -FilePath:git -Args:push", "git push"],
  ["Start-Process git -RedirectStandardOutput out.txt -ArgumentList 'push'", "git push"],
  ["Start-Process git -ArgumentList '-C','sub','push'", "git -C sub push"],
  ["Start-Process git -ArgumentList @('push',$branch)", "git push $branch"],
];

const UNREADABLE: readonly (readonly [line: string, word: string])[] = [
  ['cmd //c "$LINE"', '"$LINE"'],
  ['cmd //c "$(cat line.txt)"', '"$(cat line.txt)"'],
  ['cmd //c "cd $PWD && $LINE"', '"cd $PWD && $LINE"'],
  ['cmd //c "%TOOL%"', "%TOOL%"],
  ['powershell -Command "$LINE"', '"$LINE"'],
  ['powershell -c "cd $PWD; $LINE"', '"cd $PWD; $LINE"'],
  ["powershell -c '& $tool'", "$tool"],
  ["powershell $LINE", "$LINE"],
  ['powershell -EncodedCommand "$CODE"', '"$CODE"'],
  ['powershell "$LINE"', '"$LINE"'],
  ["powershell -c 'iex $line'", "$line"],
  ["powershell -c \"Start-Process \\$shell -ArgumentList '-NoProfile','-Command','git push'\"", "$shell"],
  ["powershell -c 'cmd /c $line'", "cmd /c $line"],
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

  it.each(TWINS)("%s gets the answer of %s", (line = "", bash = "", pattern) => {
    expect([denied(line), asked(line)]).toEqual([pattern ? { pattern } : {}, pattern]);
    expect([denied(bash), asked(bash)]).toEqual([denied(line), asked(line)]);
  });

  const inBash = (line: string) => `powershell -c "${line.replaceAll("$", "\\$")}"`;
  it.each(STARTED)("%s in a Bash line is judged like %s", (line, alone) => {
    for (const command of [inBash(line), alone]) expect([denied(command), asked(command)], command).toEqual([{ pattern: PUSH }, PUSH]);
  });

  it.each(["'status','push'", "$a", "@('log',$a)", "(Get-Content a.txt)"])("Start-Process git -ArgumentList %s meets no rule, like git with an open word", (list) => {
    const command = inBash(`Start-Process git -ArgumentList ${list}`);
    expect([denied(command), asked(command)]).toEqual([denied("git $X"), asked("git $X")]);
  });

  it("reads a start with many values once for each value", () => {
    const steps = (count: number): number => {
      const work = _recordShellRestrictionWorkForTest();
      try { expect(denied(Array.from({ length: count }, () => 'V=x; cmd /c "echo $V"').join("\n"))).toEqual({}); } finally { work.stop(); }
      return work.steps;
    };
    expect(steps(80)).toBeLessThan(steps(20) * 5);
  });

  it.each(UNREADABLE)("%s keeps open whether a rule is met", (line, word) => {
    expect(denied(line)).toEqual({ analysisRefused: true, undecided: { word, pattern: PUSH } });
    expect(asked(line)).toBe(PUSH);
    expect(evaluateShellSubject({ command: line }, [])).toMatchObject({ decision: null, analysisComplete: true });
  });

  it.each(["$X.Id", 'cmd //c "$X.bat"', "powershell -c \"ls | % { $_.Id }\"", 'powershell -c "$env:PATH"', "$X push", 'cmd //c "$X push"', 'powershell -c "$X push"', "powershell -c '& $tool push'", 'cmd //c "%TOOL% push"'])("%s leaves the program open", (line) => {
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
  it.each(["Start-Process -Wait git -ArgumentList push", "Start-Process git -ArgumentList '-C \"C:\\my dir\" push'", "Start-Process powershell -Verb RunAs -ArgumentList '-Command \"git push\"'"])("%s is read with its switches and quotes", (command) => {
    expect(answer(command).pattern).toBe("PowerShell(git push *)");
  });
  it.each(STARTED)("%s is judged like %s", (line, alone) => {
    const ask = (command: string) => evaluatePowerShellSubject({ command, exactAllowOnly: false }, rules("ask", ["PowerShell(git push *)"])).askMatch;
    for (const command of [line, alone]) expect([answer(command).pattern, ask(command)], command).toEqual(["PowerShell(git push *)", "PowerShell(git push *)"]);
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
