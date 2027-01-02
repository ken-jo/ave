import "../../__tests__/support/trusted-powershell.js";
import { withCurrentShellRuleVersion } from "../../shared/shell-rule-version.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
// Unsandboxed shell rules compare complete raw literal words; network card saves remain destination host rules.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { evaluatePowerShellSubject } from "../rules/rule-scopes.js";
import { PermissionManager, type PermissionRule } from "../permission-manager.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest } from "../sandbox-capability.js";
import { __resetSessionStoreForTest } from "../user-approval-store.js";
import { canonicalRuleSpecifier, normalizeRuleSpecifierInput, parseRuleSpecifier } from "../rules/rule-specifier.js";
import { buildShellRuleApproval, isWildcardShellRule, shellRuleCoversCommand } from "../rules/shell-rule-approval.js";
import { _recordPowerShellLexesForTest, powerShellRuleShape } from "../rules/powershell-exfiltration.js";
import { validatePermissionRule } from "../rules/rule-files.js";
import { encodeScript } from "./fixtures/encoded-command.js";

withSourceHostResources();

// #223 executable-bound startup admission: win32 launch paths cannot offer or replay an exact allow.
const UNPROVEN_STARTUP = process.platform === "win32";
const EXACT_ALLOW = UNPROVEN_STARTUP
  ? { decision: "ask", reasonCode: "shell-approval" } : { decision: "allow" };
const ORDINARY_ASK = { decision: "ask" } as const;

let dir: string;
let manager: PermissionManager;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "powershell-network-rules-")));
  const home = join(dir, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("AVE_HOME", join(dir, "state"));
  manager = new PermissionManager(join(dir, "permissions.json"));
});
afterEach(() => {
  __resetSessionStoreForTest();
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function powershell(command: string, runsSandboxed: boolean, extra: { headless?: boolean; sessionId?: string } = {}) {
  return manager.checkDetailed("powershell", "builtin", "shell", null, {
    ruleSubject: { kind: "shell", dialect: "powershell", command, cwd: dir },
    shellExecution: { runsSandboxed },
    ...extra,
  });
}

it.each(["strict", "auto", "allow"] as const)(
  "preserves live contained attendance during an automated continuation in %s mode", (mode) => {
    manager.setRules([]);
    manager.setMode(mode);
    const check = () => powershell("python3 -I -S main.py", true, { headless: false });
    const live = check();
    const continuation = turnExtensionPolicyContext.run(Object.freeze({
      allowExternalHooks: true, autonomousHostCommands: true, headless: false,
    }), check);
    expect(live.pipelineRequest?.shell?.sandboxed).toBe(true);
    expect(live.pipelineRequest?.floor).toBeUndefined();
    expect(continuation).toMatchObject({ decision: live.decision, reasonCode: live.reasonCode });
  },
);

describe("PowerShell(...) rule grammar", () => {
  it.each([
    ["PowerShell(Get-ChildItem src)", { tokens: ["Get-ChildItem", "src"], wildcard: false }],
    ["PowerShell(git status *)", { tokens: ["git", "status"], wildcard: true }],
    ["PowerShell(git commit -m 'literal message')", { tokens: ["git", "commit", "-m", "'literal message'"], wildcard: false }],
    ["PowerShell(Get-ChildItem -recurse src)", { tokens: ["Get-ChildItem", "-recurse", "src"], wildcard: false }],
  ])("parses %s", (text, expected) => {
    expect(parseRuleSpecifier(text)).toEqual({ kind: "powershell", ...expected });
    expect(canonicalRuleSpecifier(text)).toBe(text);
  });

  it("normalizes only interword spacing while preserving every word", () => {
    expect(normalizeRuleSpecifierInput("  PowerShell(Get-ChildItem   -Recurse  Src) ")).toBe("PowerShell(Get-ChildItem -Recurse Src)");
    // An alias is a different literal command name: rule identity never resolves it (it means different programs across editions).
    expect(normalizeRuleSpecifierInput("PowerShell(gci src *)")).toBe("PowerShell(gci src *)");
    // Raw program casing is a valid key and is never rewritten.
    expect(() => validatePermissionRule({ pattern: "PowerShell(Get-ChildItem src)", action: "allow" })).not.toThrow();
  });

  it.each([
    "PowerShell($env:PATH)", "PowerShell(get-content (gc x))", "PowerShell(a;b)",
    "PowerShell(a|b)", "PowerShell(@args)", "PowerShell(*)", "PowerShell()", "PowerShell(. ./x.ps1)", "PowerShell(gc a*b)",
  ])("refuses %s, which is not literal command text", (text) => {
    expect(() => parseRuleSpecifier(text)).toThrow();
  });
});

describe("PowerShell rule shape", () => {
  it("reads raw literal words and names unsupported syntax opaque", () => {
    expect(powerShellRuleShape("Get-ChildItem -Recurse src")).toEqual({ ok: true, commands: [["Get-ChildItem", "-Recurse", "src"]], opaque: null });
    expect(powerShellRuleShape("gci src | Select-Object -First 1")).toEqual({ ok: true, commands: [["gci", "src"], ["Select-Object", "-First", "1"]], opaque: null });
    expect(powerShellRuleShape("$x = gci src")).toMatchObject({ ok: true, opaque: expect.any(String) });
    // A non-literal argument stays visible as null, so a deny prefix still sees the literal words before it.
    expect(powerShellRuleShape("Remove-Item $env:TEMP")).toMatchObject({ ok: true, commands: [["Remove-Item", null]], opaque: expect.any(String) });
    expect(powerShellRuleShape("& $tool run")).toMatchObject({ ok: true, commands: [], opaque: expect.any(String) });
  });
});

describe("unsandboxed PowerShell runs unasked only on an exact PowerShell(...) rule", () => {
  it.each(["strict", "auto", "allow"] as const)("matches the raw literal form exactly in %s mode", (mode) => {
    manager.setMode(mode);
    const ordinary = mode === "allow" ? { decision: "allow", reasonCode: "allow-mode" }
      : mode === "auto" ? { decision: "ask", reasonCode: "review-required" } : ORDINARY_ASK;
    const exact = UNPROVEN_STARTUP ? ordinary : EXACT_ALLOW;
    expect(powershell("Get-ChildItem src", false)).toMatchObject(ordinary);
    manager.setRules(([{ pattern: "PowerShell(Get-ChildItem src)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell("Get-ChildItem src", false)).toMatchObject(exact);
    // Program casing and aliases retain separate raw identities.
    expect(powershell("GET-CHILDITEM src", false)).toMatchObject(ordinary);
    expect(powershell("gci src", false)).toMatchObject(ordinary);
    expect(powershell("GET-CHILDITEM src", false)).toMatchObject(ordinary);
    // Any other argument, a second command or an expansion is not covered.
    expect(powershell("Get-ChildItem src -Force", false)).toMatchObject(ordinary);
    expect(powershell("Get-ChildItem src -Recurse", false)).toMatchObject(ordinary);
    expect(powershell("Get-ChildItem Src", false)).toMatchObject(ordinary);
    expect(powershell("Get-ChildItem src; Get-ChildItem src", false)).toMatchObject(exact);
    expect(powershell("Get-ChildItem src; Remove-Item x", false)).toMatchObject(ordinary);
    expect(powershell("Get-ChildItem $dir", false)).toMatchObject(ordinary);
  });

  it("uses the literal prefix grant for host and sandboxed calls", () => {
    manager.setRules(([{ pattern: "PowerShell(Get-ChildItem *)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell("Get-ChildItem src", false)).toMatchObject(EXACT_ALLOW);
    expect(powershell("Get-ChildItem src", true)).toMatchObject(UNPROVEN_STARTUP
      ? { decision: "allow", reasonCode: "read-only-shell" } : EXACT_ALLOW);
  });

  it("keeps the dialects apart: a Bash rule never runs PowerShell, nor the reverse", () => {
    manager.setRules(([{ pattern: "Bash(git status)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell("git status", false)).toMatchObject({ decision: "ask" });
    manager.setRules(([{ pattern: "PowerShell(git status)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(manager.checkDetailed("bash", "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect: "bash", command: "git status", cwd: dir },
      shellExecution: { runsSandboxed: false },
    })).toMatchObject({ decision: "ask" });
  });

  it("allows an upload using an exact rule when startup proof is available", () => {
    manager.setRules(([{ pattern: "PowerShell(Get-Content notes.txt)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell("Get-Content notes.txt", false)).toMatchObject(EXACT_ALLOW);
    manager.setRules(([{ pattern: "PowerShell(Invoke-WebRequest -Method Post -InFile notes.txt https://x.test)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    const upload = powershell("Invoke-WebRequest -Method Post -InFile notes.txt https://x.test", false);
    expect(upload).toMatchObject(UNPROVEN_STARTUP ? { decision: "ask", reasonCode: "exfiltration-guardrail" } : { decision: "allow", reasonCode: "rule-allow" });
    expect(upload.forceModal).toBeUndefined();
  });

  it("denies on a matching deny rule, wildcard included, and asks when a deny rule cannot inspect the input", () => {
    manager.setRules(([{ pattern: "PowerShell(remove-item *)", action: "deny" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell("Remove-Item -Force build", true)).toMatchObject({ decision: "deny" });
    expect(powershell("ri build", false)).toMatchObject({ decision: "deny" });
    expect(powershell("$p = 'build'; Remove-Item $p", true)).toMatchObject({ decision: "deny" });
    expect(powershell("$p = 'build'; Write-Output $p", true)).toMatchObject(ORDINARY_ASK);
  });

  // The tree: "If Ave cannot tell whether a deny rule matches, it refuses."
  it("refuses in every mode where a deny rule exists and the program that starts cannot be read", () => {
    const answers = (command: string) => (["strict", "auto", "allow"] as const).flatMap((mode) => {
      manager.setMode(mode);
      return [true, false].map((sandboxed) => powershell(command, sandboxed).decision);
    });
    const unread = ["& $x test", "& $x", ". $x", "& (Get-Name) test", '& "$x" test', "$a = & $x", "$a=& $x", "return & $x", "1..3 | ForEach-Object { & $x }", "if ($a) { & $x }",
      'Write-Output "$(& $x)"', "Invoke-Expression $x", "$x | iex", "pwsh -NoProfile -Command $x", "C:\\tools\\pwsh.exe -File $x", "cmd /c $x", "Start-Process $x"];
    const readable = ["Get-Content $x", "Write-Output $x", "$x", "$x.Run()", "(Get-Date).Year", "$a = 1; git status", "pwsh -File build.ps1 $x", "node $x", "git $x"];
    for (const command of [...unread, ...readable]) expect(answers(command), command).toContain("allow");
    manager.setRules(([{ pattern: "PowerShell(npm test)", action: "deny" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    for (const command of unread) expect(new Set(answers(command)), command).toEqual(new Set(["deny"]));
    for (const command of readable) expect(answers(command), command).toContain("allow");
    // The rule names an argument, so an unread word in its place decides; a later or another one does not.
    for (const command of ["npm $x", "if ($a) { npm test }"]) expect(new Set(answers(command)), command).toEqual(new Set(["deny"]));
    for (const command of ["npm run $x", "npm run test $x"]) expect(answers(command), command).toContain("allow");
  });

  it("sees a denied program in the fixed text that another command runs", () => {
    manager.setMode("allow");
    const encoded = Buffer.from("npm test", "utf16le").toString("base64");
    const runs = ["iex 'npm test'", "Invoke-Expression -Command 'npm test'", "iex npm test", "'npm test' | iex", "if ($a) { iex 'npm test' }", "iex \"iex 'npm test'\"", "cmd /c npm test", "cmd.exe /c 'npm test'",
      "cmd /d /s /c 'cd sub && npm test'", "bash -c 'npm test'", "sh -lc 'cd sub; npm test'", "bash -c 'timeout 5 npm test'", "wsl npm test", "wsl -e bash -c 'npm test'", "powershell -Command npm test", "pwsh -NoProfile -c 'npm test'",
      `powershell -EncodedCommand ${encoded}`, "powershell -Command \"cmd /c 'npm test'\"", "Start-Process npm test", "Start-Process npm -ArgumentList test", "Start-Process -FilePath npm -ArgumentList 'test' -Wait", "Start-Process cmd -ArgumentList '/c npm test'",
      "Start-Process cmd '/c','npm test'"];
    const other = ["iex 'npm run build'", "iex 'Write-Output \"npm test\"'", "cmd /c echo npm test", "bash -c 'echo npm test'", "bash x.sh 'npm test'", "pwsh -File x.ps1 'npm test'", "Start-Process code -ArgumentList 'npm test'", "Write-Output 'npm test'", "'npm test' | Set-Content x"];
    for (const command of [...runs, ...other]) expect(powershell(command, true).decision, command).not.toBe("deny");
    manager.setRules(([{ pattern: "PowerShell(npm test)", action: "deny" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    const answers = [...runs, ...other].map((command) => [command, powershell(command, true).decision === "deny"]);
    expect(answers).toEqual([...runs.map((command) => [command, true]), ...other.map((command) => [command, false])]);
  });

  it("runs a headless unsandboxed call on its exact rule and denies one without", () => {
    expect(powershell("Get-ChildItem src", false, { headless: true })).toMatchObject({ decision: "deny", reasonCode: "no-approver" });
    manager.setRules(([{ pattern: "PowerShell(Get-ChildItem src)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell("Get-ChildItem src", false, { headless: true })).toMatchObject(UNPROVEN_STARTUP
      ? { decision: "deny", reasonCode: "no-approver" } : { decision: "allow" });
  });

  it("applies a session PowerShell rule to its conversation only", () => {
    manager.addSessionRule("conversation-a", "PowerShell(Get-ChildItem src)");
    expect(powershell("Get-ChildItem src", false, { sessionId: "conversation-a" })).toMatchObject(EXACT_ALLOW);
    expect(powershell("Get-ChildItem src", false, { sessionId: "conversation-b" })).toMatchObject({ decision: "ask" });
  });
});

// Security review of #223: a native program's arguments are case-sensitive data, and an alias can name a different program per edition or platform.
describe("PowerShell rule identity keeps native arguments and command names literal", () => {
  it.each([
    ["git branch -d feature", "git branch -D feature", true, true],
    ["git clean -n", "git clean -N", false, false],
    ["git push -n origin", "git push -N origin", false, true],
    ["git log -s", "git log -S", false, false],
    ["java -Dfoo=SAFE Main", "java -Dfoo=safe Main", false, false],
    ["java -Dfoo=SAFE Main", "java -dfoo=SAFE Main", false, false],
  ] as const)("keeps %s and %s as distinct raw keys but proves neither unsupported argv", (allowed, other, allowedProtected, otherProtected) => {
    const rule = `PowerShell(${allowed})`;
    expect(normalizeRuleSpecifierInput(rule)).toBe(rule);
    expect(normalizeRuleSpecifierInput(`PowerShell(${other})`)).not.toBe(rule);
    expect(buildShellRuleApproval("powershell", allowed, dir, { allow: true, deny: true }).exactRule).toBeNull();
    manager.setRules(([{ pattern: rule, action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell(allowed, false)).toMatchObject(allowedProtected ? { decision: "ask", forceModal: true } : ORDINARY_ASK);
    expect(powershell(other, false)).toMatchObject(otherProtected ? { decision: "ask", forceModal: true } : ORDINARY_ASK);
  });

  it("preserves a known cmdlet's parameter text and the value after the colon", () => {
    expect(normalizeRuleSpecifierInput("PowerShell(Get-ChildItem -Path:Foo)")).toBe("PowerShell(Get-ChildItem -Path:Foo)");
    manager.setRules(([{ pattern: "PowerShell(Get-ChildItem -Path:Foo)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell("Get-ChildItem -Path:Foo", false)).toMatchObject(EXACT_ALLOW);
    expect(powershell("Get-ChildItem -PATH:Foo", false)).toMatchObject({ decision: "ask" });
    expect(powershell("Get-ChildItem -Path:foo", false)).toMatchObject({ decision: "ask" });
  });

  it("keeps an unknown command's tokens verbatim, its name included", () => {
    expect(normalizeRuleSpecifierInput("PowerShell(MyTool -Flag X)")).toBe("PowerShell(MyTool -Flag X)");
  });

  it.each([
    ["sc", "sc config svc", "PowerShell(set-content config svc)"],
    ["curl", "curl https://x.test", "PowerShell(invoke-webrequest https://x.test)"],
    ["wget", "wget https://x.test", "PowerShell(invoke-webrequest https://x.test)"],
    ["ls", "ls src", "PowerShell(Get-ChildItem src)"],
    ["rm", "rm build", "PowerShell(remove-item build)"],
    ["cat", "cat notes.txt", "PowerShell(get-content notes.txt)"],
  ])("an allow for the cmdlet never runs %s, which is a native program in some editions", (_alias, command, cmdletRule) => {
    manager.setRules(([{ pattern: cmdletRule, action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell(command, false)).toMatchObject({ decision: "ask" });
  });

  it("an alias allow is its own literal rule, and a cmdlet deny still meets the alias", () => {
    manager.setRules(([{ pattern: "PowerShell(ls src)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell("ls src", false)).toMatchObject(EXACT_ALLOW);
    expect(powershell("Get-ChildItem src", false)).toMatchObject({ decision: "ask" });
    manager.setRules(([{ pattern: "PowerShell(remove-item *)", action: "deny" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell("rm build", true)).toMatchObject({ decision: "deny" });
  });
});

// Re-review of #223: a deny or ask rule meets every spelling of the command name (a path, `.exe`, a `Module\` qualifier, an alias on either side), so a
// deny written for a command wins over every allow on both lanes; an allow keeps the literal identity.
describe("PowerShell deny and ask rules meet every spelling of the command name", () => {
  it.each([
    ["PowerShell(git push *)", "git.exe push --force"],
    ["PowerShell(git push *)", "C:\\Git\\bin\\git.exe push"],
    ["PowerShell(git push *)", "GIT.EXE push origin"],
    // Win32 strips trailing dots from a program name.
    ["PowerShell(git push *)", "git. push --force"],
    ["PowerShell(git push *)", "git.exe. push --force"],
    // The options of git itself stand before its sub-command.
    ...["-C sub", "-c a=b", "--git-dir x/.git", "--git-dir=x/.git", "--attr-source HEAD", "-C sub -c a=b --no-pager"].map((options) => ["PowerShell(git push *)", `git ${options} push origin`]),
    ...["log", "push"].flatMap((verb) => ["--no-pager", "-C sub"].map((options) => [`PowerShell(git ${verb} *)`, `git ${options} ${verb}`])),
    ["PowerShell(remove-item *)", "Microsoft.PowerShell.Management\\Remove-Item x"],
  ])("deny %s refuses %s, sandboxed or not, over any allow", (deny, command) => {
    manager.setRules(([{ pattern: "PowerShell(git *)", action: "allow" }, { pattern: "PowerShell(remove-item *)", action: "allow" }, { pattern: deny, action: "deny" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell(command, true)).toMatchObject({ decision: "deny" });
    expect(powershell(command, false)).toMatchObject({ decision: "deny" });
    manager.setRules(([{ pattern: "PowerShell(git *)", action: "allow" }, { pattern: deny, action: "ask" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell(command, true)).toMatchObject({ decision: "ask" });
  });

  it.each([
    ["PowerShell(gci *)", "Get-ChildItem src"],
    ["PowerShell(iwr *)", "Invoke-WebRequest https://example.com"],
    ["PowerShell(ls *)", "Get-ChildItem src"],
  ])("a deny written with an alias (%s) also refuses its cmdlet (%s)", (deny, command) => {
    manager.setRules(([{ pattern: deny, action: "deny" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell(command, true)).toMatchObject({ decision: "deny" });
    expect(powershell(command, false)).toMatchObject({ decision: "deny" });
  });

  it.each(["git -C $d push", "if (1) { git -C sub push }", "git -c $pair push origin"])("deny git push refuses %s by its name", (command) => {
    manager.setRules(([{ pattern: "PowerShell(git push *)", action: "deny" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    for (const isolated of [true, false]) expect(powershell(command, isolated).reason).toContain("PowerShell(git push *)");
  });

  it.each([["git $x push", "$x"], ["git.exe (Get-Verb a) origin", "(Get-Verb a)"], ["foreach ($p in 1) { & $p push }", "$p"], ["iex $line", "$line"],
    ["Start-Process git $words", "$words"]])("%s is refused with the unread word and the rule", (command, word) => {
    manager.setRules(([{ pattern: "PowerShell(git push *)", action: "deny" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    for (const isolated of [true, false]) expect(powershell(command, isolated)).toMatchObject({ decision: "deny",
      reason: `Shell analysis could not read ${word}, so it could not check the saved deny rule PowerShell(git push *) for this command.` });
  });

  it("keeps an allow literal: a pathed or .exe spelling is not the allowed command", () => {
    manager.setRules(([{ pattern: "PowerShell(git status)", action: "allow" }, { pattern: "PowerShell(gci src)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell("git status", false)).toMatchObject(ORDINARY_ASK);
    expect(powershell("git.exe status", false)).toMatchObject({ decision: "ask" });
    expect(powershell("C:\\Git\\bin\\git.exe status", false)).toMatchObject({ decision: "ask" });
    expect(powershell("Get-ChildItem src", false)).toMatchObject({ decision: "ask" });
    manager.setRules(([{ pattern: "PowerShell(printf ready)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell("printf ready", false)).toMatchObject(EXACT_ALLOW);
    expect(powershell("printf.exe ready", false)).toMatchObject({ decision: "ask" });
    expect(powershell("C:\\tools\\printf.exe ready", false)).toMatchObject({ decision: "ask" });
  });
});

describe("PowerShell encoded code and literal rule proof", () => {
  const PAYLOAD = encodeScript("rm -rf /");
  const check = (command: string, dialect: "powershell" | "bash", runsSandboxed: boolean, headless = false) => manager.checkDetailed(dialect, "builtin", "shell", null, {
    headless,
    ruleSubject: { kind: "shell", dialect, command, cwd: dir },
    shellExecution: { runsSandboxed },
  });

  it.each(["powershell", "bash"] as const)("uses visible floors and sandbox authority (%s)", (dialect) => {
    const criticalCommand = dialect === "powershell" ? "Remove-Item -LiteralPath / -Recurse -Force" : `rm -rf '${parse(dir).root.replace(/\\/g, "/")}'`;
    for (const command of [criticalCommand, "rm -rf /", 'pwsh -Command "rm -rf /"']) {
      for (const headless of [false, true]) expect(check(command, dialect, true, headless)).toMatchObject({ decision: "deny", reasonCode: "drive-root-delete" });
    }
    for (const flag of ["-EncodedCommand", "-enc", "-e", "-ec"]) {
      const command = `pwsh -NoProfile ${flag} ${PAYLOAD}`;
      expect(check(command, dialect, true)).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
      expect(check(command, dialect, false)).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
      expect(buildShellRuleApproval(dialect, command, dir, { allow: true, deny: true }).exactRule).toBeNull();
    }
  });

  it.each(["pwsh", "pwsh-preview", "powershell", "powershell_ise", "PWSH.EXE", "PowerShell_ISE.exe"])("refuses exact encoded execution for the literal launcher %s", (launcher) => {
    const command = `${launcher} -enc ${PAYLOAD}`;
    for (const dialect of ["bash", "powershell"] as const) {
      expect(buildShellRuleApproval(dialect, command, dir, { allow: true, deny: true }).exactRule).toBeNull();
      manager.setRules(([{ pattern: `${dialect === "bash" ? "Bash" : "PowerShell"}(${command})`, action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
      expect(check(command, dialect, false)).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
      expect(check(command, dialect, true)).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
    }
  });

  it.each(["python3 -I -S -c 'print(1)'", "bash --noprofile --norc -p -c 'printf ready'", "fish --no-config -c 'printf ready'", "python3 -I -S main.py"])("refuses literal child code and file indirection without executable startup proof: %s", (command) => {
    for (const dialect of ["bash", "powershell"] as const) {
      const approval = buildShellRuleApproval(dialect, command, dir, { allow: true, deny: true });
      expect(approval.exactRule).toBeNull();
      manager.setRules(([{ pattern: `${dialect === "bash" ? "Bash" : "PowerShell"}(${command})`, action: "allow" }, { pattern: `${dialect === "bash" ? "Bash" : "PowerShell"}(rm *)`, action: "deny" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
      expect(check(command, dialect, false)).toMatchObject({ decision: "ask", reasonCode: dialect === "powershell" ? "rule-analysis-ask" : "shell-approval" });
      expect(manager.checkDetailed(dialect, "builtin", "shell", null, {
        headless: true,
        ruleSubject: { kind: "shell", dialect, command, cwd: dir },
        shellExecution: { runsSandboxed: false },
      })).toMatchObject({ decision: "deny", reasonCode: "no-approver" });
    }
  });

  it.each([
    { mode: "auto", decision: "ask", reasonCode: "review-required" },
    { mode: "allow", decision: "allow", reasonCode: "allow-mode" },
  ] as const)("uses $mode for an uninspected restriction with no matching ask", ({ mode, decision, reasonCode }) => {
    manager.setMode(mode);
    manager.setRules([withCurrentShellRuleVersion({ pattern: "PowerShell(Remove-Item *)", action: "ask" })]);
    const result = check("python3 -I -S main.py", "powershell", false);
    expect(result.pipelineRequest?.ruleAnalysisAsk).toBeDefined();
    expect(result.pipelineRequest?.rules?.ask).toBeUndefined();
    expect(result).toMatchObject({ decision, reasonCode });
  });

  it.each(["allow", "auto"] as const)("uses the contained headless %s mode for an uninspected restriction", (mode) => {
    manager.setMode(mode);
    manager.setRules([withCurrentShellRuleVersion({ pattern: "PowerShell(Remove-Item *)", action: "ask" })]);
    const result = powershell("python3 -I -S main.py", true, { headless: true });
    expect(result.pipelineRequest?.shell?.sandboxed).toBe(true);
    expect(result.pipelineRequest?.floor).toBeUndefined();
    expect(result.pipelineRequest?.ruleAnalysisAsk).toBeDefined();
    if (mode === "allow") {
      expect(result).toMatchObject({ decision: "allow", reasonCode: "allow-mode" });
    } else {
      expect(result).toMatchObject({ decision: "ask", reasonCode: "review-required", reviewer: { route: "headless" } });
      const reviewed = manager.resolveReviewedPermission(result, {
        verdict: { level: "low", reason: "Read-only fixture" },
        outcome: "fresh", cacheReason: "miss-not-found", judge: { judged: false, skip: "judge-off" },
      });
      expect(reviewed).toMatchObject({ decision: "allow", reasonCode: "reviewer-allow" });
    }
  });

  it.each(["allow", "auto"] as const)("asks directly in %s when a visible stage matches beside an opaque stage", (mode) => {
    manager.setMode(mode);
    const pattern = "PowerShell(Get-Date)";
    const rule = withCurrentShellRuleVersion({ pattern, action: "ask" as const });
    const command = "Get-Date; $x = Get-Date";
    expect(evaluatePowerShellSubject({ command, cwd: dir, exactAllowOnly: false }, [rule]))
      .toMatchObject({ decision: "ask", askMatch: pattern, analysisComplete: false });
    manager.setRules([rule]);
    const result = powershell(command, false);
    expect(result).toMatchObject({ decision: "ask", reasonCode: "rule-ask" });
    expect(result.reviewer).toBeUndefined();
  });

  it.each([
    "pwsh -enc AAAA", 'pwsh -enc "!!!!"', "pwsh –e ????",
    "pwsh -enc ('L' + 'R')", "$env:X='P'; pwsh -enc $env:X", "pwsh -enc $(Get-Content p.txt)",
    "pwsh -enc @a", "& $p -enc !!!", "wsl pwsh -enc $X", "env pwsh -enc $X", "pwsh-preview -enc $X",
    "pwsh -WorkingDirectory -c -enc AAAA", "pwsh --% -e $args",
  ])("does not prove a carrier even when its payload is unreadable: %s", (command) => {
    manager.setRules(([{ pattern: "PowerShell(pwsh *)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell(command, true)).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
    expect(powershell(command, false)).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
    expect(buildShellRuleApproval("powershell", command, dir, { allow: true, deny: true }).exactRule).toBeNull();
  });

  it("takes the analysis limit for a carrier the lexer cannot read, whatever the rule", () => {
    const command = 'pwsh -enc "AAAA';
    manager.setRules(([{ pattern: "PowerShell(pwsh *)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    for (const sandboxed of [true, false]) expect(powershell(command, sandboxed)).toMatchObject({ decision: "ask", reasonCode: "shell-analysis-limit" });
    expect(buildShellRuleApproval("powershell", command, dir, { allow: true, deny: true }).exactRule).toBeNull();
  });

  it("refuses an e-leading launcher argument even without an operand", () => {
    const command = "pwsh -EncodedCommand";
    const approval = buildShellRuleApproval("powershell", command, dir, { allow: true, deny: true });
    expect(approval.exactRule).toBeNull();
    manager.setRules(([{ pattern: `PowerShell(${command})`, action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell(command, false)).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
  });

  it("shows the literal operand without using its decoded text for permission", () => {
    const command = `pwsh -EncodedCommand ${PAYLOAD}`;
    manager.setRules(([{ pattern: `PowerShell(${command})`, action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(powershell(command, false)).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
    expect(powershell(command, true)).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
    expect(buildShellRuleApproval("powershell", command, dir, { allow: true, deny: true })).toMatchObject({
      exactRule: null, decodedCommands: ["rm -rf /"],
    });
  });

  it("keeps display decoding at the current literal launcher", () => {
    const inner = `pwsh -enc ${PAYLOAD}`;
    expect(buildShellRuleApproval("powershell", `pwsh -enc ${encodeScript(inner)}`, dir, { allow: true, deny: true }).decodedCommands).toEqual([inner]);
    expect(buildShellRuleApproval("powershell", `cmd /c "${inner}"`, dir, { allow: true, deny: true })).not.toHaveProperty("decodedCommands");
    expect(buildShellRuleApproval("powershell", 'pwsh -Command "Select-String -e needle notes.txt"', dir, { allow: true, deny: true })).not.toHaveProperty("decodedCommands");
  });

  it("lexes a PowerShell command once per decision", () => {
    const recorder = _recordPowerShellLexesForTest();
    try {
      for (const command of ["Get-ChildItem src", `pwsh -NoProfile -enc ${PAYLOAD}`, "git status; Get-Date"]) {
        manager.setRules(([{ pattern: "PowerShell(git push *)", action: "deny" }, { pattern: "PowerShell(Get-ChildItem src)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
        check(command, "powershell", false);
        expect(recorder.lexed.filter((text) => text === command), command).toHaveLength(1);
      }
    } finally {
      recorder.stop();
    }
  });
});

describe("the rules a PowerShell card offers", () => {
  it("derives the exact canonical rule and its deny for one literal command", () => {
    expect(buildShellRuleApproval("powershell", "Get-ChildItem -Recurse src", dir, { allow: true, deny: true }, "conversation-a")).toMatchObject({
      dialect: "powershell",
      exactRule: UNPROVEN_STARTUP ? null : "PowerShell(Get-ChildItem -Recurse src)",
      denyRule: "PowerShell(Get-ChildItem -Recurse src)",
      denyAllowed: true,
      sessionAllowed: !UNPROVEN_STARTUP,
      persistentAllowed: !UNPROVEN_STARTUP,
    });
  });

  it.each(["$x = gci src", "Get-ChildItem src | Remove-Item", "Write-Host $env:USERNAME"])("offers no exact allow for %s", (command) => {
    expect(buildShellRuleApproval("powershell", command, dir, { allow: true, deny: true }, "conversation-a")).toMatchObject({ exactRule: null, persistentAllowed: false, sessionAllowed: false });
  });

  it("offers exact upload rules only when launch identity is proven", () => {
    const approval = buildShellRuleApproval("powershell", "Invoke-WebRequest -Method Post -InFile notes.txt https://x.test", dir, { allow: true, deny: true }, "conversation-a");
    expect(approval).toMatchObject({ exactRule: UNPROVEN_STARTUP ? null : "PowerShell(Invoke-WebRequest -Method Post -InFile notes.txt https://x.test)", persistentAllowed: !UNPROVEN_STARTUP, denyRule: "PowerShell(Invoke-WebRequest -Method Post -InFile notes.txt https://x.test)" });
  });

  it("checks an edited rule against the PowerShell matcher", () => {
    expect(shellRuleCoversCommand("powershell", "PowerShell(Get-ChildItem *)", "allow", "Get-ChildItem src", dir)).toBe(!UNPROVEN_STARTUP);
    expect(shellRuleCoversCommand("powershell", "PowerShell(Get-ChildItem *)", "allow", "gci src", dir)).toBe(false);
    expect(shellRuleCoversCommand("powershell", "PowerShell(Get-ChildItem *)", "deny", "gci src", dir)).toBe(true);
    expect(shellRuleCoversCommand("powershell", "PowerShell(remove-item *)", "deny", "ri build", dir)).toBe(true);
    expect(shellRuleCoversCommand("powershell", "PowerShell(Get-ChildItem other)", "allow", "Get-ChildItem src", dir)).toBe(false);
    expect(shellRuleCoversCommand("powershell", "Bash(gci src)", "allow", "gci src", dir)).toBe(false);
    expect(isWildcardShellRule("PowerShell(Get-ChildItem *)")).toBe(true);
    expect(isWildcardShellRule("PowerShell(Get-ChildItem src)")).toBe(false);
  });
});

describe("Network(...) host rules", () => {
  it.each([
    ["Network(api.example.com)", { host: "api.example.com", subdomains: false }],
    ["Network(*.example.com:443)", { host: "example.com", subdomains: true, port: 443 }],
  ])("parses %s", (text, expected) => {
    expect(parseRuleSpecifier(text)).toEqual({ kind: "network", ...expected });
    expect(canonicalRuleSpecifier(text)).toBe(text);
  });

  it.each(["Network(API.example.com)", "Network(*.com)", "Network(example.com:0)", "Network(a b)", "Network()"])("refuses %s", (text) => {
    expect(() => parseRuleSpecifier(text)).toThrow();
  });

  // An address never reaches a host rule, so a rule naming one would be a silently inert deny: every address spelling is refused when parsed.
  it.each(["Network(127.0.0.1)", "Network(169.254.169.254:80)", "Network(0x7f000001)", "Network(2130706433)", "Network(127.1)", "Network(*.0.0.1)"])("refuses the address literal %s", (text) => {
    expect(() => parseRuleSpecifier(text)).toThrow(/IP address is not a host name/);
  });

  it("still accepts host names with digits", () => {
    expect(parseRuleSpecifier("Network(s3.eu-west-1.amazonaws.com)")).toMatchObject({ kind: "network" });
    expect(parseRuleSpecifier("Network(1password.com)")).toMatchObject({ kind: "network" });
  });

  it("decides a destination by deny, then ask, then allow, over user, project and session rules", async () => {
    expect(await manager.networkRuleDecision({ host: "api.example.com", port: 443 })).toBeUndefined();
    manager.setRules(([{ pattern: "Network(*.example.com)", action: "allow" }] satisfies PermissionRule[]).map(withCurrentShellRuleVersion));
    expect(await manager.networkRuleDecision({ host: "api.example.com", port: 443 })).toEqual({ decision: "allow", pattern: "Network(*.example.com)", scope: "user" });
    expect(await manager.networkRuleDecision({ host: "example.com", port: 443 })).toBeUndefined();
    await manager.addRulePersist({ pattern: "Network(api.example.com:443)", action: "ask" }, { kind: "project", projectCwd: dir });
    expect(await manager.networkRuleDecision({ host: "api.example.com", port: 443, projectCwd: dir })).toEqual({ decision: "ask", pattern: "Network(api.example.com:443)", scope: "project" });
    expect(await manager.networkRuleDecision({ host: "api.example.com", port: 443 })).toEqual({ decision: "allow", pattern: "Network(*.example.com)", scope: "user" });
    manager.addSessionRule("conversation-a", "Network(other.test)");
    expect(await manager.networkRuleDecision({ host: "other.test", port: 80, sessionId: "conversation-a" })).toEqual({ decision: "allow", pattern: "Network(other.test)", scope: "session" });
    expect(await manager.networkRuleDecision({ host: "other.test", port: 80, sessionId: "conversation-b" })).toBeUndefined();
    await manager.addRulePersist({ pattern: "Network(api.example.com)", action: "deny" }, { kind: "user" });
    expect(await manager.networkRuleDecision({ host: "api.example.com", port: 443, projectCwd: dir })).toEqual({ decision: "deny", pattern: "Network(api.example.com)", scope: "user" });
  });

  it("refuses a session rule of another kind", () => {
    expect(() => manager.addSessionRule("conversation-a", "Edit(/tmp/x)")).toThrow(/session rule must be/);
  });
});
