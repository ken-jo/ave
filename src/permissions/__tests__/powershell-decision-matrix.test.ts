import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir, removeLinkOnly } from "../../__tests__/support/tmp-dir-teardown.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { decidePermission } from "../decision-pipeline.js";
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

function classify(command: string, platform: "win32" | "darwin", mode: "strict" | "allow", sandboxed: boolean | "explicit-host" = true, dialect: "powershell" | "bash" = "powershell"): string {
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
  const result = manager.checkDetailed(dialect, "builtin", "shell", null, {
    ruleSubject: { kind: "shell", dialect, command, cwd: project },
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
    "Set-Alias z Remove-Item; z {x}",
    "Set-Alias z Compress-Archive; z -Path a -DestinationPath {x}",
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
describe("PowerShell archive program options on POSIX host routes", () => {
  it.each(["unzip a.zip -d ../x", String.raw`unzip a.zip -d ..\x`])("%s", command => {
    expect([false, "explicit-host"].flatMap(route => (["strict", "allow"] as const).map(mode => classify(command, "darwin", mode, route as false | "explicit-host"))))
      .toEqual([ESCAPE, ESCAPE, ESCAPE, ESCAPE]);
  });
});

// Archive output directories, bound by the native archive grammar. main ran every one of these in Allow with no card on
// both host routes (Default showed the ordinary shell card); `7z e a.7z -o"../x"` already asked.
const HOST_ROUTES = (command: string, dialect: "powershell" | "bash" = "powershell") =>
  ([false, "explicit-host"] as const).flatMap(route => (["strict", "allow"] as const).map(mode => classify(command, "darwin", mode, route, dialect)));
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
    "7z x a.7z -o../x", String.raw`7z x a.7z -o..\x`, "7zr x a.7z -o../x", "tar -x -f a.tar --directory=../x", "tar.exe -x -f a.tar --directory=../x",
    "tar -xf a.tar --dir=../x", "tar -xfa.tar -C../x", "tar -xf a.tar --one-top-level=../x", "unzip a.zip -d../x",
    "bsdtar -xf a.tar -C../x", "gtar -xf a.tar --directory=../x", "bsdunzip a.zip -d../x",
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
    expect([...HOST_ROUTES("run0 -D ../x tar -xf a.tar -C out"), ...HOST_ROUTES("run0 -D ../x tar -xf a.tar -C out", "bash")])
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

  it.each(["star -x -f a.tar C=../x", "cpio -i --no-absolute-filenames -D ../x -F a.cpio"])("%s", command => {
    expect([...HOST_ROUTES(command), ...HOST_ROUTES(command, "bash")]).toEqual(Array(8).fill(ESCAPE));
  });
});
