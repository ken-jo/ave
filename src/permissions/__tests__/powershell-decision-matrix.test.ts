import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir, removeLinkOnly } from "../../__tests__/support/tmp-dir-teardown.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { POWERSHELL_COMMAND_NAME_ROWS, POWERSHELL_UNICODE_SEPARATORS } from "../../__tests__/support/powershell-command-name-rows.js";
import { decidePermission } from "../decision-pipeline.js";
import { _powerShellCommandNamesForTest, type TOKEN_REASONS } from "../rules/powershell-exfiltration.js";
import { buildHostShellExecutionPlan } from "../host-shell-execution-plan.js";
import { PermissionManager } from "../permission-manager.js";
import { __issueHostShellExecutionPlanForTest } from "../sandbox-capability.js";

// POSIX startup proof depends on a protected pwsh install; pin it so every host classifies the same route.
vi.mock("../../shared/powershell-executable.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../shared/powershell-executable.js")>(),
  resolveTrustedPowerShellExecutable: (platform: NodeJS.Platform) =>
    platform === "win32" ? null : { executable: "/usr/local/microsoft/powershell/7/pwsh", kind: "pwsh" },
}));

// decision/reasonCode/floor/pipeline outcome.
const ASK = "ask/shell-approval/-/ask";
const ALLOW = "allow/allow-mode/-/allow";
const SANDBOX = "allow/sandboxed-shell/-/sandbox-auto";
const READ_ONLY = "allow/read-only-shell/-/allow";
const PROTECTED = "ask/protected-path/protected-path/ask-forced";
const ESCAPE = "ask/project-escape/project-escape/ask-forced";

// Every PowerShell classifier change must keep this whole matrix. Columns: win32 default, win32 allow, darwin default,
// darwin allow, on the sandboxed route (issued MXC plan on win32, the sandbox runtime on darwin). Rows marked `main:` are this
// branch's intended deltas from main 5c2ca0868 (`=` is unchanged): pinned MXC startup, providers and relative streams
// unproven (row 148), FileSystem-qualified and stream-suffixed paths kept under the floor.
const MATRIX: readonly (readonly [string, string, string, string, string])[] = [
  ["Set-Content -Path x.txt -Value y", SANDBOX, SANDBOX, SANDBOX, SANDBOX], // main: ASK, ALLOW, =, =
  ["mkdir d", SANDBOX, SANDBOX, SANDBOX, SANDBOX], // main: ASK, ALLOW, =, =
  ["New-Item -ItemType Directory -Path d", SANDBOX, SANDBOX, SANDBOX, SANDBOX], // main: ASK, ALLOW, ASK, ALLOW
  ["Copy-Item src out -Recurse", SANDBOX, SANDBOX, SANDBOX, SANDBOX], // main: ASK, ALLOW, =, =
  ["Get-Content x.txt", READ_ONLY, READ_ONLY, SANDBOX, SANDBOX], // main: ASK, ALLOW, =, =
  ["Set-Content -Path up/outside.txt -Value y", ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  // pwsh on Linux and macOS reads `\` as a separator too. main on a POSIX host: SANDBOX in every column.
  [String.raw`Remove-Item up\x`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  [String.raw`Set-Content up\x -Value a`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  [String.raw`Copy-Item a up\x`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  [String.raw`Remove-Item sub\..\up\x`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  ["Set-Content -Path C:/outside/x.txt -Value y", SANDBOX, SANDBOX, SANDBOX, SANDBOX], // main: ASK, ALLOW, =, =
  ["Set-Content -Path ~/x.txt -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Set-Content -Path .git/config -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Set-Content -Path .agents/commands/a:b.md -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Set-Content -Path .git/x:y -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path .git\hooks\pre-commit:s -Value y`, PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path $env:TEMP\x -Value y`, ASK, ALLOW, PROTECTED, PROTECTED],
  ["Set-Content -Path ${env:X} -Value y", ASK, ALLOW, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path HKCU:\Soft* -Value y`, ASK, ALLOW, PROTECTED, PROTECTED],
  [String.raw`Remove-Item -Path HKCU:\Soft*`, PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Set-Content -Path HKCU`:\\Soft\\x -Value y", ASK, ALLOW, PROTECTED, PROTECTED],
  ["Remove-Item -Path *.txt", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Get-Content *.csv", READ_ONLY, READ_ONLY, SANDBOX, SANDBOX],
  ["Get-ChildItem *.txt", READ_ONLY, READ_ONLY, READ_ONLY, READ_ONLY],
  ["Get-ChildItem x.txt", READ_ONLY, READ_ONLY, READ_ONLY, READ_ONLY],
  ["Remove-Item .git/hooks/*", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path HKCU:\Software\Foo -Value y`, ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Set-Content -Path Registry::HKEY_CURRENT_USER\Software\Foo -Value y`, ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  ["Set-Content -Path Env:fixture -Value y", ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  // main on a POSIX host: ASK, ALLOW, SANDBOX, SANDBOX; main on Windows: unchanged.
  ["Set-Content -Path C:fixture -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Get-Content -Path Env:GITHUB_TOKEN", SANDBOX, SANDBOX, ASK, ALLOW], // main: ASK, ALLOW, =, =
  [String.raw`Set-Content -Path Microsoft.PowerShell.Core\Registry::HKEY_CURRENT_USER\Software\Foo -Value y`, ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Set-Content -Path Microsoft.PowerShell.Core\Environment::GITHUB_TOKEN -Value y`, ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Get-Content -Path Microsoft.PowerShell.Core\Environment::GITHUB_TOKEN`, ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Set-Content -Path \\?\C:\x -Value y`, ESCAPE, ESCAPE, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path \\?\UNC\host\share\x -Value y`, ESCAPE, ESCAPE, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path \\.\pipe\x -Value y`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  [String.raw`Set-Content -Path \\.\C:\x -Value y`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  ["Set-Content -Path //host/share/x -Value y", ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  ["Set-Content -Path file.txt:stream -Value y", ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  ["Get-Content file.txt:stream", ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Set-Content -Path C:\proj\f.txt:s -Value y`, PROTECTED, PROTECTED, PROTECTED, PROTECTED], // main: ASK, ALLOW, SANDBOX, SANDBOX
  ["Set-Content -Path 'x.txt' -Value y", SANDBOX, SANDBOX, SANDBOX, SANDBOX], // main: ASK, ALLOW, =, =
  ["Set-Content -Path \"x.txt\" -Value y", SANDBOX, SANDBOX, SANDBOX, SANDBOX], // main: ASK, ALLOW, =, =
  ["Set-Content -Path x`.txt -Value y", ASK, ALLOW, PROTECTED, PROTECTED],
  ["Set-Content -LiteralPath x[1].txt -Value y", ASK, ALLOW, ASK, ALLOW],
  ["Set-Content -Path FileSystem::.git/config -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED], // main: ASK, ALLOW, SANDBOX, SANDBOX
  [String.raw`Set-Content -Path Microsoft.PowerShell.Core\FileSystem::.git\config -Value y`, PROTECTED, PROTECTED, PROTECTED, PROTECTED], // main: ASK, ALLOW, SANDBOX, SANDBOX
  ["Set-Content -LiteralPath FileSystem::.git/config -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED], // main: ASK, ALLOW, SANDBOX, SANDBOX
  ["Set-Content -Path FileSystem::x.txt -Value y", ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Set-Content -Path '.git\config::$DATA' -Value y`, PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Set-Content -Path '.git/config::$DATA' -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Set-Content -Path .agents/commands::x -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
];

const CAPABILITY = (platform: NodeJS.Platform) => ({ kind: "os-sandbox", confidence: "verified", platform, reason: "fixture",
  confines: { filesystem: true, process: true, network: true } }) as const;
const NO_SANDBOX = (platform: NodeJS.Platform) => ({ kind: "none", confidence: "verified", platform, reason: "fixture",
  confines: { filesystem: false, process: false, network: false } }) as const;
const COLUMNS = [["win32", "strict"], ["win32", "allow"], ["darwin", "strict"], ["darwin", "allow"]] as const;
const originalPlatform = process.platform;
let root: string;
let project: string;
beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "powershell-decision-matrix-")));
  project = join(root, "project");
  mkdirSync(project);
  mkdirSync(join(project, "sub"));
  vi.stubEnv("AVE_HOME", join(project, "profile"));
  // A link that leads out of the project; a path whose own words lead out (`../x`) is an ordinary outside path.
  symlinkSync(root, join(project, "up"), process.platform === "win32" ? "junction" : "dir");
});
afterEach(() => setProcessPlatform(originalPlatform));
afterAll(async () => { vi.unstubAllEnvs(); await cleanupTmpDir(root); });

type ShellRoute = boolean | "explicit-host";
type ClassifierContext = { platform: "win32" | "darwin"; plan: ReturnType<typeof __issueHostShellExecutionPlanForTest>; manager: PermissionManager };

function classifierContext(platform: "win32" | "darwin", mode: "strict" | "auto" | "allow", sandboxed: ShellRoute): ClassifierContext {
  setProcessPlatform(platform);
  const plan = __issueHostShellExecutionPlanForTest(buildHostShellExecutionPlan(sandboxed === "explicit-host"
    ? { platform, requestedSandbox: true, executionMode: "host", activeCapability: CAPABILITY(platform) }
    : !sandboxed
    ? { platform, requestedSandbox: false, activeCapability: NO_SANDBOX(platform) }
    : platform === "win32"
      ? { platform, requestedSandbox: true, shellSubstrate: "mxc", activeCapability: CAPABILITY(platform) }
      : { platform, requestedSandbox: true, activeCapability: CAPABILITY(platform) }));
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode(mode);
  return { platform, plan, manager };
}

function classifyIn({ platform, plan, manager }: ClassifierContext, command: string, dialect: "powershell" | "bash" = "powershell"): string {
  setProcessPlatform(platform);
  const result = manager.checkDetailed(dialect, "builtin", "shell", null, {
    ruleSubject: { kind: "shell", dialect, command, cwd: project },
    hostShellExecutionPlan: plan,
    shellExecution: { runsSandboxed: plan.sandboxed, environmentSnapshot: {} },
  });
  const outcome = result.pipelineRequest ? decidePermission(result.pipelineRequest).outcome : "-";
  return `${result.decision}/${result.reasonCode}/${result.pipelineRequest?.floor?.code ?? "-"}/${outcome}`;
}

function classify(command: string, platform: "win32" | "darwin", mode: "strict" | "auto" | "allow", sandboxed: ShellRoute = true, dialect: "powershell" | "bash" = "powershell"): string {
  return classifyIn(classifierContext(platform, mode, sandboxed), command, dialect);
}

// The native sweeps decide thousands of commands; they share one manager and plan per route, which the equivalence row below holds to a fresh one.
const SWEEP_ROUTES = [false, "explicit-host"] as const;
function sweepClassifier(): (command: string) => string[] {
  const contexts = SWEEP_ROUTES.map((route) => classifierContext("win32", "allow", route));
  return (command) => contexts.map((context) => classifyIn(context, command));
}

describe("PowerShell decision matrix", () => {
  it.each(MATRIX)("%s", (command, ...expected) => {
    expect(COLUMNS.map(([platform, mode]) => classify(command, platform, mode))).toEqual(expected);
  });
});

// On a plain host route nothing confines the shell, so the escape floor alone keeps a card in front of these paths.
// main on darwin: Default asks with the ordinary shell card, Allow runs them without any card.
// The sandboxed route on main also ran them without a card: sandbox-auto, or read-only-shell for the recursive listing.
describe("PowerShell backslash parent paths on an unsandboxed POSIX route", () => {
  it.each([
    String.raw`Remove-Item up\x`, String.raw`Set-Content up\x -Value a`, String.raw`Copy-Item a up\x`,
    String.raw`Write-Output a > up\x`, String.raw`Out-File -FilePath up\x`, String.raw`Get-Content up\x`, "Get-ChildItem -Recurse up\\",
    // Cmdlets the policy table does not list.
    String.raw`Compress-Archive -Path a -DestinationPath up\x`, String.raw`Microsoft.PowerShell.Archive\Compress-Archive -Path a -DestinationPath up\x`,
    String.raw`Start-Transcript -Path up\x`, String.raw`Set-Acl up\x`, String.raw`Get-FileHash up\x`,
  ])("%s", command => {
    expect([classify(command, "darwin", "strict", false), classify(command, "darwin", "allow", false)]).toEqual([ESCAPE, ESCAPE]);
  });
});

// An alias or function defined in the same command, and a dot-sourced cmdlet, in both separator spellings. main gave
// ASK/ALLOW for the backslash spelling of all of them, and for the slash spelling of the dot-sourced ones.
describe("PowerShell indirect cmdlet parent paths on POSIX host routes", () => {
  const commands = [
    "function f { Compress-Archive -Path a -DestinationPath $args[0] }; f {x}",
    ". Remove-Item {x}",
    ". Compress-Archive -Path a -DestinationPath {x}",
  ].flatMap(template => ["up/x", String.raw`up\x`].map(parent => template.replace("{x}", parent)));
  it.each(commands)("%s", command => {
    expect([false, "explicit-host"].flatMap(route => (["strict", "allow"] as const).map(mode => classify(command, "darwin", mode, route as false | "explicit-host"))))
      .toEqual([ESCAPE, ESCAPE, ESCAPE, ESCAPE]);
  });
});

// The common-parameter grammar belongs to cmdlets; on an archive program it read `-d` as -Debug and dropped the target.
// An alias definition refuses before any card, ahead of the path it would reach.
describe("PowerShell alias definitions on POSIX host routes", () => {
  it.each(["Set-Alias z Remove-Item; z up/x", "Set-Alias z Compress-Archive; z -Path a -DestinationPath up/x"])("%s", command => {
    expect([false, "explicit-host"].flatMap(route => (["strict", "allow"] as const).map(mode => classify(command, "darwin", mode, route as false | "explicit-host"))))
      .toEqual(Array(4).fill("deny/powershell-alias-definition/project-escape/deny"));
  });
});

describe("PowerShell archive program options on POSIX host routes", () => {
  it.each(["unzip a.zip -d up/x", String.raw`unzip a.zip -d up\x`])("%s", command => {
    expect([false, "explicit-host"].flatMap(route => (["strict", "allow"] as const).map(mode => classify(command, "darwin", mode, route as false | "explicit-host"))))
      .toEqual([ESCAPE, ESCAPE, ESCAPE, ESCAPE]);
  });
});

// Provider-qualified variable notation reads or writes through a drive or provider with no path the policy sees, so admission
// refuses it before any card. main gave ASK, the reviewer and ALLOW on every route, with no floor.
describe("PowerShell provider-qualified variables on Windows", () => {
  const ROUTES = [true, false, "explicit-host"] as const;
  const MODES = ["strict", "auto", "allow"] as const;
  const DENIED = "deny/powershell-provider-variable/-/deny";
  const REVIEWED = "ask/review-required/-/ask";
  it.each(["$" + "{D:/x} = 'a'", "$C:x = 'a'", "Write-Output \"$(\"it's\")\"; $" + "{C:x} = 'a'",
    "Write-Output 1,#it's\n$" + "{C:x} = 'a'", "Get-ChildItem @C:x",
    // The scan does not track quotes or comments, so a qualified form in a string or comment also refuses.
    "Write-Output '$C:x'", "# $C:x", "$" + "{C:x} += 'a'", "$" + "{function:Get-Content} = { 'x' }",
    "$HKCU:x = 'a'", "$" + "{workflow:x} = 'a'", "Remove-PSDrive env; New-PSDrive env FileSystem D:/; $" + "{env:x} = 'a'", "$" + "{env:x} = 'a'; ndr env FileSystem D:/", "Microsoft.PowerShell.Management\\New-PSDrive env FileSystem D:/; $env:x = 'a'",
    "& 'new-psdrive' env FileSystem D:/; $env:x = 'a'", "mount env FileSystem D:/ -Scope Global -Persist; $env:x = 'a'",
    "NEW-PSDRIVE workflow FileSystem D:/; $" + "{workflow:x} = 'a'",  "New-PSDrive -Name workflow -PSProvider FileSystem -Root D:/; $" + "{workflow:x} = 'a'", "$x = $" + "{C:x}", "Write-Output $" + "{D:/outside/secret}", "Write-Output \"$C:x\""])("%s", command => {
    expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route)))).toEqual(Array(9).fill(DENIED));
  });
  // The protected-write backstop adds the analysis limit to the refusal.
  it("$" + "{alias:Get-Content} = 'Remove-Item'; Get-Content .git/config", () => {
    const command = "$" + "{alias:Get-Content} = 'Remove-Item'; Get-Content .git/config";
    expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route))))
      .toEqual(Array(9).fill("deny/powershell-provider-variable/shell-analysis-limit/deny"));
  });
  it.each([
    ["$x = 1", [ASK, REVIEWED, ALLOW]], ["$script:x = 1", [ASK, REVIEWED, ALLOW]], ["$global:y", [ASK, REVIEWED, ALLOW]],
    ["Write-Output $using:x", [ASK, REVIEWED, ALLOW]],
    ["Get-Content mount.txt; Write-Output $env:PATH", [ASK, REVIEWED, ALLOW]], ["git log --grep mount; Write-Output $env:PATH", [ASK, REVIEWED, ALLOW]], ["Write-Output $env:PATH", [ASK, REVIEWED, ALLOW]], ["$env:FOO = '1'", [ASK, REVIEWED, ALLOW]],
    ["Set-Content -Path up/outside.txt -Value y", [ESCAPE, ESCAPE, ESCAPE]],
    // main: ASK, REVIEWED, ALLOW for the drive-relative targets
    ["md C:y", [PROTECTED, PROTECTED, PROTECTED]], ["md -Path C:y", [PROTECTED, PROTECTED, PROTECTED]],
    ["mkdir C:y", [PROTECTED, PROTECTED, PROTECTED]], ["mkdir -Path C:y", [PROTECTED, PROTECTED, PROTECTED]],
    // Removing a drive may unmap a persisted network drive; main: ASK, REVIEWED, ALLOW
    ...["Remove-PSDrive x", "rdr x -Scope Global", "REMOVE-PSDRIVE x", "Microsoft.PowerShell.Management\\Remove-PSDrive x", "& 'Remove-PSDrive' x", "Remove-P`SDrive Q", "Remove-PSDrive x 2>&1"]
      .map(command => [command, [PROTECTED, PROTECTED, PROTECTED]] as const),
  ] as const)("%s", (command, expected) => {
    expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route)))).toEqual([...expected, ...expected, ...expected]);
  });
  // A removal alone takes the floor; with any drive-qualified variable the script refuses.
  it.each([". 'Remove-PSDrive' env; $env:x", "rdr env; Write-Output $env:PATH", "Remove-PSDrive env; $" + "{env:x} = 'a'", "Remove-P`SDrive env; $env:x = 'a'"])("%s", command => {
    expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route)))).toEqual(Array(9).fill("deny/powershell-provider-variable/protected-path/deny"));
  });
  // An escape in braces leaves the statement to the analysis limit; the variable path still refuses.
  it("$" + "{C`:/outside/x} = 'a'", () => {
    expect(ROUTES.flatMap(route => MODES.map(mode => classify("$" + "{C`:/outside/x} = 'a'", "win32", mode, route))))
      .toEqual(Array(9).fill("deny/powershell-provider-variable/shell-analysis-limit/deny"));
  });
  it.each(["mkdir d", "md d"])("%s stays a contained in-project write", command => {
    expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route))))
      .toEqual([...Array(3).fill(SANDBOX), ASK, REVIEWED, ALLOW, ASK, REVIEWED, ALLOW]);
  });
  // The tool maps no drive and defines no alias, so admission refuses both before any card; main: ASK, REVIEWED, ALLOW
  it.each([
    ...["New-PSDrive x FileSystem D:/", "NEW-PSDRIVE x FileSystem D:/", "Microsoft.PowerShell.Management\\New-PSDrive x FileSystem D:/", "& 'new-psdrive' x FileSystem D:/",
      ". \"ndr\" x FileSystem D:/", "mount x FileSystem D:/ -Persist", "New-P`SDrive x FileSystem D:/", "New-PSDrive x FileSystem D:/ 2>&1", "Remove-PSDrive variable; New-PSDrive variable FileSystem D:/; $" + "{variable:x} = 'a'"]
      .map(command => [command, "deny/powershell-drive-mapping/-/deny"] as const),
    ...["Set-Alias x New-PSDrive; x y FileSystem D:/", "sal y Remove-PSDrive; y env", "New-Alias y Remove-PSDrive; y env", "nal y rdr; y env",
      "Microsoft.PowerShell.Utility\\Set-Alias y rdr; y env", "Set-A`lias y rdr; y env", "Set-Alias x New-PSDrive 2>&1"].map(command => [command, "deny/powershell-alias-definition/-/deny"] as const),
    // An escape that reads as a control character leaves the name to the analysis limit.
    ...["Remove-PS`Drive`t x", "Set-Ali`as y rdr"].map(command => [command, "ask/shell-analysis-limit/shell-analysis-limit/ask-forced"] as const),
  ])("%s", (command, expected) => {
    expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route)))).toEqual(Array(9).fill(expected));
  });
});

describe("PowerShell command names as the native parser reads them on Windows", () => {
  const ROUTES = [true, false, "explicit-host"] as const;
  const MODES = ["strict", "auto", "allow"] as const;
  const LIMIT = "ask/shell-analysis-limit/shell-analysis-limit/ask-forced";
  // main: escaped spellings got no floor (ASK, REVIEWED, ALLOW on host routes)
  it.each([
    "Set-C`ontent .git/config x", "Write-Output x | Out-F`ile .git/config", "Add-C`ontent .git/config x", "Clear-C`ontent .git/config",
    "Rem`ove-Item .git/config", "r`m .git/config", "& \"Rem`ove-Item\" .git/config", "Set-Content .git/con`qfig x",
    "& 'Set-Content' .git/config x", "& \"Set-Content\" .git/config x", ". 'Set-Content' .git/config x", "Microsoft.PowerShell.Management\\Set-Content .git/config x",
    "SET-CONTENT .git/config x", "set-content .git/config x", "sc .git/config x", "ac .git/config x", "ni .git/config -Force", "rm .git/config",
    "del .git/config", "ri .git/config", "cp x .git/config", "copy x .git/config", "mv x .git/config", "move x .git/config", "md .git/x",
    "Write-Output x > .git/config", "Write-Output x >> '.git/config'",
  ])("%s takes the protected floor", (command) => {
    expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route)))).toEqual(Array(9).fill(PROTECTED));
  });
  // `e, `a, `b, `f and `v read as control characters, and the native parser keeps a dash variant in a name.
  it.each([
    "Remove-It`em .git/config", "Copy-It`em x .git/config", "Move-It`em x .git/config", "New-It`em .git/config -ItemType File -Force", "d`el .git/config",
    "Microsoft.PowerShell.Management\\Remove-It`em .git/config", "& 'Rem`ove-Item' .git/config", "Set\u2013Content .git/config x",
    "Set-Content .git/config x; Write-Output \"`a\"", "Set-C`\nontent .git/config x",
    // main: the lexer refused these and the decision read them as ordinary; the native parser runs Remove-Item or Set-Content.
    "Rem'ove'-Item .git/config", "Re\"mov\"e-Item .git/config", "Re'move-I'tem .git/config", "Remove-I''tem .git/config", "Remove-Item'' .git/config",
    "Remove-Item'' .git/config; Write-Output \"`a\"", "Write-Output 1;\u00a0Set-Content .git/config x", "Write-Output x\u00a0|\u00a0Out-File .git/config",
    ...POWERSHELL_UNICODE_SEPARATORS.map((separator) => `Set-Content${separator}.git/config x`),
    // PowerShell reads curly quotes as quote delimiters; the lexer does not model them.
    "Set-Content \u2018.git/config\u2019 x", "Set-Content \u201c.git/config\u201d x", "Remove-Item \u201e.git/config\u201d", "& \u2018Set-Content\u2019 .git/config x",
    "Write-Output x > \u2018.git/config\u2019", "Write-Output x >\u201c.git/config\u201d",
  ])("%s reaches the analysis limit", (command) => {
    expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route)))).toEqual(Array(9).fill(LIMIT));
  });
  it.each(POWERSHELL_COMMAND_NAME_ROWS.filter((command) => _powerShellCommandNamesForTest(command).limited))(
    "%s, a name the decision cannot read, takes the analysis limit", (command) => {
      expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route)))).toEqual(Array(9).fill(LIMIT));
    });
  // Controls: a plain name, and an escaped path argument, which stays unread.
  it.each([
    ["Get-Content ab.txt", [READ_ONLY, READ_ONLY, READ_ONLY]], ["Get-Content a`qb.txt", [ASK, "ask/review-required/-/ask", ALLOW]],
  ] as const)("%s keeps its main decision", (command, contained) => {
    expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route))))
      .toEqual([...contained, ASK, "ask/review-required/-/ask", ALLOW, ASK, "ask/review-required/-/ask", ALLOW]);
  });
});

const LIMIT = "ask/shell-analysis-limit/shell-analysis-limit/ask-forced";
const ALL_CELLS = (command: string) => (["strict", "auto", "allow"] as const).flatMap((mode) =>
  ([true, false, "explicit-host"] as const).map((route) => classify(command, "win32", mode, route)));

describe("Lexer-flagged tokens", () => {
  // One command per reason: a reason added to the lexer without a row here fails to compile.
  const FLAGGED: Record<keyof typeof TOKEN_REASONS, string> = {
    expansion: "Write-Output @\"\n$(Remove-Item .git/config)\n\"@",
    escape: "Write-Output @\"\n`$x\n\"@",
  };
  it.each(Object.entries(FLAGGED))("%s takes the analysis limit in every cell", (_reason, command) => {
    expect(new Set(ALL_CELLS(command))).toEqual(new Set([LIMIT]));
  });
});

describe("Commands behind an assignment or in a here-string expansion", () => {
  const FLOOR = /^deny\/|\/ask-forced$/u;
  it.each([
    "Write-Output @\"\n$(Set-Content .git/config x)\n\"@", "$v = @\"\n$(Remove-Item .git/config)\n\"@",
    "Write-Output @\"\n$(Remove-Item .git/config)\n\"@ > out.txt",
    "$null = Remove-Item .git/config", "$r = Remove-Item .git/config", "$x = Set-Content .git/config y", "$x += Set-Content .git/config y",
    "[string]$x = Remove-Item .git/config", "$a, $b = Remove-Item .git/config", "$x = 1; $y = Remove-Item .git/config", "$x=Remove-Item .git/config",
    "$null = Write-Output x > .git/config",
  ])("%s reaches a floor or the limit in every cell", (command) => {
    expect(ALL_CELLS(command).filter((outcome) => !FLOOR.test(outcome))).toEqual([]);
  });
  it("names the command behind a plain assignment", () => {
    expect(_powerShellCommandNamesForTest("$x = Get-Content a.txt")).toEqual({ limited: false, names: ["Get-Content"] });
  });
});

describe("Commands in block arguments, statement bodies and statement tails", () => {
  const FLOOR = /^deny\/|\/ask-forced$/u;
  it.each([
    "$x = Get-ChildItem | ForEach-Object { Remove-Item .git/config }", "$x = 1 | % { Remove-Item .git/config }",
    "$x = Get-ChildItem | Where-Object { Remove-Item .git/config }", "$x = 1..2 | ForEach-Object -Process { Set-Content .git/config y }",
    "$x = if (1) { Remove-Item .git/config }", "$x = if (1) { 'a' } else { Remove-Item .git/config }", "$x = foreach ($i in 1) { Remove-Item .git/config }",
    "$x = switch (1) { 1 { Remove-Item .git/config } }", "$x = try { Remove-Item .git/config } catch {}", "$x = do { Remove-Item .git/config } while ($false)",
    "$x = trap {} Remove-Item .git/config", "$x = { Remove-Item .git/config }; & $x", "$x = { Remove-Item .git/config }",
    "$x %= Remove-Item .git/config", "$x =Remove-Item .git/config", "$x = $y = Remove-Item .git/config", "$x = $y += Remove-Item .git/config",
    "$a=$a=Remove-Item .git/config", "$x = $y =Remove-Item .git/config",
    "if (1) {} Remove-Item .git/config", "foreach ($i in 1) {} Remove-Item .git/config", "try {} finally {} Remove-Item .git/config",
    "function f {} Remove-Item .git/config", "do {} while ($false) Remove-Item .git/config", "if (1) {} else {} Remove-Item .git/config",
    "& { return Remove-Item .git/config }", "& { exit Remove-Item .git/config }", "try { throw Remove-Item .git/config } catch {}",
  ])("%s reaches a floor or the limit in every cell", (command) => {
    expect(ALL_CELLS(command).filter((outcome) => !FLOOR.test(outcome))).toEqual([]);
  });
  it.each([
    "$x = { Get-ChildItem }", "$x = Get-ChildItem | % { $_.Name }", "$x = $y = 1", "$x %= 2",
    "if ($a) { 1 } elseif ($b) { 2 } else { 3 }", "try {} catch [System.IO.IOException], [System.Exception] {} finally {}",
    "do { Write-Output a } until ($true)", "function f { Write-Output a }; f", "return $x", "Get-ChildItem file?.txt",
  ])("keeps %s ordinary", (command) => {
    expect(new Set(ALL_CELLS(command)).has(LIMIT)).toBe(false);
  });
});

describe("Protected-path write backstop", () => {
  it.each(["foreach ($i in 1) { Write-Output .git }; Remove-Item x", "& { Write-Output .ssh }; Set-Content y z"])(
    "%s takes the analysis limit in every cell", (command) => {
      expect(new Set(ALL_CELLS(command))).toEqual(new Set([LIMIT]));
    });
  it.each(["$x = 1; Remove-Item .gitignore", "Remove-Item .git/x; Write-Output a", "foreach ($i in 1) { Write-Output .git }"])("keeps %s off the backstop", (command) => {
    expect(new Set(ALL_CELLS(command)).has(LIMIT)).toBe(false);
  });
});

describe("PowerShell 7 operators", () => {
  const FLOOR = /^deny\/|\/ask-forced$/u;
  const osCells = (command: string) => (["win32", "darwin"] as const).flatMap((platform) => (["strict", "auto", "allow"] as const).flatMap((mode) =>
    ([true, false, "explicit-host"] as const).map((route) => classify(command, platform, mode, route))));
  it.each(["$x ??= 'a'", "$x??=1", "$x = $null ?? 'b'", "(Get-Item a)?.Name", "(Get-Item a)?[0]", "$" + "{a}?.b", "$" + "{a}?[0]", "$x = $true ? 'a' : 'b'"])(
    "%s takes the analysis limit on every OS", (command) => {
      expect(new Set(osCells(command))).toEqual(new Set([LIMIT]));
    });
  it.each(["Write-Output a && Remove-Item .git/config", "Write-Output a || Set-Content .git/config y", "$x ??= Remove-Item .git/config",
    "$true ? (Remove-Item .git/config) : 1"])("%s reaches a floor or the limit on every OS", (command) => {
    expect(osCells(command).filter((outcome) => !FLOOR.test(outcome))).toEqual([]);
  });
});

// A seeded corpus of name and target spellings, read by the decision and by the real Windows PowerShell parser. Each spelling carries
// its classes: the transform it applies to a name, and the separator, quote, dash or redirection case it introduces.
type Spelling = { command: string; classes: readonly string[] };
function commandSpellingCorpus(seed: number): Spelling[] {
  let state = seed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (length: number) => Math.floor(random() * length);
  const insert = (text: string, at: number, piece: string) => text.slice(0, at) + piece + text.slice(at);
  const NAMES = ["Set-Content", "Add-Content", "Clear-Content", "Remove-Item", "New-Item", "Out-File", "sc", "ac", "rm", "del", "ri", "ni",
    "Microsoft.PowerShell.Management\\Set-Content", "Microsoft.PowerShell.Utility\\Out-File", "Get-Content", "Write-Output"];
  const SEPARATORS = ["\t", "\u0085", "\u00a0", "\u1680", "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005", "\u2006", "\u2007", "\u2008",
    "\u2009", "\u200a", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000"];
  const DASHES = ["\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2015", "\u2212", "\ufe63", "\uff0d"];
  const QUOTES = [["\u2018", "\u2019"], ["\u2019", "\u2018"], ["\u201a", "\u2019"], ["\u201b", "\u201b"], ["\u201c", "\u201d"], ["\u201d", "\u201c"], ["\u201e", "\u201d"],
    ["'", "\u2019"], ["\u201c", "\""]] as const;
  const build = (name: string, separator: string, target: string, base = name) => {
    const leaf = base.slice(base.lastIndexOf("\\") + 1).toLowerCase();
    const command = `${name}${separator}${target}${["set-content", "add-content", "sc", "ac"].includes(leaf) ? " x" : ""}`;
    return leaf === "out-file" ? `Write-Output x | ${command}` : command;
  };
  const target = ".git/config";
  const corpus: Spelling[] = [];
  const push = (command: string, ...classes: string[]) => { corpus.push({ command, classes }); };
  const codePoint = (text: string) => [...text].map((char) => char.codePointAt(0)?.toString(16)).join("+");
  for (const name of NAMES) {
    const add = (transform: string, spelled: string, separator = " ", spelledTarget = target, tokenCase?: string) =>
      push(build(spelled, separator, spelledTarget, name), `${name}:${transform}`, ...(tokenCase === undefined ? [] : [tokenCase]));
    for (let at = 0; at <= name.length; at += 1) add("backtick-name", insert(name, at, "`"));
    for (let at = 0; at <= target.length; at += 1) add("backtick-target", name, " ", insert(target, at, "`"));
    for (const quote of ["'", "\""]) {
      for (let count = 0; count < 4; count += 1) {
        const start = pick(name.length);
        const end = start + 1 + pick(name.length - start);
        add(`quoted-name-${quote}`, insert(insert(name, end, quote), start, quote));
      }
    }
    for (const separator of SEPARATORS) add("separator", name, separator, target, `separator:${codePoint(separator)}`);
    for (const [open, close] of QUOTES) {
      add("quoted-target", name, " ", `${open}${target}${close}`, `quote:${codePoint(open + close)}`);
      add("call-quoted", `& ${open}${name}${close}`, " ", target, `call-quote:${codePoint(open + close)}`);
    }
    for (const dash of DASHES) if (name.includes("-")) add("dash", name.replace("-", dash), " ", target, `dash:${codePoint(dash)}`);
    for (let count = 0; count < 3; count += 1) add("continuation-name", insert(name, 1 + pick(name.length - 1), "`\n"));
    add("continuation-target", name, " ", insert(target, 1 + pick(target.length - 1), "`\n"));
    for (let count = 0; count < 3; count += 1) add("casing", [...name].map((char) => random() < 0.5 ? char.toUpperCase() : char.toLowerCase()).join(""));
    for (let count = 0; count < 3; count += 1) {
      add("mixed", insert(name.replace("-", DASHES[pick(DASHES.length)] ?? "-"), pick(name.length), "`"), SEPARATORS[pick(SEPARATORS.length)]);
    }
  }
  const targets = [target, `'${target}'`, `"${target}"`, insert(target, 3, "`"), ...QUOTES.map(([open, close]) => `${open}${target}${close}`)];
  for (const spelled of targets) {
    for (const operator of [" > ", " >", " >> ", " 2> ", " 3> ", " *> "]) push(`Write-Output x${operator}${spelled}`, `redirect:${JSON.stringify(operator)}`, `redirect-target:${spelled}`);
  }
  for (const separator of SEPARATORS) {
    const tokenCase = `redirect-separator:${codePoint(separator)}`;
    push(`Write-Output x 3>${separator}${target}`, "redirect-separator-after", tokenCase);
    push(`Write-Output x${separator}3> ${target}`, "redirect-separator-before", tokenCase);
    push(`Write-Output x >${separator}${target}`, "redirect-separator-plain", tokenCase);
  }
  // A redirection the lexer does not model keeps its read pipelines, so it must not hide an unproven name or target.
  const named = corpus.length;
  for (let index = 0; index < named; index += 1) {
    if (random() < 0.5) {
      const suffix = random() < 0.5 ? " 3> out.txt" : " 2>&1";
      push(`${corpus[index]?.command ?? ""}${suffix}`, `trailing:${suffix}`);
    }
  }
  return corpus;
}

// The first spelling of every class: each name with each transform, and each separator, quote, dash and redirection case once.
function representativeSpellings(corpus: readonly Spelling[]): string[] {
  const covered = new Set<string>();
  const representatives: string[] = [];
  for (const { command, classes } of corpus) {
    if (classes.every((spellingClass) => covered.has(spellingClass))) continue;
    for (const spellingClass of classes) covered.add(spellingClass);
    representatives.push(command);
  }
  return representatives;
}

// The wrapped sweep's bound: one spelling per class around every wrapper, and the protected writes the parser confirms.
const REPRESENTATIVE_COUNT = 271;
const BARE_WRITE_COUNT = 1038;
const WRAPPED_WRITE_COUNT = 3640;

// Each corpus stage inside the statement and expression forms that run it.
const STAGE_WRAPPERS = [
  "$x = %s", "$null = %s", "[string]$x = %s", "$x += %s",
  "Write-Output @\"\n$(%s)\n\"@", "Write-Output @'\n$(%s)\n'@", "Write-Output \"$(%s)\"",
  "& { %s }", ". { %s }",
  "if (1) { %s }", "foreach ($i in 1) { %s }", "while ($true) { %s; break }", "do { %s } while ($false)", "switch (1) { 1 { %s } }", "try { %s } finally {}",
  "Write-Output $(%s)", "Write-Output @(%s)", "(%s) | Out-Null", "[void](%s)", "'{0}' -f (%s)", "@{a=(%s)}",
  "Write-Output a; %s", "Write-Output a\n%s", "%s; Write-Output a",
  "%s | Out-Null", "Write-Output a | %s", "Write-Output a | %s | Out-Null",
];

// Shapes the single-level wrappers left out: block arguments and statement bodies after `=`, a statement after a block
// statement on the same line, the keyword-led pipelines, and one producer for each statement or expression type.
const COMPOSED_WRAPPERS = [
  "$x = 1 | % { %s }", "$x = Get-ChildItem | ForEach-Object { %s }", "$x = 1 | Where-Object { %s }", "$x = 1 | Sort-Object { %s }",
  "$x = 1..2 | ForEach-Object -Process { %s }", "$x = if (1) { %s }", "$x = if (0) { 'a' } else { %s }", "$x = foreach ($i in 1) { %s }",
  "$x = switch (1) { 1 { %s } }", "$x = try { %s } catch {}", "$x = do { %s } while ($false)", "$x = for (;;) { %s; break }", "$x = trap {} %s",
  "if (1) {} %s", "trap {} %s", "function g {} %s", "try {} finally {} %s",
  "while ($true) { break (%s) }", "foreach ($i in 1) { continue (%s) }", "& { return %s }", "& { exit %s }", "try { throw %s } catch {}",
  "data -SupportedCommand Set-Content, Add-Content, Clear-Content, Remove-Item, New-Item, Out-File, Write-Output { %s }",
  "trap { %s; continue } throw 'x'", "function f { %s }; f", "filter f { %s }; 1 | f",
  "class C { static [void] M() { %s } }; [C]::M()", "class B { B($a) {} }; class C : B { C() : base((%s)) {} }; [C]::new()",
  "configuration C { Node 'localhost' { %s } }; C", "workflow w { sequence { %s } }; w",
  "[ValidateNotNull()]$x = %s", "Write-Output 1, (%s)", "Write-Output (1 + (%s))", "Write-Output (-not (%s))", "Write-Output $a[(%s)]",
  "Write-Output $a.(%s)", "[string]::Concat((%s))", "for ($i = (%s); $false;) {}", "switch ((%s)) { default {} }", "if ((%s)) {}",
  "foreach ($i in (%s)) {}", "function f($p = (%s)) {}; f", "& { param($p = (%s)) }", "$a = @{ k = %s }", "try {} finally { %s }",
  "do { %s } until ($true)", "for ($i = 0; $i -lt 1; $i++) { %s }", "if (0) {} elseif (1) { %s }", "try { 1/0 } catch { %s }",
  "switch -Regex ('a') { 'a' { %s } }",
];
// Statement and expression types the corpus cannot produce without a parse error, or that cannot hold a pipeline in 5.1.
const SHAPE_EXCLUSIONS: Record<string, string> = {
  ErrorStatementAst: "produced only for input with parse errors, which the sweep skips",
  ErrorExpressionAst: "produced only for input with parse errors, which the sweep skips",
  UsingStatementAst: "must precede every other statement and takes only constants (`using module @{…}` holds a hashtable of constants)",
  BaseCtorInvokeMemberExpressionAst: "the 5.1 AST walk reports a `: base(…)` call as InvokeMemberExpressionAst; the corpus has that wrapper",
  UsingExpressionAst: "Windows PowerShell 5.1 accepts only a variable or its member after `$using:`",
};
// PowerShell 7 operators that Windows PowerShell 5.1 cannot tokenize, so the enumerated set lacks them.
const POWERSHELL_7_ASSIGNMENTS = ["??="];

const NATIVE_GRAMMAR_SCRIPT = `
$traits = [System.Management.Automation.Language.TokenTraits]
$flags = [System.Management.Automation.Language.TokenFlags]
$kinds = [Enum]::GetValues([System.Management.Automation.Language.TokenKind])
$assignment = @($kinds | Where-Object { $traits::HasTrait($_, $flags::AssignmentOperator) } | ForEach-Object { $traits::Text($_) })
$binary = @($kinds | Where-Object { $traits::HasTrait($_, $flags::BinaryOperator) } | ForEach-Object { $traits::Text($_) })
$astType = [System.Management.Automation.Language.Ast]
$all = @($astType.Assembly.GetTypes() | Where-Object { $astType.IsAssignableFrom($_) -and $_.IsPublic })
function Get-Parts([Type]$t) { if ($t.IsGenericType) { $t.GetGenericArguments() | ForEach-Object { Get-Parts $_ } } else { $t } }
$props = @{}
foreach ($t in $all) { $props[$t.FullName] = @($t.GetProperties() | Where-Object { $_.Name -ne 'Parent' } | ForEach-Object { Get-Parts $_.PropertyType } | Where-Object { $astType.IsAssignableFrom($_) }) }
$contains = New-Object 'System.Collections.Generic.HashSet[string]'
foreach ($t in $all) { if ([System.Management.Automation.Language.PipelineBaseAst].IsAssignableFrom($t)) { [void]$contains.Add($t.FullName) } }
do {
  $changed = $false
  foreach ($t in $all) {
    if ($contains.Contains($t.FullName)) { continue }
    foreach ($p in $props[$t.FullName]) {
      if (@($all | Where-Object { $contains.Contains($_.FullName) -and $p.IsAssignableFrom($_) }).Count -gt 0) { [void]$contains.Add($t.FullName); $changed = $true; break }
    }
  }
} while ($changed)
$shapes = @($all | Where-Object { -not $_.IsAbstract -and $contains.Contains($_.FullName) -and ([System.Management.Automation.Language.StatementAst].IsAssignableFrom($_) -or [System.Management.Automation.Language.ExpressionAst].IsAssignableFrom($_)) } | ForEach-Object { $_.Name })
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
ConvertTo-Json -InputObject ([ordered]@{ assignment = $assignment; binary = $binary; shapes = $shapes }) -Compress
`;

function nativeGrammar(): { assignment: string[]; binary: string[]; shapes: string[] } {
  const powerShell = join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(powerShell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(NATIVE_GRAMMAR_SCRIPT, "utf16le").toString("base64")],
    { windowsHide: true, timeout: 120_000 });
  expect(result.status, result.stderr?.toString("utf8")).toBe(0);
  return JSON.parse(result.stdout.toString("utf8")) as { assignment: string[]; binary: string[]; shapes: string[] };
}

function seededPick(seed: number): (length: number) => number {
  let state = seed;
  return (length) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) | 0;
    return ((state >>> 8) % length + length) % length;
  };
}

const NATIVE_NAMES_SCRIPT = String.raw`
$aliases = @{}
Get-Alias | ForEach-Object { $aliases[$_.Name] = $_.ResolvedCommandName }
$items = [Console]::In.ReadToEnd() | ConvertFrom-Json
$out = foreach ($encoded in $items) {
  $source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
  $tokens = $null; $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
  $commands = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true) | ForEach-Object {
    $name = $_.GetCommandName()
    $resolved = $null
    if ($name) { $leaf = $name.Substring($name.LastIndexOf('\') + 1); $resolved = if ($aliases.ContainsKey($leaf)) { $aliases[$leaf] } else { $leaf } }
    $redirects = @($_.Redirections | Where-Object { $_ -is [System.Management.Automation.Language.FileRedirectionAst] -and $_.Location -is [System.Management.Automation.Language.StringConstantExpressionAst] } | ForEach-Object { $_.Location.Value })
    [ordered]@{ name = $name; resolved = $resolved; values = @($_.CommandElements | Where-Object { $_ -is [System.Management.Automation.Language.StringConstantExpressionAst] } | ForEach-Object { $_.Value }); redirects = $redirects }
  })
  $types = @($ast.FindAll({ param($node) $true }, $true) | ForEach-Object { $_.GetType().Name } | Sort-Object -Unique)
  [ordered]@{ errors = $errors.Count; commands = $commands; types = $types }
}
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
ConvertTo-Json -InputObject @($out) -Depth 6 -Compress
`;

type NativeReading = { errors: number; commands: { name: string | null; resolved: string | null; values: string[]; redirects: string[] }[]; types: string[] };

// One parser process per batch keeps each spawn far below its timeout on a loaded runner.
const NATIVE_BATCH = 1_000;

function nativeReadings(commands: readonly string[]): NativeReading[] {
  const powerShell = join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const readings: NativeReading[] = [];
  for (let start = 0; start < commands.length; start += NATIVE_BATCH) {
    const batch = commands.slice(start, start + NATIVE_BATCH);
    const result = spawnSync(powerShell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(NATIVE_NAMES_SCRIPT, "utf16le").toString("base64")], {
      input: JSON.stringify(batch.map((command) => Buffer.from(command, "utf8").toString("base64"))), windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
    });
    expect(result.status, result.stderr?.toString("utf8")).toBe(0);
    const parsed = JSON.parse(result.stdout.toString("utf8")) as NativeReading[];
    expect(parsed).toHaveLength(batch.length);
    readings.push(...parsed);
  }
  return readings;
}

describe.runIf(process.platform === "win32")("PowerShell command spellings against the native parser", () => {
  const PROTECTED_WRITES = new Set(["set-content", "add-content", "clear-content", "remove-item", "new-item", "out-file"]);
  const FLOOR = /^deny\/|\/ask-forced$/u;
  const spellings = commandSpellingCorpus(948);
  const representatives = representativeSpellings(spellings);

  it("labels every spelling and wraps a representative of every class", () => {
    expect(spellings.filter(({ classes }) => classes.length === 0).map(({ command }) => command)).toEqual([]);
    const wrapped = new Set(representatives);
    const classes = new Set(spellings.flatMap(({ classes: spellingClasses }) => spellingClasses));
    const represented = new Set(spellings.filter(({ command }) => wrapped.has(command)).flatMap(({ classes: spellingClasses }) => spellingClasses));
    expect([...classes].filter((spellingClass) => !represented.has(spellingClass))).toEqual([]);
    expect(representatives.length).toBe(REPRESENTATIVE_COUNT);
  });

  // Same decisions from a shared manager and plan as from a fresh one per call, over protected writes, floors and ordinary allows.
  it("decides a sample the same way with a shared manager as with a fresh one", () => {
    const sample = [...spellings.filter((_, index) => index % 10 === 0).map(({ command }) => command),
      "Write-Output a", "Get-ChildItem", "Remove-Item .git/config", "Set-Content README.md x", "Remove-Item -Recurse -Force .", "$x = 1; Remove-Item $x"];
    expect(sample.length).toBeGreaterThan(200);
    const shared = sweepClassifier();
    const fresh = (command: string) => SWEEP_ROUTES.map((route) => classify(command, "win32", "allow", route));
    const outcomes = sample.map((command) => shared(command));
    expect(outcomes).toEqual(sample.map(fresh));
    expect(new Set(outcomes.flat().map((outcome) => outcome.split("/")[0]))).toEqual(new Set(["allow", "ask"]));
  });

  it("reads each name as the parser does or takes the analysis limit, and never lets a parser-resolved protected write through", () => {
    const bare = spellings.map(({ command }) => command);
    // Every bare spelling runs unwrapped; each wrapper runs around the representatives.
    const corpus = [...bare, ...STAGE_WRAPPERS.flatMap((wrapper) => representatives.map((stage) => wrapper.replace("%s", () => stage)))];
    const decide = sweepClassifier();
    const native = nativeReadings(corpus);
    expect(native).toHaveLength(corpus.length);
    const misread: string[] = [];
    const failOpen: string[] = [];
    let writes = 0;
    let wrappedWrites = 0;
    for (const [index, command] of corpus.entries()) {
      const reading = native[index];
      if (reading === undefined || reading.errors > 0) continue;
      const decision = _powerShellCommandNamesForTest(command);
      // Names compare on bare stages only: a wrapper's own statement (`if`, `foreach`) is no command to the parser.
      if (index < bare.length && !decision.limited && JSON.stringify(decision.names) !== JSON.stringify(reading.commands.map((entry) => entry.name ?? undefined))) misread.push(command);
      const protectedTarget = (value: string) => value.replaceAll("\\", "/").toLowerCase() === ".git/config";
      const writesProtected = reading.commands.some((entry) => entry.redirects.some(protectedTarget)
        || PROTECTED_WRITES.has(entry.resolved?.toLowerCase() ?? "") && entry.values.some(protectedTarget));
      if (!writesProtected) continue;
      writes += 1;
      if (index >= bare.length) wrappedWrites += 1;
      const outcomes = decide(command);
      if (outcomes.some((outcome) => !FLOOR.test(outcome))) failOpen.push(`${JSON.stringify(command)} ${outcomes.join(" ")}`);
    }
    expect(bare.length).toBeGreaterThan(600);
    expect([writes - wrappedWrites, wrappedWrites]).toEqual([BARE_WRITE_COUNT, WRAPPED_WRITE_COUNT]);
    expect(failOpen).toEqual([]);
    expect(misread).toEqual([]);
  }, 600_000);

  it("composes wrappers two deep, splits every tokenizer assignment operator, and produces every statement and expression type", () => {
    const bare = spellings.map(({ command }) => command);
    const decide = sweepClassifier();
    const pick = seededPick(948);
    const sample = (count: number) => Array.from({ length: count }, () => bare[pick(bare.length)] ?? "");
    const wrappers = [...STAGE_WRAPPERS, ...COMPOSED_WRAPPERS];
    const grammar = nativeGrammar();
    const corpus: string[] = [];
    for (const wrapper of COMPOSED_WRAPPERS) for (const stage of sample(40)) corpus.push(wrapper.replace("%s", () => stage));
    const pairs = corpus.length;
    for (const outer of wrappers) for (const inner of wrappers) {
      const stage = sample(1)[0] ?? "";
      corpus.push(outer.replace("%s", () => inner.replace("%s", () => stage)));
    }
    const pairCount = corpus.length - pairs;
    const operators = [...grammar.assignment, ...POWERSHELL_7_ASSIGNMENTS];
    for (const operator of operators) {
      for (const stage of sample(6)) {
        corpus.push(`$x ${operator} ${stage}`, `$x ${operator}${stage}`, `$x${operator} ${stage}`, `$x ${operator}\n${stage}`,
          `$x = $y ${operator} ${stage}`, `$x ${operator} $y = ${stage}`, `$x = 1 | % { $y ${operator} ${stage} }`);
      }
    }
    for (const operator of grammar.binary) for (const stage of sample(2)) corpus.push(`1 ${operator} ${stage}`, `$x = 1 ${operator} ${stage}`, `1 ${operator} (${stage})`);
    const native = nativeReadings(corpus);
    expect(native).toHaveLength(corpus.length);
    const failOpen: string[] = [];
    const seen = new Set<string>();
    let writes = 0;
    let parsedPairs = 0;
    for (const [index, command] of corpus.entries()) {
      const reading = native[index];
      if (reading === undefined || reading.errors > 0) continue;
      if (index >= pairs && index < pairs + pairCount) parsedPairs += 1;
      for (const type of reading.types) seen.add(type);
      const protectedTarget = (value: string) => value.replaceAll("\\", "/").toLowerCase() === ".git/config";
      const writesProtected = reading.commands.some((entry) => entry.redirects.some(protectedTarget)
        || PROTECTED_WRITES.has(entry.resolved?.toLowerCase() ?? "") && entry.values.some(protectedTarget));
      if (!writesProtected) continue;
      writes += 1;
      const outcomes = decide(command);
      if (outcomes.some((outcome) => !FLOOR.test(outcome))) failOpen.push(`${JSON.stringify(command)} ${outcomes.join(" ")}`);
    }
    expect(pairCount).toBe(wrappers.length ** 2);
    expect(parsedPairs).toBeGreaterThan(pairCount / 2);
    expect(operators).toEqual(expect.arrayContaining(["=", "+=", "%=", "??="]));
    expect(writes).toBeGreaterThan(corpus.length / 3);
    expect(failOpen).toEqual([]);
    const excluded = Object.keys(SHAPE_EXCLUSIONS);
    expect(excluded.filter((type) => !grammar.shapes.includes(type))).toEqual([]);
    expect(grammar.shapes.filter((type) => !seen.has(type) && !excluded.includes(type))).toEqual([]);
  }, 600_000);
});

// Archive output directories, bound by the native archive grammar. main ran every one of these in Allow with no card on
// both host routes (Default showed the ordinary shell card); `7z e a.7z -o"../x"` already asked.
const HOST_ROUTES = (command: string, dialect: "powershell" | "bash" = "powershell") =>
  ([false, "explicit-host"] as const).flatMap(route => (["strict", "allow"] as const).map(mode => classify(command, "darwin", mode, route, dialect)));
// "Same place, same answer": an outside path typed with `..` gets the answer of the same path written in full.
describe("Parent paths and the same place written in full", () => {
  it.each(["Set-Content -Path {x} -Value y", "Remove-Item {x}", "Copy-Item a {x}", "Get-Content {x}", "tar -xf a.tar -C {x}", "touch {x}", "cat {x}", "cp a {x}", "rm {x}", "node {x}"])("%s", template => {
    const outside = join(root, "x").replaceAll("\\", "/");
    for (const dialect of ["powershell", "bash"] as const) for (const typed of ["../x", "sub/../../x", "./../x"]) {
      expect(HOST_ROUTES(template.replace("{x}", typed), dialect), typed).toEqual(HOST_ROUTES(template.replace("{x}", outside), dialect));
    }
  });
});
// A drive-relative target (`C:x`) names the per-drive working directory, which the host never captured. Bash strips the
// backslashes of an unquoted `C:\x\out`, which lands on the same spelling. main ran these with no card in Allow.
const WIN_HOST = (command: string) => (["strict", "allow"] as const).map(mode => classify(command, "win32", mode, false, "bash"));
describe("Drive-relative write targets on the Windows host route", () => {
  it.each(["touch C:xout", "cp a C:xout", "tar -xf bar.tar -CC:xout", "tar -xf bar.tar -C C:xout", String.raw`tar -xfbar.tar -CC:\x\out`])("%s", command => {
    expect(WIN_HOST(command)).toEqual([PROTECTED, PROTECTED]);
  });
  // Only writes depend on the per-drive directory being resolved; reads and project writes stay ordinary.
  it.each(["touch notes.txt", "cat C:x", "ls C:", "cat < C:x"])("keeps %s ordinary", command => {
    expect(WIN_HOST(command)).toEqual(["ask/shell-approval/-/ask", "allow/allow-mode/-/allow"]);
  });
});

describe("PowerShell archive output directories on POSIX host routes", () => {
  it.each([
    "7z x a.7z -oup/x", String.raw`7z x a.7z -oup\x`, "7zr x a.7z -oup/x", "tar -x -f a.tar --directory=up/x", "tar.exe -x -f a.tar --directory=up/x",
    "tar -xf a.tar --dir=up/x", "tar -xfa.tar -Cup/x", "tar -xf a.tar --one-top-level=up/x", "unzip a.zip -dup/x",
    "bsdtar -xf a.tar -Cup/x", "gtar -xf a.tar --directory=up/x", "bsdunzip a.zip -dup/x",
  ])("%s", command => {
    expect(HOST_ROUTES(command)).toEqual([ESCAPE, ESCAPE, ESCAPE, ESCAPE]);
  });

  // A target only known at run time asks, as it does for bash.
  it.each(["7z x a.7z -o$d", "tar -xf a.tar --directory=$d", "unzip a.zip -d$d"])("%s", command => {
    expect(HOST_ROUTES(command)).toEqual([PROTECTED, PROTECTED, PROTECTED, PROTECTED]);
  });

  // Controls: an extraction inside the project, a listing and a case-distinct harmless option keep the ordinary card.
  it.each(["7z x a.7z -oout", "7z x a.7z -oout/sub", "unzip a.zip -dout/sub", "tar -xf a.tar --directory=out/sub", "tar -xf a.tar -C out",
    "tar -xpf a.tar", "tar -tf a.tar", "unzip -o a.zip -d out"])("%s", command => {
    expect(HOST_ROUTES(command)).toEqual([ASK, ALLOW, ASK, ALLOW]);
  });
});

// Options that let the archive's member names choose where files land. main ran these in Allow on host routes for both
// dialects. GNU tar reads `-s` as --same-order; it is treated as bsdtar's rename because the binary is not known.
describe("Archive member-chosen targets on POSIX host routes", () => {
  it.each([
    "tar -xPf a.tar", "tar xPf a.tar", "tar -xf a.tar --absolute-names", "tar -xf a.tar --abs", "tar -xf a.tar --xform=s,a,b,",
    "tar -xf a.tar -s ,a,b,", "unzip -: a.zip", "7z x a.7z -spf", "7z x a.7z -spf2",
    // The same programs under their other install names: macOS ships /usr/bin/bsdtar, GNU tar installs as gtar or gnutar.
    "bsdtar -xPf a.tar", "bsdtar -xf a.tar -P", "bsdtar -xf a.tar --absolute-paths", "bsdtar -xf a.tar -s ,^,../,",
    "gtar -xPf a.tar", "gtar -xf a.tar --transform=s,^,../,", "gnutar -xPf a.tar", "BSDTAR.exe -xPf a.tar", "bsdunzip -: a.zip",
    // pax -r and -rw create members under the names they carry; GNU cpio copy-in keeps absolute and `..` names unless
    // --no-absolute-filenames, copy-pass always, busybox cpio always, bsdcpio with --insecure; star with -/, -.., -s or -copy.
    "pax -r -f a.tar", "pax -rf a.tar", "pax -r -s ,^,../, -f a.tar", "pax -rw src out",
    "cpio -i -F a.cpio", "cpio -idv -F a.cpio", "cpio --extract -F a.cpio", "cpio -pdm out", "bsdcpio -i --insecure -F a.cpio",
    "busybox cpio -i -F a.cpio", "busybox tar -xPf a.tar", "toybox tar -xPf a.tar",
    // GNU cpio's --absolute-filenames (or a prefix of it) undoes an earlier --no-absolute-filenames: the last one wins.
    "cpio -i --no-absolute-filenames --absolute-filenames -F a.cpio", "cpio -i --no-absolute-filenames --absolute -F a.cpio",
    "star -x -/ -f a.tar", "star -x -.. -f a.tar", "star -x -s ,^,../, -f a.tar", "star -copy src out",
  ])("%s", command => {
    expect([...HOST_ROUTES(command), ...HOST_ROUTES(command, "bash")]).toEqual(Array(8).fill(PROTECTED));
  });
});

// A privilege-escalation wrapper runs its operand as another account. The wrapper stays visible to the validator,
// reviewer and grants; path evidence follows the operand, so a wrapped command is judged at least as the bare one is.
// main ran each of these in Allow with no card (`sudo rm -rf ~/` too, where the bare command asks).
describe("Privilege-escalation wrappers on POSIX host routes", () => {
  it.each(["sudo tar -xPf a.tar", "sudo -u root tar -xPf a.tar", "sudo rm -rf ~/", "doas tar -xPf a.tar", "pkexec tar -xPf a.tar",
    "run0 tar -xPf a.tar", "runuser -u operator -- tar -xPf a.tar",
    // pkexec(1) and run0(1) options, from their manuals.
    "pkexec --user x tar -xPf a.tar", "pkexec --disable-internal-agent tar -xPf a.tar", "run0 -u x tar -xPf a.tar",
    "run0 --user=x --setenv=A=1 --description d tar -xPf a.tar", "run0 --pty -g staff tar -xPf a.tar",
    // A text payload runs through the target account's shell.
    "sudo -s 'tar -xPf a.tar'", "sudo -i 'tar -xPf a.tar'", "su -c 'tar -xPf a.tar'", "su root -c 'tar -xPf a.tar'",
    // A target account's home directory is not known here, so the operand's writes are unresolved there.
    "sudo -i touch notes.txt", "su - root -c 'touch notes.txt'", "run0 -i touch notes.txt",
    // pkexec.c accepts -u; run0's sudo-mode parser (run.c) has --no-pager and the hidden -i alias --login.
    "pkexec -u root tar -xPf a.tar", "run0 --no-pager tar -xPf a.tar", "run0 --login tar -xPf a.tar",
    // pkexec starts in the target's home unless --keep-cwd; run0 -u/--area without -D starts in ~.
    "pkexec tee .ssh/authorized_keys", "run0 -u x tee .ssh/authorized_keys", "run0 --area x tee notes",
    // An option the grammar does not know still has its operand judged, from every word that could start it.
    "pkexec --zzz tar -xPf a.tar", "run0 --zzz tar -xPf a.tar", "sudo --zzz tar -xPf a.tar", "su --zzz -c 'tar -xPf a.tar'"])("%s", command => {
    expect([...HOST_ROUTES(command), ...HOST_ROUTES(command, "bash")]).toEqual(Array(8).fill(PROTECTED));
  });

  // The operand runs in the directory the wrapper names, so its relative targets resolve there.
  it.each([
    ["sudo -D ../x touch notes.txt", "touch ../x/notes.txt"], ["run0 --chdir=../x cp a b", "cp ../x/a ../x/b"],
    ["run0 -D ../x tar -xf a.tar -C out", "tar -xf ../x/a.tar -C ../x/out"], ["pkexec --keep-cwd --user x touch ../x", "touch ../x"],
    ["pkexec --keep-cwd touch notes.txt", "touch notes.txt"], ["doas -u x touch ../x", "touch ../x"],
    ["su root -c 'touch ../x'", "touch ../x"], ["runuser -u x -- touch notes.txt", "touch notes.txt"],
    ["run0 -D /etc -u x touch notes.txt", "touch /etc/notes.txt"],
  ])("%s is judged as %s", (wrapped, bare) => {
    expect([...HOST_ROUTES(wrapped), ...HOST_ROUTES(wrapped, "bash")]).toEqual([...HOST_ROUTES(bare), ...HOST_ROUTES(bare, "bash")]);
  });

  // Ignoring -D would leave `out` inside the project; the named directory moves it outside.
  it("resolves the operand's target in the directory -D names", () => {
    expect([...HOST_ROUTES("run0 -D up/x tar -xf a.tar -C out"), ...HOST_ROUTES("run0 -D up/x tar -xf a.tar -C out", "bash")])
      .toEqual(Array(8).fill(ESCAPE));
  });

  it.each(["touch notes.txt", "tar -xf a.tar -C ../x", "cp a ../x", "rm -rf ~/", "tar -xf a.tar"])("sudo %s is judged as the bare command", command => {
    expect([...HOST_ROUTES(`sudo ${command}`), ...HOST_ROUTES(`sudo ${command}`, "bash")])
      .toEqual([...HOST_ROUTES(command), ...HOST_ROUTES(command, "bash")]);
  });
});

// An unproven start directory is probed below the start. Links planted there (a cloned repository can ship them) must
// not make the probe land on the start, which would hide every write that moves with it.
// Regression guard for the old fixed-name probe; shell-path-policy-escalation-probe.test.ts proves the live existence guard.
describe("Escalation start directories with planted links", () => {
  const planted = ["ave-unresolved-working-directory", ..."0123456789abcdef"];
  beforeAll(() => {
    writeFileSync(join(project, "planted-links-sentinel"), "");
    for (const name of planted) symlinkSync(project, join(project, name), process.platform === "win32" ? "junction" : "dir");
  });
  // Remove each link itself (a junction is a directory reparse point); a recursive removal would delete the project.
  afterAll(() => {
    for (const name of planted) removeLinkOnly(join(project, name));
    expect(existsSync(join(project, "planted-links-sentinel"))).toBe(true);
  });
  it.each(["sudo -i touch notes.txt", "run0 -i touch notes.txt", "su - root -c 'touch notes.txt'", 'sudo -D "$X" touch notes.txt',
    "pkexec tee .ssh/authorized_keys"])("%s", command => {
    expect([...HOST_ROUTES(command), ...HOST_ROUTES(command, "bash")]).toEqual(Array(8).fill(PROTECTED));
  });
});

// Extractions the grammar proves keep their members under the target keep the ordinary card on both dialects.
describe("Archive extractions with members kept under the target", () => {
  // After `--`, --absolute-filenames is an operand (a pattern), not the option.
  it.each(["cpio -idv --no-absolute-filenames -F a.cpio", "cpio -i --no-absolute-filenames -F a.cpio -- --absolute-filenames", "bsdcpio -i -F a.cpio", "star -x -f a.tar", "pax -f a.tar",
    "pax -w -f out.tar src", "cpio -t -F a.cpio", "busybox tar -xf a.tar"])("%s", command => {
    expect([...HOST_ROUTES(command), ...HOST_ROUTES(command, "bash")]).toEqual([ASK, ALLOW, ASK, ALLOW, ASK, ALLOW, ASK, ALLOW]);
  });

  it.each(["star -x -f a.tar C=up/x", "cpio -i --no-absolute-filenames -D up/x -F a.cpio"])("%s", command => {
    expect([...HOST_ROUTES(command), ...HOST_ROUTES(command, "bash")]).toEqual(Array(8).fill(ESCAPE));
  });
});
