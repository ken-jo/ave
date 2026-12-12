import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { POWERSHELL_COMMAND_NAME_ROWS, POWERSHELL_UNICODE_SEPARATORS } from "../../__tests__/support/powershell-command-name-rows.js";
import { decidePermission } from "../decision-pipeline.js";
import { _powerShellCommandNamesForTest } from "../rules/powershell-exfiltration.js";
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
  ["Get-Content x.txt", SANDBOX, SANDBOX, SANDBOX, SANDBOX], // main: ASK, ALLOW, =, =
  ["Set-Content -Path ../outside.txt -Value y", ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  // pwsh on Linux and macOS reads `\` as a separator too. main on a POSIX host: SANDBOX in every column.
  [String.raw`Remove-Item ..\x`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  [String.raw`Set-Content ..\x -Value a`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  [String.raw`Copy-Item a ..\x`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  [String.raw`Remove-Item sub\..\..\x`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  ["Set-Content -Path C:/outside/x.txt -Value y", SANDBOX, SANDBOX, SANDBOX, SANDBOX], // main: ASK, ALLOW, =, =
  ["Set-Content -Path ~/x.txt -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Set-Content -Path .git/config -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Set-Content -Path .agents/commands/a:b.md -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Set-Content -Path .git/x:y -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path .git\hooks\pre-commit:s -Value y`, PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path $env:TEMP\x -Value y`, PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Set-Content -Path ${env:X} -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path HKCU:\Soft* -Value y`, PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  [String.raw`Remove-Item -Path HKCU:\Soft*`, PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Set-Content -Path HKCU`:\\Soft\\x -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Remove-Item -Path *.txt", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path HKCU:\Software\Foo -Value y`, ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Set-Content -Path Registry::HKEY_CURRENT_USER\Software\Foo -Value y`, ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  ["Set-Content -Path Env:fixture -Value y", ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  // main on a POSIX host: ASK, ALLOW, SANDBOX, SANDBOX; main on Windows: unchanged.
  ["Set-Content -Path C:fixture -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  ["Get-Content -Path Env:GITHUB_TOKEN", ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Set-Content -Path Microsoft.PowerShell.Core\Registry::HKEY_CURRENT_USER\Software\Foo -Value y`, ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Set-Content -Path Microsoft.PowerShell.Core\Environment::GITHUB_TOKEN -Value y`, ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Get-Content -Path Microsoft.PowerShell.Core\Environment::GITHUB_TOKEN`, ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Set-Content -Path \\?\C:\x -Value y`, PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path \\?\UNC\host\share\x -Value y`, PROTECTED, PROTECTED, PROTECTED, PROTECTED],
  [String.raw`Set-Content -Path \\.\pipe\x -Value y`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  [String.raw`Set-Content -Path \\.\C:\x -Value y`, ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  ["Set-Content -Path //host/share/x -Value y", ESCAPE, ESCAPE, ESCAPE, ESCAPE],
  ["Set-Content -Path file.txt:stream -Value y", ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  ["Get-Content file.txt:stream", ASK, ALLOW, ASK, ALLOW], // main: =, =, SANDBOX, SANDBOX
  [String.raw`Set-Content -Path C:\proj\f.txt:s -Value y`, PROTECTED, PROTECTED, PROTECTED, PROTECTED], // main: ASK, ALLOW, SANDBOX, SANDBOX
  ["Set-Content -Path 'x.txt' -Value y", SANDBOX, SANDBOX, SANDBOX, SANDBOX], // main: ASK, ALLOW, =, =
  ["Set-Content -Path \"x.txt\" -Value y", SANDBOX, SANDBOX, SANDBOX, SANDBOX], // main: ASK, ALLOW, =, =
  ["Set-Content -Path x`.txt -Value y", PROTECTED, PROTECTED, PROTECTED, PROTECTED],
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
});
afterEach(() => setProcessPlatform(originalPlatform));
afterAll(async () => { vi.unstubAllEnvs(); await cleanupTmpDir(root); });

function classify(command: string, platform: "win32" | "darwin", mode: "strict" | "auto" | "allow", sandboxed: boolean | "explicit-host" = true): string {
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
  const result = manager.checkDetailed("powershell", "builtin", "shell", null, {
    ruleSubject: { kind: "shell", dialect: "powershell", command, cwd: project },
    hostShellExecutionPlan: plan,
    shellExecution: { runsSandboxed: plan.sandboxed, environmentSnapshot: {} },
  });
  const outcome = result.pipelineRequest ? decidePermission(result.pipelineRequest).outcome : "-";
  return `${result.decision}/${result.reasonCode}/${result.pipelineRequest?.floor?.code ?? "-"}/${outcome}`;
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
    String.raw`Remove-Item ..\x`, String.raw`Set-Content ..\x -Value a`, String.raw`Copy-Item a ..\x`,
    String.raw`Write-Output a > ..\x`, String.raw`Out-File -FilePath ..\x`, String.raw`Get-Content ..\x`, "Get-ChildItem -Recurse ..\\",
    // Cmdlets the policy table does not list.
    String.raw`Compress-Archive -Path a -DestinationPath ..\x`, String.raw`Microsoft.PowerShell.Archive\Compress-Archive -Path a -DestinationPath ..\x`,
    String.raw`Start-Transcript -Path ..\x`, String.raw`Set-Acl ..\x`, String.raw`Get-FileHash ..\x`,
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
  ].flatMap(template => ["../x", String.raw`..\x`].map(parent => template.replace("{x}", parent)));
  it.each(commands)("%s", command => {
    expect([false, "explicit-host"].flatMap(route => (["strict", "allow"] as const).map(mode => classify(command, "darwin", mode, route as false | "explicit-host"))))
      .toEqual([ESCAPE, ESCAPE, ESCAPE, ESCAPE]);
  });
});

// The common-parameter grammar belongs to cmdlets; on an archive program it read `-d` as -Debug and dropped the target.
// An alias definition refuses before any card, ahead of the path it would reach.
describe("PowerShell alias definitions on POSIX host routes", () => {
  it.each(["Set-Alias z Remove-Item; z ../x", "Set-Alias z Compress-Archive; z -Path a -DestinationPath ../x"])("%s", command => {
    expect([false, "explicit-host"].flatMap(route => (["strict", "allow"] as const).map(mode => classify(command, "darwin", mode, route as false | "explicit-host"))))
      .toEqual(Array(4).fill("deny/powershell-alias-definition/project-escape/deny"));
  });
});

describe("PowerShell archive program options on POSIX host routes", () => {
  it.each(["unzip a.zip -d ../x", String.raw`unzip a.zip -d ..\x`])("%s", command => {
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
    "Write-Output '$C:x'", "# $C:x", "$" + "{C:x} += 'a'", "$" + "{alias:Get-Content} = 'Remove-Item'; Get-Content .git/config", "$" + "{function:Get-Content} = { 'x' }",
    "$HKCU:x = 'a'", "$" + "{workflow:x} = 'a'", "Remove-PSDrive env; New-PSDrive env FileSystem D:/; $" + "{env:x} = 'a'", "$" + "{env:x} = 'a'; ndr env FileSystem D:/", "Microsoft.PowerShell.Management\\New-PSDrive env FileSystem D:/; $env:x = 'a'",
    "& 'new-psdrive' env FileSystem D:/; $env:x = 'a'", "mount env FileSystem D:/ -Scope Global -Persist; $env:x = 'a'",
    "NEW-PSDRIVE workflow FileSystem D:/; $" + "{workflow:x} = 'a'",  "New-PSDrive -Name workflow -PSProvider FileSystem -Root D:/; $" + "{workflow:x} = 'a'", "$x = $" + "{C:x}", "Write-Output $" + "{D:/outside/secret}", "Write-Output \"$C:x\""])("%s", command => {
    expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route)))).toEqual(Array(9).fill(DENIED));
  });
  it.each([
    ["$x = 1", [ASK, REVIEWED, ALLOW]], ["$script:x = 1", [ASK, REVIEWED, ALLOW]], ["$global:y", [ASK, REVIEWED, ALLOW]],
    ["Write-Output $using:x", [ASK, REVIEWED, ALLOW]],
    ["Get-Content mount.txt; Write-Output $env:PATH", [ASK, REVIEWED, ALLOW]], ["git log --grep mount; Write-Output $env:PATH", [ASK, REVIEWED, ALLOW]], ["Write-Output $env:PATH", [ASK, REVIEWED, ALLOW]], ["$env:FOO = '1'", [ASK, REVIEWED, ALLOW]],
    ["Set-Content -Path ../outside.txt -Value y", [ESCAPE, ESCAPE, ESCAPE]],
    // main: ASK, REVIEWED, ALLOW for the drive-relative targets
    ["md C:y", [PROTECTED, PROTECTED, PROTECTED]], ["md -Path C:y", [PROTECTED, PROTECTED, PROTECTED]],
    ["mkdir C:y", [PROTECTED, PROTECTED, PROTECTED]], ["mkdir -Path C:y", [PROTECTED, PROTECTED, PROTECTED]],
    // Removing a drive may unmap a persisted network drive; main: ASK, REVIEWED, ALLOW
    ...["Remove-PSDrive x", "rdr x -Scope Global", "REMOVE-PSDRIVE x", "Microsoft.PowerShell.Management\\Remove-PSDrive x", "& 'Remove-PSDrive' x", "Remove-P`SDrive Q"]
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
      ". \"ndr\" x FileSystem D:/", "mount x FileSystem D:/ -Persist", "New-P`SDrive x FileSystem D:/", "Remove-PSDrive variable; New-PSDrive variable FileSystem D:/; $" + "{variable:x} = 'a'"]
      .map(command => [command, "deny/powershell-drive-mapping/-/deny"] as const),
    ...["Set-Alias x New-PSDrive; x y FileSystem D:/", "sal y Remove-PSDrive; y env", "New-Alias y Remove-PSDrive; y env", "nal y rdr; y env",
      "Microsoft.PowerShell.Utility\\Set-Alias y rdr; y env", "Set-A`lias y rdr; y env"].map(command => [command, "deny/powershell-alias-definition/-/deny"] as const),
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
    ["Get-Content ab.txt", [SANDBOX, SANDBOX, SANDBOX]], ["Get-Content a`qb.txt", [ASK, "ask/review-required/-/ask", ALLOW]],
  ] as const)("%s keeps its main decision", (command, contained) => {
    expect(ROUTES.flatMap(route => MODES.map(mode => classify(command, "win32", mode, route))))
      .toEqual([...contained, ASK, "ask/review-required/-/ask", ALLOW, ASK, "ask/review-required/-/ask", ALLOW]);
  });
});

// A seeded corpus of name and target spellings, read by the decision and by the real Windows PowerShell parser.
function commandSpellingCorpus(seed: number): string[] {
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
  const corpus: string[] = [];
  for (const name of NAMES) {
    const add = (spelled: string, separator = " ", spelledTarget = target) => corpus.push(build(spelled, separator, spelledTarget, name));
    for (let at = 0; at <= name.length; at += 1) add(insert(name, at, "`"));
    for (let at = 0; at <= target.length; at += 1) add(name, " ", insert(target, at, "`"));
    for (const quote of ["'", "\""]) {
      for (let count = 0; count < 4; count += 1) {
        const start = pick(name.length);
        const end = start + 1 + pick(name.length - start);
        add(insert(insert(name, end, quote), start, quote));
      }
    }
    for (const separator of SEPARATORS) add(name, separator);
    for (const [open, close] of QUOTES) {
      add(name, " ", `${open}${target}${close}`);
      add(`& ${open}${name}${close}`);
    }
    for (const dash of DASHES) if (name.includes("-")) add(name.replace("-", dash));
    for (let count = 0; count < 3; count += 1) add(insert(name, 1 + pick(name.length - 1), "`\n"));
    add(name, " ", insert(target, 1 + pick(target.length - 1), "`\n"));
    for (let count = 0; count < 3; count += 1) add([...name].map((char) => random() < 0.5 ? char.toUpperCase() : char.toLowerCase()).join(""));
    for (let count = 0; count < 3; count += 1) {
      add(insert(name.replace("-", DASHES[pick(DASHES.length)] ?? "-"), pick(name.length), "`"), SEPARATORS[pick(SEPARATORS.length)]);
    }
  }
  const targets = [target, `'${target}'`, `"${target}"`, insert(target, 3, "`"), ...QUOTES.map(([open, close]) => `${open}${target}${close}`)];
  for (const spelled of targets) for (const operator of [" > ", " >", " >> ", " 2> ", " 3> ", " *> "]) corpus.push(`Write-Output x${operator}${spelled}`);
  return corpus;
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
  [ordered]@{ errors = $errors.Count; commands = $commands }
}
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
ConvertTo-Json -InputObject @($out) -Depth 6 -Compress
`;

type NativeReading = { errors: number; commands: { name: string | null; resolved: string | null; values: string[]; redirects: string[] }[] };

function nativeReadings(commands: readonly string[]): NativeReading[] {
  const powerShell = join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(powerShell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(NATIVE_NAMES_SCRIPT, "utf16le").toString("base64")], {
    input: JSON.stringify(commands.map((command) => Buffer.from(command, "utf8").toString("base64"))), windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
  });
  expect(result.status, result.stderr?.toString("utf8")).toBe(0);
  return JSON.parse(result.stdout.toString("utf8")) as NativeReading[];
}

describe.runIf(process.platform === "win32")("PowerShell command spellings against the native parser", () => {
  const PROTECTED_WRITES = new Set(["set-content", "add-content", "clear-content", "remove-item", "new-item", "out-file"]);
  const FLOOR = /^deny\/|\/ask-forced$/u;
  it("reads each name as the parser does or takes the analysis limit, and never lets a parser-resolved protected write through", () => {
    const corpus = commandSpellingCorpus(948);
    const native = nativeReadings(corpus);
    expect(native).toHaveLength(corpus.length);
    const misread: string[] = [];
    const failOpen: string[] = [];
    let writes = 0;
    for (const [index, command] of corpus.entries()) {
      const reading = native[index];
      if (reading === undefined || reading.errors > 0) continue;
      const decision = _powerShellCommandNamesForTest(command);
      if (!decision.limited && JSON.stringify(decision.names) !== JSON.stringify(reading.commands.map((entry) => entry.name ?? undefined))) misread.push(command);
      const protectedTarget = (value: string) => value.replaceAll("\\", "/").toLowerCase() === ".git/config";
      const writesProtected = reading.commands.some((entry) => entry.redirects.some(protectedTarget)
        || PROTECTED_WRITES.has(entry.resolved?.toLowerCase() ?? "") && entry.values.some(protectedTarget));
      if (!writesProtected) continue;
      writes += 1;
      const outcomes = ([false, "explicit-host"] as const).map((route) => classify(command, "win32", "allow", route));
      if (outcomes.some((outcome) => !FLOOR.test(outcome))) failOpen.push(`${JSON.stringify(command)} ${outcomes.join(" ")}`);
    }
    expect(corpus.length).toBeGreaterThan(600);
    expect(writes).toBeGreaterThan(400);
    expect(failOpen).toEqual([]);
    expect(misread).toEqual([]);
  }, 600_000);
});
