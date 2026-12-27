import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { PermissionManager } from "../permission-manager.js";
import { canonicalPowerShellName, POWERSHELL_COMMAND_POLICIES } from "../rules/powershell-command-policy.js";
import { inspectPowerShellPermissionPaths, powerShellRuleShape } from "../rules/powershell-exfiltration.js";

let root: string;
let project: string;
let outside: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "powershell-bindings-")));
  project = join(root, "workspace"); outside = join(root, "external");
  mkdirSync(project); mkdirSync(outside);
  writeFileSync(join(outside, ".env"), "SYNTHETIC=value");
  vi.stubEnv("AVE_HOME", join(root, "profile"));
  symlinkSync(outside, join(project, "junction"), "junction");
  symlinkSync(outside, join(project, "directory-link"), process.platform === "win32" ? "junction" : "dir");
});
afterEach(async () => { vi.unstubAllEnvs(); await cleanupTmpDir(root); });

it.each(["-r", "-s", "-Rec", "-Depth 2", "-de 2", "-Depth:2"])("retains escaped targets after the supported parameter %s", (parameter) => {
  for (const command of ["gci", "Get-ChildItem", "ls"]) for (const link of ["junction", "directory-link"]) {
    const evidence = inspectPowerShellPermissionPaths(`${command} ${parameter} '${link}'`, project);
    expect(evidence.paths.some((path) => path.projectEscape && path.canonical === outside), `${command} ${parameter} ${link}`).toBe(true);
  }
});

it("resolves abbreviated named source and destination bindings with their own effects", () => {
  const result = inspectPowerShellPermissionPaths("Copy-Item -Li junction/.env -Dest .GIT/config -Rec", project);
  expect(result.paths.some((path) => path.effect === "read" && path.projectEscape && path.secret !== null)).toBe(true);
  expect(result.paths.some((path) => path.effect === "write" && path.protectedControl === ".git")).toBe(true);
});

it.each([
  ["Copy-Item -LiteralPath notes.txt .git/config", "notes.txt", ".git/config"],
  ["Copy-Item .git/config -LiteralPath notes.txt", "notes.txt", ".git/config"],
  ["Copy-Item -Destination .git/config notes.txt", "notes.txt", ".git/config"],
  ["Copy-Item notes.txt -Destination .git/config", "notes.txt", ".git/config"],
  ["Copy-Item -Destination .git/config -LiteralPath notes.txt", "notes.txt", ".git/config"],
  ["Expand-Archive -LiteralPath archive.zip .git/hooks", "archive.zip", ".git/hooks"],
  ["Expand-Archive .git/hooks -LiteralPath archive.zip", "archive.zip", ".git/hooks"],
  ["Expand-Archive -DestinationPath .git/hooks archive.zip", "archive.zip", ".git/hooks"],
  ["Expand-Archive archive.zip -DestinationPath .git/hooks", "archive.zip", ".git/hooks"],
  ["Expand-Archive -DestinationPath .git/hooks -LiteralPath archive.zip", "archive.zip", ".git/hooks"],
])("binds remaining positional paths after named parameters in %s", (command, source, destination) => {
  const result = inspectPowerShellPermissionPaths(command, project);
  expect(result.paths).toEqual(expect.arrayContaining([
    expect.objectContaining({ canonical: join(project, source), effect: "read" }),
    expect.objectContaining({ canonical: join(project, destination), effect: "write", protectedControl: ".git" }),
  ]));
  expect(result.paths.filter(path => path.canonical === join(project, source)).every(path => path.effect === "read")).toBe(true);
  expect(result.paths.filter(path => path.canonical === join(project, destination)).every(path => path.effect === "write")).toBe(true);
});

it.each([
  "Copy-Item -LiteralPath .git/config out.txt",
  "Copy-Item -Destination out.txt .git/config",
  "Expand-Archive -LiteralPath .git/archive.zip out",
  "Expand-Archive -DestinationPath out .git/archive.zip",
])("retains protected-looking sources as reads with mixed bindings in %s", command => {
  const result = inspectPowerShellPermissionPaths(command, project);
  expect(result.paths.some(path => path.effect === "read" && path.canonical.includes(".git"))).toBe(true);
  expect(result.paths.some(path => path.effect === "write" && path.protectedControl !== undefined)).toBe(false);
});

it.each(["-LiteralPath", "-Li", "-pAtH"])("keeps protected-path reads outside the mutation floor through %s", (parameter) => {
  const result = inspectPowerShellPermissionPaths(`Get-ChildItem ${parameter} '.GIT\\objects'`, project);
  expect(result.paths).not.toHaveLength(0);
  expect(result.paths.every((path) => path.effect === "read" && path.protectedControl === undefined)).toBe(true);
});

it("keeps a dynamic parameter value uncertain without making it a filesystem target", () => {
  const result = inspectPowerShellPermissionPaths("gci -Depth $limit ordinary", project);
  expect(result.unproven).toBe(true);
  expect(result.paths).toHaveLength(1);
  expect(result.paths[0]).toMatchObject({ canonical: join(project, "ordinary"), projectEscape: false, protectedControl: undefined });
});

it("retains later path candidates when a parameter binding is ambiguous", () => {
  const result = inspectPowerShellPermissionPaths("gci -d 2 junction", project);
  expect(result.unproven).toBe(true);
  expect(result.paths.some((path) => path.projectEscape && path.canonical === outside)).toBe(true);
});

it("keeps quoted flag-like path operands as paths", () => {
  const result = inspectPowerShellPermissionPaths("gci '-r'", project);
  expect(result.paths.some((path) => path.canonical === join(project, "-r"))).toBe(true);
});

it.each([
  "Set-Content -Path $target -Value x",
  "cp.exe $source out.txt",
  "Set-Content -Path $(Get-Location) -Value x",
  "Set-Content -Path '*.txt' -Value x",
  "Tee-Object -FilePath $target",
  "Copy-Item source.txt $target",
  "Copy-Item @source out.txt",
  "Expand-Archive -Path archive.zip -DestinationPath $target",
  "Move-Item source.txt $target",
  "cp.exe source.txt @targets",
  "New-Item -Path ordinary -Name $target",
  "Invoke-WebRequest -Uri https://service.example -OutFile $target",
  "Write-Output x > $target",
  "Write-Output x > $(Get-Location)",
  "Write-Output x > *.txt",
  "& { Set-Content -Path $target -Value x }",
  "Write-Output $(Set-Content -Path $target -Value x)",
  "$script = { Set-Content -Path $target -Value x }; & $script",
  "function change { Set-Content -Path $target -Value x }; change",
  "function change { Set-Content -Path $target -Value x }; & { change }",
  "$script = { Set-Content -Path $target -Value x }; if ($true) { & $script }",
  "function global:change { Set-Content -Path $target -Value x }; change",
  "function change { Set-Content -Path $target -Value x }; & ('change')",
  "function change { Set-Content -Path $target -Value x }; & $callTarget",
  "$script = { Write-Output safe }; function change { Set-Content -Path $target -Value x }; $script = 'change'; & $script",
  "$script:code = { Set-Content -Path $target -Value x }; & ${script:code}",
  "Write-Output $(Write-Output x > $target)",
])("retains a possibly protected mutation target in %s", (command) => {
  const result = inspectPowerShellPermissionPaths(command, project);
  expect(result.unknownProtectedWrite).toEqual(expect.any(String));
});

// The lexer does not model curly quote delimiters or a quote inside a bare word, so the whole command is unproven
// (the analysis limit).
it.each(["Set-Content -Path “$target” -Value x", '7z e a.7z -o"../x"'])("leaves %s unproven", (command) => {
  expect(inspectPowerShellPermissionPaths(command, project).unproven).toBe(true);
});

it.each([
  "Get-Content $source",
  "Get-Content “$source”",
  "Set-Content out.txt -Value $data",
  "Set-Content out.txt $data",
  "Copy-Item $source out.txt",
  "Expand-Archive -Path $source -DestinationPath ordinary",
  "Tee-Object -Variable $variableName",
  "Write-Output '.git/config'",
  "Write-Output { Set-Content -Path .git/config -Value x }",
  "$script = { Set-Content -Path $target -Value x }",
  "function change { Set-Content -Path $target -Value x }",
  "function outer { inner }; function inner { Set-Content -Path $target -Value x }",
  "git config --file .git/config remote.origin.url",
  "Write-Output x > out.txt",
  "Set-Content -LiteralPath 'out*' -Value x",
])("does not invent an unknown write target from data or a proven target in %s", (command) => {
  const result = inspectPowerShellPermissionPaths(command, project);
  expect(result.unknownProtectedWrite).toBeUndefined();
  expect(result.paths.some((path) => path.effect === "write" && path.protectedControl !== undefined)).toBe(false);
});

it.each([
  "Set-Content -Path $env:OUTPUT -Value x",
  'Set-Content -Path "${env:WORKSPACE}/out.txt" -Value x',
  "Write-Output x > $env:OUTPUT",
  'Write-Output x > "${env:WORKSPACE}/out.txt"',
])("uses a supplied host environment snapshot only as path evidence in %s", (command) => {
  const result = inspectPowerShellPermissionPaths(command, project, { OUTPUT: join(project, "out.txt"), WORKSPACE: project });
  expect(result.unknownProtectedWrite).toBeUndefined();
  expect(result.paths.some((path) => path.effect === "write" && path.canonical === join(project, "out.txt"))).toBe(true);
  expect(result.paths.some((path) => path.protectedControl !== undefined)).toBe(false);
  expect(powerShellRuleShape(command)).not.toMatchObject({ ok: true, opaque: null });
});

it.each(["Set-Content -Path $env:OUTPUT -Value x", "Write-Output x > $env:OUTPUT"])("preserves a protected environment-resolved target in %s", (command) => {
  const result = inspectPowerShellPermissionPaths(command, project, { OUTPUT: join(project, ".git", "config") });
  expect(result.paths.some((path) => path.effect === "write" && path.protectedControl === ".git")).toBe(true);
});

it.each([
  "git config core.hooksPath /tmp",
  "git config --global core.hooksPath /tmp",
  "git remote add backup https://service.example/repo",
  "git update-ref refs/heads/work HEAD",
  "git symbolic-ref HEAD refs/heads/work",
  "& { git config core.hooksPath /tmp }",
  "Write-Output $(git config core.hooksPath /tmp)",
])("collects the shared implicit metadata target in %s", (command) => {
  const result = inspectPowerShellPermissionPaths(command, project);
  expect(result.paths.some((path) => path.effect === "write" && path.protectedControl !== undefined)).toBe(true);
});

it.each([
  "Set-Location .git; Set-Content config x",
  "Set-Location .git; Write-Output x > config",
  "Set-Location $location; Set-Content config x",
  "Set-Location $location; Write-Output x > config",
  "Set-Location $location; cp.exe source.txt config",
])("preserves mutation evidence after a location change in %s", (command) => {
  mkdirSync(join(project, ".git"));
  const result = inspectPowerShellPermissionPaths(command, project);
  expect(Boolean(result.unknownProtectedWrite) || result.paths.some((path) => path.effect === "write" && path.protectedControl === ".git")).toBe(true);
});

it("binds a relative explicit metadata file to the command's selected directory", () => {
  const result = inspectPowerShellPermissionPaths("git -C junction config --file relative core.hooksPath /tmp", project);
  expect(result.paths.some((path) => path.effect === "write" && path.canonical === join(outside, "relative"))).toBe(true);
  expect(result.paths.some((path) => path.effect === "write" && path.canonical === join(project, "relative"))).toBe(false);
});

it("distinguishes exhausted evidence budgets from an ordinary rule-proof length limit", () => {
  const limited = inspectPowerShellPermissionPaths("Write-Output x;".repeat(2_048), project);
  expect(limited.evidenceLimitExceeded).toBe(true);
  const ordinary = inspectPowerShellPermissionPaths(`Write-Output '${"x".repeat(3_000)}'`, project);
  expect(ordinary.evidenceLimitExceeded).toBeUndefined();
  expect(ordinary.unknownProtectedWrite).toBeUndefined();
});

it.each([
  "env cmdkey /list",
  "npx cmdkey /list",
  "npx vaultcmd /listcreds:Windows",
  "nohup rundll32 keymgr.dll,KRShowKeyMgr",
])("retains admission evidence at a forwarded native credential-store head: %s", command => {
  for (const text of [command, `& ${command}`]) {
    expect(inspectPowerShellPermissionPaths(text, project).credentialStore).toBe("Host credential store access");
  }
});

it.each(["setsid --bogus cmdkey.exe /list", "& setsid --bogus cmdkey.exe /list"])("does not treat an uncertain wrapper operand as a bound credential-store operation: %s", command => {
  expect(inspectPowerShellPermissionPaths(command, project).credentialStore).toBeNull();
});

it("preserves explicit cmdlet aliases beside exact native executable names", () => {
  expect(canonicalPowerShellName("copy")).toBe("copy-item");
  expect(canonicalPowerShellName("cpi")).toBe("copy-item");
  expect(canonicalPowerShellName("copy.exe")).toBe("copy.exe");
  expect(POWERSHELL_COMMAND_POLICIES[canonicalPowerShellName("copy.exe")]?.native).toBe("opaque");
  expect(canonicalPowerShellName("cmdkey")).toBe("cmdkey.exe");
  expect(canonicalPowerShellName("xcopy.exe")).toBe("xcopy");
});

it.each(["strict", "auto", "allow"] as const)("retains the protected destination of a mixed-binding copy alias in %s mode", mode => {
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode(mode);
  const command = "copy .git/config -LiteralPath notes.txt";
  const context = { ruleSubject: { kind: "shell" as const, dialect: "powershell" as const, command, cwd: project }, shellExecution: { runsSandboxed: true } };
  const pending = manager.checkDetailed("powershell", "builtin", "shell", null, context);
  expect(pending).toMatchObject({ decision: "ask", forceModal: true, reasonCode: "protected-path" });
  expect(pending.reviewer).toBeUndefined();
  expect(manager.checkDetailed("powershell", "builtin", "shell", null, { ...context, headless: true }))
    .toMatchObject({ decision: "deny", reasonCode: "no-approver" });
});

it("retains a protected source as a read through the explicit copy alias", () => {
  const command = "copy -LiteralPath .git/config out.txt";
  const result = inspectPowerShellPermissionPaths(command, project);
  expect(result.paths).toEqual(expect.arrayContaining([
    expect.objectContaining({ canonical: join(project, ".git", "config"), effect: "read" }),
    expect.objectContaining({ canonical: join(project, "out.txt"), effect: "write" }),
  ]));
  expect(result.paths.some(path => path.protectedControl !== undefined)).toBe(false);
  expect(result.unknownProtectedWrite).toBeUndefined();
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode("allow");
  const decision = manager.checkDetailed("powershell", "builtin", "shell", null, {
    ruleSubject: { kind: "shell", dialect: "powershell", command, cwd: project }, shellExecution: { runsSandboxed: true },
  });
  expect(decision.decision).toBe("allow");
  expect(decision.forceModal).toBeUndefined();
  expect(decision.pipelineRequest?.floor).toBeUndefined();
});

// pwsh reads `\` as a provider path separator on every host (the alternate separator on Linux and macOS).
it.each([
  [String.raw`Remove-Item ..\x`, "x"],
  [String.raw`Set-Content ..\x -Value a`, "x"],
  [String.raw`Set-Content -LiteralPath ..\x -Value a`, "x"],
  [String.raw`Copy-Item a ..\x`, "x"],
  [String.raw`Remove-Item workspace-sub\..\..\x`, "x"],
  [String.raw`Set-Location ..\; Remove-Item x`, "x"],
])("binds a backslash parent spelling outside the project in %s", (command, relative) => {
  mkdirSync(join(project, "workspace-sub"));
  const result = inspectPowerShellPermissionPaths(command, project);
  expect(result.paths.some(path => path.canonical === join(root, relative) && path.effect === "write")).toBe(true);
  expect(result.paths.some(path => path.effect === "write" && path.canonical.startsWith(project))).toBe(false);
});

it.each([String.raw`Remove-Item ..\x`, String.raw`Set-Content ..\..\x -Value a`, String.raw`Copy-Item a ..\x`])(
  "marks a backslash parent write in %s as a project escape", (command) => {
    const result = inspectPowerShellPermissionPaths(command, project);
    expect(result.paths.some(path => path.effect === "write" && path.projectEscape)).toBe(true);
  },
);

it.skipIf(process.platform === "win32")("reads a leading backslash as the POSIX root", () => {
  const result = inspectPowerShellPermissionPaths(String.raw`Remove-Item \x`, project);
  expect(result.paths).toEqual([expect.objectContaining({ canonical: "/x", effect: "write", deleteIntent: true })]);
});

it("binds the folded reading of a relative mixed spelling outside the project", () => {
  const result = inspectPowerShellPermissionPaths(String.raw`Remove-Item ..\x/y`, project);
  expect(result.paths.some(path => path.canonical === join(root, "x", "y") && path.effect === "write" && path.projectEscape)).toBe(true);
});

it.skipIf(process.platform === "win32")("keeps the literal reading of a relative mixed spelling", () => {
  // pwsh may keep a mixed spelling literally; that reading names a file inside the outside folder.
  const result = inspectPowerShellPermissionPaths(String.raw`Remove-Item ../external/..\workspace\f`, project);
  expect(result.paths.map(path => path.canonical)).toEqual(expect.arrayContaining([join(project, "f"), join(outside, String.raw`..\workspace\f`)]));
  expect(result.paths.some(path => path.canonical === join(outside, String.raw`..\workspace\f`) && path.projectEscape)).toBe(true);
});

it.skipIf(process.platform === "win32")("keeps both readings of a rooted path that mixes separators", () => {
  // pwsh keeps an existing rooted mixed spelling literally, so the outside literal name stays an escape.
  const result = inspectPowerShellPermissionPaths(`Remove-Item ${outside}/..\\workspace\\f`, project);
  expect(result.paths.map(path => path.canonical)).toEqual(expect.arrayContaining([join(project, "f"), `${outside}/..\\workspace\\f`]));
  expect(result.paths.some(path => path.canonical === `${outside}/..\\workspace\\f` && path.projectEscape)).toBe(true);
});

it.skipIf(process.platform === "win32")("leaves the location unknown after a rooted mixed Set-Location", () => {
  const result = inspectPowerShellPermissionPaths(`Set-Location ${outside}/..\\workspace; Set-Content x -Value a`, project);
  expect(result.unknownProtectedWrite).toBeDefined();
});

// Cmdlets the policy table does not list still bind provider paths; only native programs receive the spelling.
it.each([
  String.raw`Compress-Archive -Path a -DestinationPath ..\x`,
  String.raw`Microsoft.PowerShell.Archive\Compress-Archive -Path a -DestinationPath ..\x`,
  String.raw`Start-Transcript -Path ..\x`,
  String.raw`Set-Acl ..\x`,
  String.raw`Get-FileHash ..\x`,
])("reads an unlisted cmdlet's backslash parent operand as outside the project in %s", (command) => {
  const result = inspectPowerShellPermissionPaths(command, project);
  expect(result.paths.some(path => path.canonical === join(root, "x") && path.projectEscape)).toBe(true);
});

// The table binds tar, unzip and 7z by parameter like cmdlets, and maps `rm` to Remove-Item. On a POSIX host
// those run as native binaries that receive `..\x` as one name, so the folded reading is deliberately stricter.
it.each([String.raw`tar -xf a.tar -C ..\x`, String.raw`unzip a.zip -d ..\x`, String.raw`rm ..\x`])(
  "keeps the stricter folded reading for %s", (command) => {
    const result = inspectPowerShellPermissionPaths(command, project);
    expect(result.paths.some(path => path.canonical === join(root, "x") && path.projectEscape)).toBe(true);
  },
);

// An alias or function defined in the same command, and a dot-sourced cmdlet, reach the same provider paths.
const INDIRECT_PARENT_WRITES = [
  "Set-Alias z Remove-Item; z {x}",
  "Set-Alias z Compress-Archive; z -Path a -DestinationPath {x}",
  "New-Alias z Remove-Item; z {x}",
  "function f { Compress-Archive -Path a -DestinationPath $args[0] }; f {x}",
  ". Remove-Item {x}",
  ". Compress-Archive -Path a -DestinationPath {x}",
];
it.each(INDIRECT_PARENT_WRITES.flatMap(template => ["../x", String.raw`..\x`].map(parent => template.replace("{x}", parent))))(
  "binds an indirect cmdlet's parent operand outside the project in %s", (command) => {
    const result = inspectPowerShellPermissionPaths(command, project);
    expect(result.paths.some(path => path.canonical === join(root, "x") && path.projectEscape)).toBe(true);
  },
);

// A program the table binds by parameter is not a cmdlet, so `-d` and `-v` are its own options, not -Debug or -Verbose.
it.each(["unzip a.zip -d ../x", String.raw`unzip a.zip -d ..\x`, "unzip a.zip -d ../x -v", "tar -xf a.tar -v -C ../x", "7z x a.7z -v ../x"])(
  "keeps every operand of the archive program in %s", (command) => {
    const result = inspectPowerShellPermissionPaths(command, project);
    expect(result.paths.some(path => path.canonical === join(root, "x") && path.projectEscape)).toBe(true);
  },
);

// Every output-directory spelling of the archive programs, as their manuals give them: tar `-C dir`, `-Cdir`,
// `--directory=dir` (or any unambiguous prefix), `--directory dir` and `--one-top-level=dir`; unzip `-d exdir` and
// `-dexdir`; 7-Zip `-o{dir}`, under each name the programs install as.
const ARCHIVE_PARENT_TARGETS = [
  "7z x a.7z -o../x", String.raw`7z x a.7z -o..\x`, "7zr x a.7z -o../x", "7za x a.7z -o../x",
  "tar -x -f a.tar --directory=../x", "tar.exe -x -f a.tar --directory=../x", "tar -xf a.tar --dir=../x", "tar -xf a.tar --directory ../x",
  "tar -xfa.tar -C../x", "tar -C ../x -xf a.tar", "tar -xf a.tar --one-top-level=../x",
  "unzip a.zip -d../x", "unzip -d ../x a.zip", String.raw`unzip a.zip -d..\x`,
  "bsdtar -xf a.tar -C../x", "gtar -xf a.tar --directory=../x", "gnutar -xf a.tar --one-top-level=../x", "bsdunzip a.zip -d../x",
  "star -x -f a.tar C=../x", "cpio -i --no-absolute-filenames -D ../x -F a.cpio", "pax -w -f ../x src",
];
it.each(ARCHIVE_PARENT_TARGETS)("binds the archive program's output directory as an outside write in %s", (command) => {
  const result = inspectPowerShellPermissionPaths(command, project);
  expect(result.paths.some(path => path.canonical === join(root, "x") && path.effect === "write" && path.projectEscape)).toBe(true);
});

// Options that let archive members choose where they land, and a target known only at run time, leave the write unknown.
it.each(["tar -xPf a.tar", "tar xPf a.tar", "tar -xf a.tar --absolute-names", "tar -xf a.tar --xform=s,a,b,", "tar -xf a.tar -s ,a,b,",
  "unzip -: a.zip", "7z x a.7z -spf", "7z x a.7z -spf2", "7z x a.7z -o$d",
  "bsdtar -xPf a.tar", "bsdtar -xf a.tar --absolute-paths", "bsdtar -xf a.tar -s ,^,../,", "gtar -xf a.tar --transform=s,^,../,", "gnutar -xPf a.tar",
  "pax -rf a.tar", "cpio -i -F a.cpio", "cpio -pdm out", "busybox cpio -i -F a.cpio", "busybox tar -xPf a.tar", "star -x -/ -f a.tar",
  "sudo tar -xPf a.tar", "pkexec tar -xPf a.tar", "sudo rm -rf ~/"])("leaves the archive write target unknown in %s", (command) => {
  expect(inspectPowerShellPermissionPaths(command, project).unknownProtectedWrite).toBeDefined();
});

it.each(["tar -xpf a.tar", "tar -xf a.tar -C out", "tar -tvf a.tar", "tar -cPf out.tar src", "7z a out.7z -spf src", "unzip -o a.zip",
  "cpio -i --no-absolute-filenames -F a.cpio", "bsdcpio -i -F a.cpio", "star -x -f a.tar", "pax -f a.tar", "busybox tar -xf a.tar"])("keeps a known archive target in %s", (command) => {
  expect(inspectPowerShellPermissionPaths(command, project).unknownProtectedWrite).toBeUndefined();
});

it.each([
  ["Get-Content notes.txt 2>$null", "Get-Content notes.txt"],
  ["Get-Content notes.txt > $null", "Get-Content notes.txt"],
  ["Get-Content notes.txt >$NULL", "Get-Content notes.txt"],
  ["Get-Content notes.txt 3>$null 2>>$null", "Get-Content notes.txt"],
  ["Get-Content notes.txt *> $null | Select-Object -First 1", "Get-Content notes.txt | Select-Object -First 1"],
  ["(Get-Content notes.txt 2>$null)", "(Get-Content notes.txt)"],
  ["$out = $(git status 2>$null; (npm test *>$null)) > $null", "$out = $(git status; (npm test))"],
  ["(Write-Output x 2>$null > $x)", "(Write-Output x > $x)"],
  ["Set-Content out.txt 2>$null hi; npm test 2>$null", "Set-Content out.txt hi; npm test"],
  ["Set-Content .git/config x 2>$null", "Set-Content .git/config x"],
  ["Remove-Item 2 2>$null", "Remove-Item 2"],
  ["Remove-Item 2 > $null", "Remove-Item 2"],
  ["Write-Output x 2>$null > .git/config", "Write-Output x > .git/config"],
])("reads %s as %s", (redirected, plain) => {
  expect(inspectPowerShellPermissionPaths(redirected, project)).toEqual(inspectPowerShellPermissionPaths(plain, project));
});

it.each(["$null/x", "$null.x", "$null[0]", "$null,x", "$nullx", "$" + "{null}", "$global:null", "$env:X", "$x", "\"$null\"", "\"$nullx\"", "$(1)", "$null > $x"])(
  "keeps the unresolved write target of > %s", (target) => {
    expect(inspectPowerShellPermissionPaths(`Write-Output x > ${target}`, project).unknownProtectedWrite).toBeDefined();
  });

it.each(["Get-Content notes.txt>$NULL", "Write-Output x2>$null", "Write-Output 7>$null", "t.cmd one>$null .git/config", "t.cmd one>$null out.txt",
  "Write-Output a$(1)>$null", "Write-Output a$" + "{x}>$null", "Write-Output `2>$null", "Write-Output a` 2>$null",
  "Write-Output a` >$null"])("keeps the unresolved write of %s, whose > stands inside a word", (command) => {
  expect(inspectPowerShellPermissionPaths(command, project)).toMatchObject({ unproven: true, unknownProtectedWrite: expect.any(String) });
});

it("keeps a word glued to a quote and a redirect at the analysis limit", () => {
  expect(inspectPowerShellPermissionPaths("Write-Output a\"b\">$null", project)).toMatchObject({ unproven: true, evidenceLimitExceeded: true });
});

it.each(["$null = 'a.txt'", "$null += 'a.txt'", "$global:null = 'a.txt'", "Set-Variable null a.txt", "Set-Content variable:null a.txt"])(
  "keeps the unresolved write target of > $null after %s", (attempt) => {
    expect(inspectPowerShellPermissionPaths(`${attempt}; Write-Output x > $null`, project).unknownProtectedWrite).toBeDefined();
  });
