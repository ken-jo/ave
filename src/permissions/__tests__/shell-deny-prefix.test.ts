import { SHELL_FLOOR_INPUT_LIMIT } from "../rules/shell-floor-policy.js";
import { MAX_SHELL_ANALYSIS_TOKENS } from "../../shared/shell-analysis-limits.js";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import type { ExecutionMode } from "../../shared/permission-mode.js";
import { PermissionManager } from "../permission-manager.js";
import { cmdTextPrograms } from "../../shared/windows-native-command-operands.js";
import { SHELL_RULE_CANONICAL_VERSION } from "../../shared/shell-rule-version.js";
import { evaluatePowerShellSubject, evaluateShellSubject, shellDenyOnBoundedPrefix } from "../rules/rule-scopes.js";
import { parsePowerShellCommand } from "../rules/powershell-exfiltration.js";
import { parseShellFloorCommand } from "../rules/shell-exfiltration.js";

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "ave-shell-deny-prefix-")); });
afterEach(async () => { await cleanupTmpDir(cwd); });

it("uses the bounded deny scan once and feeds it the decision's rule scopes", () => {
  const root = join(process.cwd(), "src");
  const uses = readdirSync(root, { recursive: true, encoding: "utf8" }).map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".ts") && !file.split("/").includes("__tests__") && file !== "permissions/rules/rule-scopes.ts")
    .flatMap((file) => (readFileSync(join(root, file), "utf8").match(/\bshellDenyOnBoundedPrefix\(/g) ?? []).map(() => file));
  expect(uses).toEqual(["permissions/permission-manager.ts"]);
  const source = readFileSync(new URL("../permission-manager.ts", import.meta.url), "utf8");
  expect(source).toMatch(/shellDenyOnBoundedPrefix\(\{[\s\S]*?ruleScopes[,\s]/);
  expect(source).toMatch(/rules\.deny = deny\?\.pattern \?\? shellDeny\?\.pattern/);
});

describe.each([
  { dialect: "bash" as const, pattern: "Bash(printf *)", first: "printf ready", long: `printf${" x".repeat(MAX_SHELL_ANALYSIS_TOKENS + 50)}` },
  { dialect: "powershell" as const, pattern: "PowerShell(Write-Output *)", first: "Write-Output ready", long: `Write-Output${" 1".repeat(MAX_SHELL_ANALYSIS_TOKENS + 50)}` },
])("$dialect saved deny rules", ({ dialect, pattern, first, long }) => {
  const overBudgetTail = `date${" x".repeat(MAX_SHELL_ANALYSIS_TOKENS + 50)}`;
  const longTail = Array.from({ length: 9_000 }, () => "date x").join("; ");
  const pastLimit = { decision: "deny", reasonCode: "shell-analysis-limit" };
  const limitCard = { decision: "ask", forceModal: true, reasonCode: "shell-analysis-limit", pipelineRequest: { shellAnalysisLimited: true } };
  async function evaluate({ saveDeny = true, denyPattern = pattern, askPattern, generic = false, executionMode = "allow" }: {
    saveDeny?: boolean;
    denyPattern?: string | undefined;
    askPattern?: string;
    generic?: boolean;
    executionMode?: ExecutionMode;
  } = {}) {
    const manager = new PermissionManager(join(cwd, "permissions.json"));
    manager.setMode(executionMode);
    if (generic) manager.setRules([{ pattern: dialect, action: "deny" }]);
    if (saveDeny) await manager.addRulePersist({ pattern: denyPattern, action: "deny" }, { kind: "user" });
    if (askPattern !== undefined) await manager.addRulePersist({ pattern: askPattern, action: "ask" }, { kind: "user" });
    return (command: string, headless = false) => manager.checkDetailed(dialect, "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect, command, cwd },
      shellExecution: { runsSandboxed: true },
      headless,
    });
  }

  it.each([overBudgetTail, longTail].map((tail, index) => ({ tail, limit: index === 0 ? "token" : "input" })))(
    "checks a saved deny before approval at the $limit limit", async ({ tail }) => {
      expect((await evaluate())(`${first}; ${tail}`)).toMatchObject(
        dialect === "bash" ? { decision: "deny", reasonCode: "rule-deny" } : pastLimit,
      );
    },
  );

  if (dialect === "powershell") {
    const tokenFiller = " x".repeat(MAX_SHELL_ANALYSIS_TOKENS + 50);
    const inputFiller = ` ${"x".repeat(SHELL_FLOOR_INPUT_LIMIT)}`;
    const escapedVariableStart = `\${a\`};b`;
    const quotedExpansionStart = `"\${a";b`;
    const escapedVariableTokenLimit = `${escapedVariableStart}${tokenFiller}}; Write-Output s`;
    const quotedExpansionInputLimit = `${quotedExpansionStart}${inputFiller}}" | Write-Output s`;
    it.each([
      { shape: "an escaped brace at the token limit before a later command", command: escapedVariableTokenLimit },
      { shape: "a quote inside a braced expansion at the token limit before a later command", command: `${quotedExpansionStart}${tokenFiller}}"; Write-Output s` },
      { shape: "a quote inside a braced expansion at the input limit before a pipeline stage", command: quotedExpansionInputLimit },
      { shape: "an escaped brace at the input limit inside an argument", command: `date ${escapedVariableStart}${inputFiller}}` },
      { shape: "a quote inside a braced expansion at the input limit inside an argument", command: `date ${quotedExpansionStart}${inputFiller}}"` },
    ])("refuses $shape with a saved deny", async ({ command }) => {
      const withDeny = await evaluate({ executionMode: "strict" });
      expect(withDeny(command)).toMatchObject(pastLimit);
    });

    it.each(["strict", "auto", "allow"] as const)("asks in %s mode at either limit without a saved deny", async (executionMode) => {
      const withoutDeny = await evaluate({ saveDeny: false, executionMode });
      expect(withoutDeny(escapedVariableTokenLimit)).toMatchObject(limitCard);
      expect(withoutDeny(quotedExpansionInputLimit)).toMatchObject(limitCard);
    });

    const unsupportedQuote = { shape: "an unsupported quote delimiter", command: "echo ‘hi’", denyPattern: "PowerShell(Get-Date *)" };
    // Without a saved deny, a lexer refusal takes the analysis limit.
    describe.each<{ shape: string; command: string; denyPattern?: string }>([
      { shape: "an escaped brace in a variable name", command: `${escapedVariableStart}}; Write-Output s` },
      { shape: "a quote in a braced expansion", command: `${quotedExpansionStart}}"; Write-Output s` },
      unsupportedQuote,
    ])("unreadable command with $shape", ({ command, denyPattern }) => {
      it.each(["strict", "auto", "allow"] as const)("refuses in %s mode with a saved deny", async (executionMode) => {
        const withDeny = await evaluate({ executionMode, denyPattern });
        const result = withDeny(command);
        expect(result).toMatchObject(pastLimit);
        expect(result.pipelineRequest?.rules).not.toHaveProperty("ask");
        expect(result.forceModal).toBeUndefined();
        expect(result.reviewer).toBeUndefined();
      });

      it("asks in default mode without a saved deny", async () => {
        const withoutDeny = await evaluate({ saveDeny: false, executionMode: "strict" });
        expect(withoutDeny(command)).toMatchObject({ decision: "ask", reasonCode: "shell-analysis-limit" });
      });

      it("asks in allow mode without a saved deny", async () => {
        const withoutDeny = await evaluate({ saveDeny: false });
        expect(withoutDeny(command)).toMatchObject({ decision: "ask", reasonCode: "shell-analysis-limit" });
      });
    });

    it("decides a line with a redirection like the line without it", async () => {
      for (const saveDeny of [false, true]) for (const [executionMode, expected] of [["strict", { decision: "ask", reasonCode: "shell-approval" }], ["allow", { decision: "allow", reasonCode: "allow-mode" }]] as const) {
        expect((await evaluate({ saveDeny, executionMode, denyPattern: "PowerShell(Get-Date *)" }))("echo hi > out.txt"), executionMode).toMatchObject(expected);
      }
    });

    it.each(["strict", "auto", "allow"] as const)("refuses in %s mode without evidence from an unrelated saved ask", async (executionMode) => {
      const check = await evaluate({ executionMode, denyPattern: unsupportedQuote.denyPattern, askPattern: "PowerShell(Get-Location *)" });
      const result = check(unsupportedQuote.command);
      expect(result).toMatchObject(pastLimit);
      expect(result.pipelineRequest?.rules).not.toHaveProperty("ask");
      expect(result.forceModal).toBeUndefined();
      expect(result.reviewer).toBeUndefined();
    });

    it.each([" |\n  ", "\n  | ", " ||\n  "])("refuses an over-budget first statement across %j", async (separator) => {
      const check = await evaluate();
      expect(check(`date${separator}${overBudgetTail}`)).toMatchObject(pastLimit);
      expect(check(`date; date${separator}${overBudgetTail}`)).toMatchObject(pastLimit);
    });

    it.each([
      { tail: overBudgetTail, limit: "token" },
      { tail: `date ${"x".repeat(SHELL_FLOOR_INPUT_LIMIT)}`, limit: "input" },
    ])("refuses at the $limit limit even with a completed statement", async ({ tail }) => {
      const check = await evaluate();
      expect(check(`${first}; ${tail} # it’s a comment`)).toMatchObject(pastLimit);
      expect(check(`Write-Output ‘ready’; ${tail}`))
        .toMatchObject({ decision: "deny", reasonCode: "shell-analysis-limit" });
      expect(check(`date; Write-Output ‘open; ${tail}`))
        .toMatchObject({ decision: "deny", reasonCode: "shell-analysis-limit" });
    });

    it.each([
      { position: "leading comment", command: `# it’s a comment\n${first}\n${overBudgetTail}` },
      { position: "inline comment", command: `${first} # it’s a comment\n${overBudgetTail}` },
      { position: "double-quoted string", command: `Write-Output "it’s ready"; ${overBudgetTail}` },
      { position: "single-quoted string", command: `Write-Output 'say “ready”'; ${overBudgetTail}` },
    ])("refuses an over-limit command with a typographic quote in the $position", async ({ command }) => {
      expect((await evaluate())(command)).toMatchObject(pastLimit);
    });

    it("refuses at the input limit with a typographic quote after a completed statement", async () => {
      expect((await evaluate())(`${first}; date ‘${"x".repeat(SHELL_FLOOR_INPUT_LIMIT)}`)).toMatchObject(pastLimit);
    });
  } else {
    it.each([
      { construct: "quoted text", statement: (tail: string) => `echo "a\\"; printf hidden"${tail}` },
      { construct: "parameter expansion", statement: (tail: string) => `echo "\${value:-a\\}; printf hidden}"${tail}` },
      { construct: "quoted heredoc", statement: (tail: string) => `{ cat <<'END'\n; printf hidden\nEND\necho${tail}\n}` },
      { construct: "command substitution", statement: (tail: string) => `echo "$(echo a\\); printf hidden)"${tail}` },
    ])("uses only complete statements around $construct", async ({ statement }) => {
      const check = await evaluate();
      const tokenLimited = statement(" x".repeat(MAX_SHELL_ANALYSIS_TOKENS + 50));
      const inputLimited = statement(` ${"x".repeat(SHELL_FLOOR_INPUT_LIMIT)}`);
      expect(check(tokenLimited)).toMatchObject(pastLimit);
      expect(check(inputLimited)).toMatchObject(limitCard);
      expect(check(`${first}; ${tokenLimited}`)).toMatchObject({ decision: "deny", reasonCode: "rule-deny" });
      expect(check(`${first}; ${inputLimited}`)).toMatchObject({ decision: "deny", reasonCode: "rule-deny" });
    });
  }

  it("preserves the merge-base refusal when the first statement exhausts the token budget", async () => {
    const check = await evaluate();
    expect(check(first)).toMatchObject({ decision: "deny", reasonCode: "rule-deny", reason: pattern });
    for (const headless of [false, true]) {
      expect(check(long, headless)).toMatchObject({ decision: "deny", reasonCode: "shell-analysis-limit" });
    }
  });

  it("takes a generic deny before the exhausted dialect deny check", async () => {
    expect((await evaluate({ generic: true }))(long)).toMatchObject({ decision: "deny", reasonCode: "rule-deny", reason: dialect });
  });

  it("keeps complete commands equivalent to the full evaluator", () => {
    const rules = [{ pattern, action: "deny" as const, shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }];
    for (const command of [first, `date; ${first}`, "date", dialect === "bash" ? "printf 'two words'" : "echo 'two words'"]) {
      const subject = { command, cwd, exactAllowOnly: false };
      const expected = dialect === "bash" ? evaluateShellSubject(subject, rules) : evaluatePowerShellSubject(subject, rules);
      const parsed = dialect === "bash" ? { parsed: parseShellFloorCommand(command) }
        : { parsedPowerShell: parsePowerShellCommand(command) };
      const input = { command, dialect, cwd, ruleScopes: [[], rules, []] };
      expect(shellDenyOnBoundedPrefix(input).pattern).toBe(expected.decision === "deny" ? expected.pattern : undefined);
      expect(shellDenyOnBoundedPrefix({ ...input, ...parsed })).toEqual(shellDenyOnBoundedPrefix(input));
    }
  });

  it("applies the dialect's limit policy when the deny target occurs after the bound", async () => {
    expect((await evaluate())(`date; ${overBudgetTail}; ${first}`))
      .toMatchObject(dialect === "bash" ? limitCard : pastLimit);
  });

  it("keeps the outer parse cap even when the first statement would be denied", async () => {
    expect((await evaluate())(`${first}; ${longTail.repeat(10)}`)).toMatchObject(
      dialect === "powershell"
        ? { decision: "deny", reasonCode: "shell-analysis-limit" }
        : { decision: "ask", forceModal: true, reasonCode: "shell-analysis-limit" },
    );
  });
});

describe("a saved deny rule and the program that cmd starts", () => {
  const denyLine = (command: string) => shellDenyOnBoundedPrefix({ command, dialect: "powershell", cwd,
    ruleScopes: [[{ pattern: "PowerShell(git push *)", action: "deny", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]] });
  const deny = (text: string) => denyLine(`cmd /c '${text.replaceAll("'", "''")}'`);
  const denied = { pattern: "PowerShell(git push *)" };

  it.each([
    "git push", "\"git\" push", "\"git.exe\" push", "g\"it\" push", "\"C:\\a b\\git.exe\" push", "a\" \"b\\git.exe push", ",git push", ";git push", "=git push", "(git push)", "(;git push)", "@git push",
    ";@git push", "echo a&;git push", "echo a & \"git\" push", "call git push", "call;git push", "cmd /c ;git push", "cmd /c \"git\" push", "cmd /c \"git push\"", "cmd /s/c git push", "cmd/c git push", "C:/W/cmd.exe /c node & git push", "\"C:/a b/cmd.exe\" /d/c ;git push",
    ">x git push", "2>nul git push", "<nul git push", "git >x push", ">\"a b\" \"git\" push", "git push %x%", "git\tpush --force", "C:\\tools/git push", "\"git push\"",
    // Behind a word of cmd's own.
    ...["if exist a", "if 1==1", "if /i not a EQU b", "if not \"%x%\"==\"\"", "if exist a (echo a) else", "for %i in (1) do", "start", "start \"my title\" /b", "start /wait \"\"", "start /min /b /low \"my title\" /wait", "start /d \"C:\\a b\" \"\""]
      .flatMap((front) => ["git push", "@git push", ";git push", ",git push", "@\"git\" push", "git,push", "git;push", "(git push)", "cmd /c git push", "\"C:\\a b\\git.exe\" push"].map((text) => `${front} ${text}`)),
    // A second cmd reads the text once more, without the first `^`.
    "cmd /c echo a^&git push", "start /b cmd /c echo a^&git push", "cmd /c \"echo a\" ^& git push", "echo a^&git push | more", "echo b | echo a^&git push", "(echo a^&git push) | more", "cmd /c cmd /c echo a^^^&git push",
    "start /d \"C:\\a b\" git push", "start /d \"C:\\a b\" ;git push",
    "if exist a,git push", "if exist a;git push",
  ])("denies cmd /c '%s'", (text) => expect(deny(text)).toEqual(denied));

  it.each([["md \"a (1)\" D:\\x", [["md", "a (1)", "D:\\x"]]], ["md a (1) D:\\x", [["md", "a", "(1)", "D:\\x"]]], ["(md a) & md \"D:\\(b)\"", [["md", "a"], ["md", "D:\\(b)"]]]])(
    "keeps the brackets in the arguments of %s", (text, commands) => expect(cmdTextPrograms([text])).toEqual({ commands, exact: true }));

  it.each(["cmd /d /c 'git push'", "cmd /d/c 'git push'", "cmd /s/c git push", "cmd '/c git push'", "cmd /r git push", "cmd /c \"for /f %i in ('git push') do echo %i\"",
    "cmd /c \"for /f %i in ('echo a ^& git push') do echo %i\""])("reads the switches of %s", (command) =>
    expect(denyLine(command)).toEqual(denied));

  it.each(["%x% push", "%x%git push origin", "echo a & %x% push", "^g%x% a"])("does not pass cmd /c '%s', whose program it cannot name", (text) => expect(deny(text)).toMatchObject({ analysisRefused: true }));

  it.each(["$env:x = '& git push'; cmd /c 'echo %x%'", "Set-Item env:x '& git push'; cmd /c 'echo %x%'", "cmd /c 'set x=^& git push& call echo %x%'", "cmd /c 'set x=^& git push& cmd /c echo %x%'", "cmd /c 'set x=^&git& echo %x% push | more'",
    "cmd /v:on /c 'set x=^& git push& cmd /c echo !x!'", "$n = 'x'; Set-Item env:$n '& git push'; cmd /c 'echo %x%'"])(
    "does not pass %s, which gives the value itself", (command) => expect(denyLine(command)).toMatchObject({ analysisRefused: true }));

  it.each([
    "git status", "\"git\" status", ";git status", ">x git status", "if exist a git status", "echo git push", "npm run \"git push\"", "git commit -m \"git push\"", "start \"\" npm run dev", "dir/b src",
    "git commit -m \"fix (git push) docs\"", "echo \"see (git push) here\"", "npm run \"a (git push)\"", "echo \"a & git push\"", "echo %PATH%", "set FOO=1 && echo %FOO%", "set PATH=%PATH%;x && node x.js", "git log --pretty=format:%h", "git diff HEAD^", "git commit -m \"100% done\"",
    "./gradlew build", "\"C:/Program Files/nodejs/node.exe\" x.js", "if exist \"C:\\a b\" echo x", "start cmd", "echo a^&git push", "cmd /c \"echo a^&git push\"", "start \"\" \"C:\\a b\\x.html\"", "for %f in (*.txt) do @echo %f",
  ])("leaves cmd /c '%s' alone", (text) => expect(deny(text)).toEqual({ unreadable: true }));

  it.each(["cmd /d/c dir", "cmd /s/c dir", "cmd /cdir", "cmd \"/c dir\"", "cmd /q", "cmd /r dir", "$env:CI = '1'; cmd /c 'echo %PATH%'"])("leaves %s alone", (command) =>
    expect(denyLine(command)).toEqual({ unreadable: true }));

  describe("a program in a folder that is known only when cmd runs", () => {
    it.each([
      "%CD%\\git.exe push", "call %CD%\\git.exe push", "\"%ProgramFiles%\\Git\\bin\\git.exe\" push", "\"%ProgramFiles(x86)%\\Git\\bin\\git\" push", "if %ERRORLEVEL% neq 0 %CD%\\git push",
      "for %f in (*.ts) do %CD%\\git push", "\"%SystemRoot%\\System32\\cmd.exe\" /c git push", "echo a | %CD%\\git push", "g^it push",
    ])("denies cmd /c '%s'", (text) => expect(deny(text)).toEqual(denied));

    it.each([
      "call %CD%\\b.bat", "%CD%\\b.bat x", "\"%ProgramFiles%\\Git\\bin\\git.exe\" status", "\"%ProgramFiles(x86)%\\x\\b.exe\" a", "npm test & if %ERRORLEVEL% neq 0 exit 1",
      "if not exist %TEMP%\\a mkdir %TEMP%\\a", "for %f in (*.ts) do echo %f", "for %f in (*.ts) do %CD%\\b.bat %f", "ver>%TEMP%\\a", "g^it status",
    ])("leaves cmd /c '%s' alone", (text) => expect(deny(text)).toEqual({ unreadable: true }));

    it.each([
      "%X% a", "%ComSpec% /c dir", "for %c in (git) do %c push", "%CD%\\%X% a", "%CD%\\g%X% a", "\"%CD%\\%X%\" a", "%CD%\\!X! a", "!X!\\b.bat", "%CD%/b.bat a", "%CD:\\=x%\\b.bat",
      // The variable of `for` may hold the program, also where its letter begins a longer name.
      "for %d in (a) do %d\\b.bat", "for %d in (a) do %de%\\b.bat", "for /f %c in (a) do %de%\\b.bat", "for %d in (a) do cmd /c \"%de%\\b.bat\"",
    ])("does not pass cmd /c '%s'", (text) => expect(deny(text)).toMatchObject({ analysisRefused: true }));

    it.each([
      "$env:X = 'git push &'; cmd /c '%X%\\b.bat'", "cmd /c 'set X=git push ^&& call %X%\\b.bat'", "Set-Location 'a&git push&'; cmd /c '%CD%\\b.bat'",
    ])("does not pass %s, which gives the folder itself", (command) => expect(denyLine(command)).toMatchObject({ analysisRefused: true }));

    it("leaves a folder alone that the command only enters", () => expect(denyLine("Set-Location src; cmd /c '%CD%\\b.bat & echo a'")).toEqual({ unreadable: true }));
  });
});

describe("rules and the commands a text starts", () => {
  const push = "git push origin";
  const SHOWN = {
    bash: [push, `f() { ${push}; }; f`, `if true; then ${push}; fi`, `(${push})`, `for x in a; do ${push}; done`, `echo "$(${push})"`],
    powershell: [push, `function f { ${push} }; f`, `if (1) { ${push} }`, `try { ${push} } catch {}`, `$(${push})`, `& { ${push} }`, `. { ${push} }`, `& { param($a = 1) ${push} }`, `& { if (1) { [void](${push}) } }`, `& { if(1){ ${push} }else{ -not(1) } }`, `& { [Alias('p')]param() ${push} }`, `& { [CmdletBinding()] param() ${push} }`, `function f { [CmdletBinding()] param() ${push} }; f`, `$p = { ${push} }; & $p`, `1 | ForEach-Object { ${push} }`,
      `foreach ($x in 1) { ${push} }`, `iex '${push}'`, `'${push}' | iex`, `cmd /c ${push}`, `powershell -Command '${push}'`, `Start-Process git -ArgumentList push,origin`],
  } as const;
  const HIDDEN = ["& $program origin", "git $verb origin", "iex $text", "powershell -Command $text", "& { git }.ToString() push origin", "& { param($p) & $p push origin } git",
    "& { [scriptblock]::Create('git push origin').Invoke() }", "& { $block.Invoke() }",
    "& { git }?.ToString() push origin", "& { git }?[0] push origin", `& { $x.\${member}('git push origin') }`, "& { $x.$member(1) }", "& { $x.('Invoke')() }", "& { $x?.Invoke() }", "& { $x.Invoke{1} }",
    "& { $x. Member(1) }", "& { $x. First. Member(1) }", "& { $x.\nMember(1) }", "& { $x. <# c #> Member(1) }", "& { $x?. Member(1) }", "& { $x. Exit(1) }", "& { $x.\nProcess(1) }",
    "& { [Some.Type]:: Member(1) }", "& { [Some.Type]::\nMember(1) }", "& { [Some.Type]:: <# c #> Member(1) }", "& { $x. Member{1} }", "& { $x.('Member'){1} }", "& { other(1) }"];
  const decide = async (dialect: "bash" | "powershell", command: string, mode: ExecutionMode, headless: boolean, rule?: { pattern: string; action: "allow" | "ask" | "deny" }) => {
    const manager = new PermissionManager(join(cwd, "permissions.json"));
    manager.setMode(mode);
    if (rule !== undefined) manager.setRules([rule]);
    return manager.checkDetailed(dialect, "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect, command, cwd }, shellExecution: { runsSandboxed: true }, headless }).decision;
  };
  const rows = (["bash", "powershell"] as const).flatMap((dialect) => SHOWN[dialect].map((command) => ({ dialect, command, pattern: `${dialect === "bash" ? "Bash" : "PowerShell"}(git push *)` })));

  it.each(rows)("meets $command in $dialect with an ask and with a deny", async ({ dialect, command, pattern }) => {
    for (const mode of ["strict", "auto", "allow"] as const) {
      expect(await decide(dialect, command, mode, false, { pattern, action: "ask" }), mode).toBe("ask");
      expect(await decide(dialect, command, mode, true, { pattern, action: "ask" }), mode).toBe(await decide(dialect, push, mode, true, { pattern, action: "ask" }));
      for (const headless of [false, true]) expect(await decide(dialect, command, mode, headless, { pattern, action: "deny" }), mode).toBe("deny");
    }
  });

  it.each([...SHOWN.powershell.flatMap((command) => ["2>&1", "> out.txt", "*>$null", "| Out-Null"].map((end) => `${command} ${end}`)), `Write-Output 1 > "$(${push})"`, `2>&1 ${push}`])("meets %s as it meets the line without its end", async (command) => {
    for (const action of ["ask", "deny"] as const) expect(await decide("powershell", command, "allow", false, { pattern: "PowerShell(git push *)", action })).toBe(action);
  });

  it.each(["git status 2>&1", "npm test > out.txt"])("keeps a deny rule for another command away from %s", async (command) => {
    expect(await decide("powershell", command, "allow", false, { pattern: "PowerShell(git push *)", action: "deny" })).toBe("allow");
  });

  it.each(['& "$dir/git" $verb origin', '& "$dir/"$name push origin'])("does not pass %s, whose program stays open", async (command) => {
    expect(await decide("powershell", command, "allow", false, { pattern: "PowerShell(git push *)", action: "deny" })).toBe("deny");
  });

  it("does not take the number of a stream for an argument", async () => {
    expect(await decide("powershell", `${push} 2>&1`, "allow", false, { pattern: "PowerShell(git push origin)", action: "ask" })).toBe("ask");
    expect(await decide("powershell", `${push} 2`, "allow", false, { pattern: "PowerShell(git push origin)", action: "ask" })).toBe("allow");
  });

  it.each(HIDDEN)("asks for %s where an ask may meet it, and refuses it where a deny may", async (command) => {
    expect(await decide("powershell", command, "allow", false, { pattern: "PowerShell(git push *)", action: "ask" })).toBe("ask");
    expect(await decide("powershell", command, "allow", false, { pattern: "PowerShell(git push *)", action: "deny" })).toBe("deny");
  });

  it.each([...SHOWN.powershell.slice(1), ...HIDDEN])("gives %s nothing from an allow that names only the inner command", async (command) => {
    const parsed = parsePowerShellCommand(command);
    expect(evaluatePowerShellSubject({ command: parsed, cwd, exactAllowOnly: false }, [{ pattern: "PowerShell(git push *)", action: "allow" }]).decision).toBeNull();
    for (const mode of ["strict", "auto", "allow"] as const) {
      expect(await decide("powershell", command, mode, false, { pattern: "PowerShell(git push *)", action: "allow" }), mode).toBe(await decide("powershell", command, mode, false));
    }
  });

  it.each(SHOWN.powershell)("leaves %s alone where the rule names another command", async (command) => {
    for (const action of ["ask", "deny"] as const) {
      const other = await decide("powershell", command, "allow", false, { pattern: "PowerShell(git fetch *)", action });
      // `& $p` and the list handed to Start-Process name no program Ave can read, so any rule may meet them.
      expect(other).toBe(/& \$p$|^Start-Process/u.test(command) ? action : await decide("powershell", command, "allow", false));
    }
  });

  const GIT = String.raw`"$env:ProgramFiles\Git\bin\git.exe"`;
  const met = async (command: string, program: string, action: "ask" | "deny") =>
    await decide("powershell", command, "allow", false, { pattern: `PowerShell(${program} *)`, action });

  it.each([
    '& "$PWD/x.ps1"', String.raw`. "$PWD\x.ps1"`, String.raw`. $PSScriptRoot\x.ps1 a`, String.raw`& "$(hostname)\x.ps1"`, `& ${GIT} status`, `$a = & ${GIT} status`,
    `Start-Process ${GIT} status`, `Start-Process -Wait -FilePath ${GIT} status`, String.raw`& "$d\cmd.exe" /c "git status"`,
    `& ${GIT.slice(1, -1)} status`, '$a = & "$PWD/x.ps1"', '$a = & "git" status',
  ])("lets %s run under rules for other programs", async (command) => {
    const free = await decide("powershell", command, "allow", false);
    const cut = (action: "ask" | "deny") => ["git push", "rm"].map((program) => ({ pattern: `PowerShell(${program} *)`, action }));
    expect(evaluatePowerShellSubject({ command, cwd, exactAllowOnly: false }, cut("ask")).decision).toBeNull();
    const deny = shellDenyOnBoundedPrefix({ command, dialect: "powershell", cwd, ruleScopes: [cut("deny")] });
    expect([deny.pattern, deny.analysisRefused]).toEqual([undefined, undefined]);
    for (const program of ["git push", "rm"]) for (const action of ["ask", "deny"] as const) expect(await met(command, program, action), `${program} ${action}`).toBe(free);
  });

  it.each([
    [`& ${GIT} push`, "git push"], [String.raw`& $env:ProgramFiles\Git\bin\git.exe push`, "git push"], [`$a = & ${GIT} push`, "git push"],
    [`Start-Process ${GIT} push`, "git push"], [`Start-Process -Wait -FilePath ${GIT} push`, "git push"],
    [String.raw`& "$d\cmd.exe" /c "git push"`, "git push"], [String.raw`& "$(git push)\x.exe"`, "git push"], [String.raw`& "$m\Remove-Item" a`, "rm"],
    ['$a = & "git" push origin', "git push"], ['$a = & "C:/b/git.exe" push origin', "git push"], ["$a = & 'git' push origin", "git push"], ['$a = & "$dir/git.exe" push origin', "git push"],
    ["& $dir/git push origin", "git push"], ['$a = & "cmd" /c "git push"', "git push"], ['& "$dir/git" $verb origin', "git push"],
  ])("meets the known name in %s with the rule for %s", async (command, program) => {
    for (const action of ["ask", "deny"] as const) expect(await met(command, program, action)).toBe(action);
  });

  it.each([
    String.raw`& "$PWD\$x"`, "& $x", '$a = & "$x"', String.raw`& "$x\"`, String.raw`& "$x\.."`, String.raw`& "$x\g*t"`, String.raw`& $x.y\git.exe`, String.raw`& "$(a \b)"`,
    "Start-Process $x", String.raw`Start-Process -ArgumentList "-f" "$x\a"`, String.raw`Start-Process "$d\a.exe" $b`, String.raw`& "$d\pwsh.exe" $y`, String.raw`iex "$PWD\b"`,
    '& "$dir/$name" push origin', '& "$dir/git$name" push origin', '& "$dir/$(Get-Name a/b)" push', '& "$dir/GIT~1" push origin', '$a = & "$dir/$name" push',
    // cmd reads the value again, so a folder name can hold a command.
    String.raw`cmd /c "$PWD\b.bat"`, String.raw`cmd /c "$PSScriptRoot\b.bat"`, String.raw`cmd /d /c "$env:X\git.exe" push`,
    String.raw`cmd /c "$x\b.bat"`, String.raw`cmd /c "x $PWD\b.bat"`, String.raw`$env:X = 'git push&'; cmd /c "$env:X\b.bat"`,
    String.raw`for (;; $env:X = 'git push&') { cmd /c "$env:X\b.bat" }`, String.raw`cmd /c "$env:X\b.bat" "$($env:X = 'git push&')"`,
  ])("keeps every rule on %s, whose program stays open", async (command) => {
    for (const program of ["git push", "rm"]) for (const action of ["ask", "deny"] as const) expect(await met(command, program, action), `${program} ${action}`).toBe(action);
  });

  it("stops cmd in a working folder whose name holds a command", () => {
    const ruleScopes = [[{ pattern: "PowerShell(git push *)", action: "deny" as const }]];
    const input = { command: String.raw`cmd /c "$PWD\b.bat"`, dialect: "powershell" as const, cwd: join(cwd, "a&git push origin&b"), ruleScopes };
    expect(shellDenyOnBoundedPrefix(input)).toEqual({ analysisRefused: true, undecided: { pattern: "PowerShell(git push *)", word: String.raw`"$PWD\b.bat"` } });
  });

  it("takes only the quoted text behind the call for a program", async () => {
    const other = (word: string) => `"${word}" | Out-File y; $a = & "node" x.js`;
    for (const action of ["ask", "deny"] as const) {
      expect(await decide("powershell", other("git"), "allow", false, { pattern: "PowerShell(git)", action })).toBe(await decide("powershell", other("git"), "allow", false));
      expect(await decide("powershell", other("git"), "allow", false, { pattern: "PowerShell(node *)", action })).toBe(action);
      expect(await decide("powershell", 'return & "git" push', "allow", false, { pattern: "PowerShell(git push *)", action })).toBe(action);
      expect(await decide("powershell", 'throw & "git" push', "allow", false, { pattern: "PowerShell(git push *)", action })).toBe(action);
      expect(await decide("powershell", 'exit & "git" push', "allow", false, { pattern: "PowerShell(git push *)", action })).toBe(action);
    }
  });
});
