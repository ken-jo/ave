import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { POWERSHELL_COMMAND_NAME_ROWS } from "../../__tests__/support/powershell-command-name-rows.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { canonicalizePathForMatch } from "../../permissions/sensitive-paths.js";
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { normalizePowerShellAstSummary, POWER_SHELL_AST_PARSER } from "../powershell-ast.js";
import { POWERSHELL_MODULE_PRELUDE, preparePowerShellLaunch } from "../powershell-launch.js";
import { buildSafeChildEnv } from "../safe-env.js";
import { createShellPathCanonicalizer } from "../shell-path-policy.js";
import { _findPowerShellAstPathViolationForTest, containedPreCardParseWanted, findPowerShellAstPathViolation, findPowerShellAstPathViolationInDecision, validatePowerShellAst, validatePowerShellAstStructure } from "../shell-tools.js";
import { _powerShellCommandNamesForTest, POWERSHELL_PROVIDER_VARIABLE_REASON, powerShellProviderVariable } from "../../permissions/rules/powershell-exfiltration.js";

const powerShell = join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const utf8Console = "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);\n";

// Leave time for launch cleanup and assertions before the 45-second test and hook deadline.
const POWER_SHELL_CHILD_BUDGET_MS = 35_000;

const GLUED_COMMENT = ["$x =<# c #> 1; Set-Content $p x", "Write-Output a'b'<#; Set-Content $p x #>", "Write-Output a\"b\"<#; Set-Content $p x #>"];
const FROM_VARIABLE = [
  "$p | Remove-Item", "\"$p\" | Remove-Item", "$p.Name | Remove-Item", "[string]$p | Remove-Item", "$" + "{p} | Remove-Item", "$" + "{env:p} | rm",
  "$p `\n| Remove-Item", "$p |\nRemove-Item", "$(Get-Item x) | Remove-Item", "& $p", "& \"$p\" x", ". $p",
];
type ParsedCommand = { command: string; ast: ReturnType<typeof normalizePowerShellAstSummary> };
const commandsToParse: string[] = [];
const parsedByCommand = new Map<string, ParsedCommand>();
let parsedCorpus: ParsedCommand[];

function commandsForParsing<T extends string | readonly [string, ...unknown[]]>(rows: readonly T[]) {
  for (const row of rows) commandsToParse.push(typeof row === "string" ? row : row[0]);
  return rows;
}

function parse(command: string) {
  const parsed = parsedByCommand.get(command);
  if (!parsed) throw new Error(`Command was not registered for AST parsing: ${command}`);
  return parsed.ast;
}

function runPowerShell(script: string, deadline: number, input?: string): string {
  const launch = preparePowerShellLaunch(script, buildSafeChildEnv(), undefined, { hostShell: true });
  try {
    const timeout = Math.floor(deadline - performance.now());
    const timeoutMessage = `PowerShell command ${powerShell} timed out`;
    if (timeout <= 0) throw new Error(timeoutMessage);
    const result = spawnSync(powerShell, launch.args, {
      env: launch.env,
      input,
      encoding: "utf8",
      windowsHide: true,
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
    });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      throw new Error(timeoutMessage, { cause: result.error });
    }
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    return result.stdout;
  } finally {
    launch.cleanup();
  }
}

function parseBatch(commands: readonly string[], deadline: number): ParsedCommand[] {
  // Keep the shipped parser body and give each input its own scope and output line.
  const parserBody = POWER_SHELL_AST_PARSER.replace(/^\$cmd = .*$/mu, () => "$cmd = $command");
  expect(parserBody).not.toBe(POWER_SHELL_AST_PARSER);
  const script = `$ErrorActionPreference = 'Stop'
$parse = {
  param([string]$command)
${parserBody}
}
$json = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false), $false).ReadToEnd()
foreach ($command in (ConvertFrom-Json -InputObject $json)) {
  & $parse ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($command)))
}`;
  const input = JSON.stringify(commands.map((command) => Buffer.from(command, "utf8").toString("base64")));
  const output = runPowerShell(utf8Console + script, deadline, input).trim().split(/\r?\n/u);
  expect(output).toHaveLength(commands.length);
  return commands.map((command, index) => {
    const summary = output[index];
    if (summary === undefined) throw new Error(`Missing AST summary for command: ${command}`);
    return { command, ast: normalizePowerShellAstSummary(JSON.parse(summary)) };
  });
}

describe.runIf(process.platform === "win32")("Windows PowerShell pure members and pipeline cmdlets", () => {
  const project = process.platform === "win32" ? realpathSync(mkdtempSync(join(tmpdir(), "ave-ps-pure-"))) : "";
  beforeAll(() => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    parsedCorpus = parseBatch(commandsToParse, performance.now() + POWER_SHELL_CHILD_BUDGET_MS);
    for (const parsed of parsedCorpus) parsedByCommand.set(parsed.command, parsed);
  });
  afterAll(() => cleanupTmpDir(project));
  const violation = (command: string) => {
    const ast = parse(command);
    return validatePowerShellAst(ast) ?? findPowerShellAstPathViolation(ast, project, project, [], true, command);
  };

  it.each(commandsForParsing([
    `Get-PSDrive C | Select-Object Name, @{n='FreeGB';e={[math]::Round($_.Free/1GB,1)}}`,
    `Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID, @{n='FreeGB';e={[System.Math]::Round($_.FreeSpace/1GB,1)}}`,
    `Import-Csv -LiteralPath 'sales.csv' | Group-Object dept | ForEach-Object { [pscustomobject]@{ dept = $_.Name; total = ($_.Group | Measure-Object amount -Sum).Sum } }`,
    `Import-Csv -LiteralPath '매출.csv' | Group-Object 부서 | ForEach-Object { [pscustomobject]@{ 부서 = $_.Name; 합계 = ($_.Group | Measure-Object 금액 -Sum).Sum } }`,
    String.raw`Import-Csv .\sales.csv | Where-Object { $_.amount -gt 10 } | Sort-Object { [double]$_.amount } -Descending | % -Process { [string]::Join(',', $_.dept, [Math]::Floor($_.amount)) }`,
    `[timespan]::FromSeconds(90).TotalMinutes; [datetime]::Parse('2026-01-02').Year`,
  ]))("admits %s", (command) => {
    expect(violation(command)).toBeNull();
  });

  it.each(commandsForParsing([
    `[IO.File]::WriteAllText('x.txt', 'a')`,
    `[Diagnostics.Process]::Start('notepad.exe')`,
    `[Environment]::SetEnvironmentVariable('A', '1', 'User')`,
  ]))("refuses the member call %s as an unsupported execution state", (command) => {
    expect(validatePowerShellAst(parse(command))).toBe("unsupported PowerShell execution state: InvokeMemberExpressionAst");
  });

  it.each(commandsForParsing([
    `[IO.File]::WriteAllText('x.txt', 'a')`,
    `[Diagnostics.Process]::Start('notepad.exe')`,
    `[Environment]::SetEnvironmentVariable('A', '1', 'User')`,
    `Add-Type -TypeDefinition 'public static class Math { public static int Round(double x) { return 0; } }'; [Math]::Round(1.5)`,
    String.raw`Microsoft.PowerShell.Utility\Add-Type -Path .\m.dll; [System.Math]::Round(1.5)`,
    String.raw`ipmo .\m.dll; [Math]::Round(1.5)`,
    String.raw`Get-ChildItem | sort -o C:\outside\out.txt`,
    `[math].Assembly.GetType('System.IO.File')`,
    `[type]::GetType('System.IO.File')`,
    `[string]::Format('{0}', 1)`,
    `$t = [math]; $t::Round(1.5)`,
    `[math]::('Ro' + 'und')(1.5)`,
    `[NoSuchType]::Round(1.5)`,
    `'abc'.Replace('a', 'b')`,
    `Get-ChildItem | ForEach-Object Delete`,
    `Get-ChildItem | ForEach-Object -MemberName Delete`,
    `Get-ChildItem | ForEach-Object { $_.IsReadOnly = $true }`,
    `Get-ChildItem | Where-Object { $_.Delete() }`,
    `Get-ChildItem | Sort-Object { $_.Refresh() }`,
    `Get-ChildItem | ForEach-Object { $_.Delete.Invoke() }`,
    `Get-ChildItem | ForEach-Object { & $_.FullName }`,
    `using namespace System.IO; [Math]::Round(1.5)`,
    `class Math { static [int] Round([double] $x) { return 0 } }; [Math]::Round(1.5)`,
    String.raw`Import-Csv -LiteralPath 'C:\outside\x.csv'`,
    String.raw`Import-Csv -Unknown 'C:\outside\x.csv'`,
    `Import-Csv sales.csv ',' extra`,
    `Get-ChildItem | Where-Object { Remove-Item $_ }`,
  ]))("still refuses %s", (command) => {
    expect(violation(command)).not.toBeNull();
  });

  it.each(commandsForParsing([
    `[int]'5' + ('6' -as [int]) + [double]'1.5'`,
    `$v = [ordered]@{ a = [timespan]'00:01:00'; b = [regex]'a+'; c = [version]'1.2' }; [void]($v.Count -is [int])`,
    `Get-ChildItem | Where-Object { $_ -is [IO.FileInfo] -and $_ -isnot [IO.DirectoryInfo] }`,
    `[int[]]@(1, 2) | ForEach-Object { [pscustomobject]@{ n = [string]$_; d = [datetime]'2026-01-02' } }`,
  ]))("admits the value cast in %s", (command) => {
    expect(violation(command)).toBeNull();
  });

  it.each(commandsForParsing([
    String.raw`[System.IO.StreamWriter]'C:\outside\x.txt'`,
    String.raw`[math]::Round([System.IO.StreamWriter]'C:\outside\x.txt')`,
    `'x' -as [IO.FileInfo]`,
    String.raw`[IO.DirectoryInfo]'C:\outside'`,
    `$t = 'System.IO.StreamWriter'; 'p' -as $t`,
    String.raw`[IO.StreamWriter]$w = 'C:\outside\x.txt'`,
    `'x' -is $t`,
    `'x' -is [NoSuchType]`,
    `[NoSuchType]'x'`,
  ]))("refuses the conversion %s as an unsupported execution state", (command) => {
    expect(validatePowerShellAst(parse(command))).toMatch(/^unsupported PowerShell execution state: (?:TypeConstraintAst|BinaryExpressionAst)$/u);
  });

  it.each(commandsForParsing([
    `Get-Content list.txt | Remove-Item`,
    `Import-Csv paths.csv | Remove-Item`,
    `$x | Set-Content`,
    `Get-ChildItem | Clear-Content`,
    `Get-Content list.txt | Remove-Item -ErrorAction SilentlyContinue`,
    `Get-Content list.txt | Remove-Item -ErrorAction:SilentlyContinue`,
    `Get-Content list.txt | Remove-Item -Confirm:$false`,
    `Get-Content list.txt | Remove-Item -Force:$true`,
    `Get-Content list.txt | Rename-Item -NewName x`,
    `Get-Content list.txt | Move-Item -Destination .\\in`,
    `Get-Content list.txt | Copy-Item -Destination .\\in`,
    `Get-Content list.txt | Set-ItemProperty -Name IsReadOnly -Value $true`,
    `Get-Content list.txt | Clear-Item`,
    `Get-Content list.txt | Remove-ItemProperty -Name x`,
    `Get-Content list.txt | Out-File -Encoding utf8`,
  ]))("refuses the pipeline-bound write %s", (command) => {
    expect(violation(command)).toMatchObject({ kind: "dynamic-path", reason: "PowerShell pipeline path is unresolved" });
  });

  it.each(commandsForParsing([
    `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'notepad.exe' }`,
    `New-CimInstance -ClassName Win32_Environment -Property @{ Name = 'A' }`,
    `Get-CimInstance Win32_OperatingSystem | Set-CimInstance -Property @{ Description = '1' }`,
    `Get-CimInstance Win32_OperatingSystem | Remove-CimInstance`,
    `ncim Win32_Environment`,
    `rcim -InputObject $x`,
    `New-CimSession -ComputerName host1`,
    `New-CimSessionOption -Protocol Dcom`,
    `Register-CimIndicationEvent -ClassName Win32_ProcessStartTrace`,
    `Export-BinaryMiLog -Path x.log`,
    `Import-BinaryMiLog -Path x.log`,
    `Get-CimAssociatedInstance -InputObject $x`,
    `Get-CimInstance Win32_OperatingSystem -ComputerName host1`,
    `Get-CimInstance Win32_OperatingSystem -CimSession $s`,
    `gcim Win32_OperatingSystem -cn host1`,
    `Get-CimClass Win32_Process -Comp host1`,
    `Get-CimInstance @p`,
    `CimCmdlets\\Invoke-CimMethod -ClassName Win32_Process -MethodName Create`,
    `gwmi Win32_OperatingSystem`,
    `Get-WmiObject Win32_OperatingSystem -ComputerName host1`,
    `Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList notepad.exe`,
    `Set-WmiInstance -Class Win32_Environment -Arguments @{ Name = 'A' }`,
    `Remove-WmiObject -Class Win32_Environment`,
    `Register-WmiEvent -Class Win32_ProcessStartTrace`,
  ]))("refuses the CIM or WMI command %s", (command) => {
    expect(validatePowerShellAst(parse(command))).toMatch(/^(?:CIM|WMI) command invocation is not allowed$|^remote CIM access is not allowed$/u);
  });

  it.each(commandsForParsing([
    `Get-CimInstance Win32_OperatingSystem -ServerName srv`,
    `Get-CimClass Win32_Process -Serv srv`,
    String.raw`Get-CimInstance Win32_OperatingSystem -Namespace \\srv\root\cimv2`,
    `Get-CimInstance Win32_OperatingSystem -Namespace //srv/root/cimv2`,
    `Get-CimInstance Win32_OperatingSystem -Namespace $ns`,
    `Get-CimInstance -ClassName $class`,
    String.raw`Get-CimInstance CIM_DataFile -Filter "Name='C:\\outside\\x.txt'"`,
    `Get-CimInstance -Query 'SELECT * FROM Win32_Directory'`,
    String.raw`Get-CimClass Win32_OperatingSystem '\\srv\root\cimv2'`,
    `Get-CimClass Win32_OperatingSystem '//srv/root/cimv2'`,
    `gcls Win32_OperatingSystem //srv/root/cimv2`,
    `Get-CimClass Win32_OperatingSystem root/cimv2`,
    `Get-CimInstance Win32_OperatingSystem -Namespace root/cimv2 -Namespace root/default`,
    `Get-CimInstance -Namespace:root/cimv2 -Nam root/default Win32_OperatingSystem`,
    `Get-CimInstance -Query "ASSOCIATORS OF {Win32_LogicalDisk.DeviceID='C:'}"`,
    `Get-CimInstance -Query "references of {Win32_LogicalDisk.DeviceID='C:'}"`,
    `Get-CimInstance CIM_ProcessExecutable`,
    `Get-CimInstance Win32_ShareToDirectory`,
    String.raw`Get-CimInstance -ClassName '\\srv\x'`,
    `Get-CimInstance Win32_OperatingSystem -ResourceUri http://srv/x`,
    `Get-CimInstance Win32_OperatingSystem -OutVariable PSDefaultParameterValues`,
    `$PSDefaultParameterValues['Get-CimInstance:ComputerName'] = 'srv'; Get-CimInstance Win32_OperatingSystem`,
    `$PSDefaultParameterValues = @{ 'Get-CimInstance:CimSession' = $s }; Get-CimInstance Win32_OperatingSystem`,
    String.raw`$PSDefaultParameterValues = @{ 'Copy-Item:Destination' = 'C:\outside\x' }; Copy-Item .\a.txt`,
    String.raw`$global:PSDefaultParameterValues.Add('Move-Item:Destination', 'C:\outside'); Move-Item .\a.txt`,
    `$script:PSDefaultParameterValues = @{}`,
    `\${PSDefaultParameterValues}`,
    String.raw`$x = $PSDefaultParameterValues; $x['Copy-Item:Destination'] = 'C:\outside'`,
    `Set-Variable -Name PSDefaultParameterValues -Value @{}`,
    `New-Variable PSDefaultParameterValues @{} -Force`,
    `Get-Variable PSDefaultParameterValues -ValueOnly`,
    `sv PSDefaultParameterValues @{}`,
    `Set-Variable -Name ('PSDefault' + 'ParameterValues') -Value @{}`,
    `Get-Variable | Where-Object Name -Like 'PSD*'`,
    `Get-Variable PSD*`,
    String.raw`Get-Item variable:\PSDefaultParameterValues`,
    "Get-ChildItem variable:\\",
    `dir variable:`,
    `$PSModuleAutoLoadingPreference = 'All'`,
    `Set-Variable PSModuleAutoLoadingPreference All`,
    `$ExecutionContext.SessionState.LanguageMode`,
  ]))("refuses the remote CIM read or binding change %s", (command) => {
    expect(violation(command)).not.toBeNull();
  });

  it.each(commandsForParsing([
    `New-Item -ItemType Directory '이미지','새폴더테스트'`,
    `New-Item -ItemType Directory -Path "a", 'b'`,
    `Remove-Item a.txt, b.txt`,
    `Get-Content -LiteralPath 'x[1].txt','y.txt'`,
  ]))("checks each element of the literal string array %s as a path", (command) => {
    expect(violation(command)).toBeNull();
  });

  it.each(commandsForParsing([
    [`New-Item -ItemType Directory 'a', $b`, /dynamic path argument|unresolved/u],
    [`New-Item -ItemType Directory 'a', "$x"`, /dynamic path argument|unresolved/u],
    [`New-Item -ItemType Directory 'a', ('b')`, /dynamic path argument|unresolved/u],
    [`New-Item -ItemType Directory 'a', @(${"'b'"})`, /dynamic path argument|unresolved/u],
    [`Remove-Item @('a', 'b')`, /dynamic path argument|unresolved/u],
    [String.raw`Remove-Item 'a', 'C:\Windows\ave-x7-outside'`, /outside|allowed|boundary|protected|denied/iu],
    [`Remove-Item 'a', '*/b.txt'`, /wildcard/u],
    [`Get-CimInstance -ClassName 'Win32_BIOS','Win32_Volume'`, /literal/u],
    [`Get-Variable -Name 'a','b'`, /named literally/u],
  ]))("keeps %s refused", (command, reason) => {
    const found = violation(command);
    expect(typeof found === "string" ? found : found?.reason).toMatch(reason);
  });

  it.each(commandsForParsing([
    [String.raw`Remove-Item $p, 'C:\Windows\ave-outside'`, "sandbox-boundary"],
    [String.raw`Remove-Item $p; Get-Content '..\..\ave-outside.txt'`, "sandbox-boundary"],
    [`Remove-Item 'a', $p, '*/b.txt'`, "dynamic-path"],
  ]))("lets a conclusive violation in %s outrank its unknown operand", (command, kind) => {
    const found = findPowerShellAstPathViolation(parse(command), project, project, [], true, command);
    expect(found).toMatchObject({ kind });
    expect(found?.unresolvedOperand).toBeUndefined();
  });

  it.each(commandsForParsing([
    [String.raw`$p = 'C:\Windows\ave-outside'; Remove-Item $p`, "sandbox-boundary"],
    [String.raw`$p = "C:\Windows"; Set-Content "$p\ave-outside.txt" x`, "sandbox-boundary"],
    [`Set-Content "$HOME/out.txt" x`, "dynamic-path"],
    [String.raw`Remove-Item $HOME\ave-outside`, "dynamic-path"],
    [`New-Item -ItemType File -Path "$env:APPDATA/ave-outside.txt"`, "dynamic-path"],
    [`Set-Content "\${env:TEMP}/out.txt" x`, "dynamic-path"],
  ]))("treats a write through %s, whose target is proven outside the project, as its literal form", (command, kind) => {
    const found = findPowerShellAstPathViolation(parse(command), project, project, [], true, command);
    expect(found).toMatchObject({ kind });
    expect(found?.unresolvedOperand).toBeUndefined();
  });

  it.each(commandsForParsing([
    `Remove-Item $x`,
    `$p = 'a.txt'; Remove-Item $p`,
    String.raw`$p = 'C:\Windows\x'; $p = 'a.txt'; Remove-Item $p`,
    String.raw`$p = 'C:\Windows\x'; Set-Variable p 'a.txt'; Remove-Item $p`,
    String.raw`$p = 'C:\Windows\x'; sv -Name p -Value 'a.txt'; Remove-Item $p`,
    String.raw`$p = 'C:\Windows\x'; New-Variable p 'a.txt' -Force; Remove-Item $p`,
    String.raw`$p = 'C:\Windows\x'; $script:p = 'a.txt'; Remove-Item $p`,
    String.raw`$p = 'C:\Windows\x'; foreach ($p in 'a.txt') { }; Remove-Item $p`,
    String.raw`$p = 'C:\Windows\x'; Get-Item a.txt -OutVariable p | Out-Null; Remove-Item $p`,
    String.raw`$p = 'C:\Windows\x'; Get-Item a.txt -ov p | Out-Null; Remove-Item $p`,
    String.raw`$p = 'C:\Windows\x'; Get-Item a.txt -PipelineVariable p | Out-Null; Remove-Item $p`,
    String.raw`$p = 'C:\Windows\x'; $q, $p = 'b', 'a.txt'; Remove-Item $p`,
    String.raw`$p = 'C:\Windows\x'; [string]$p = 'a.txt'; Remove-Item $p`,
  ]))("keeps %s on the one-time floor", (command) => {
    expect(findPowerShellAstPathViolation(parse(command), project, project, [], true, command)).toMatchObject({ kind: "dynamic-path", unresolvedOperand: true });
  });

  const readThroughVariable = String.raw`$p = 'C:\Windows\x'; Get-Content -LiteralPath $p`;
  commandsToParse.push(readThroughVariable);
  it("refuses a read through a proven variable target as its literal form", () => {
    const command = readThroughVariable;
    expect(findPowerShellAstPathViolation(parse(command), project, project, [], true, command)?.kind).toBe("sandbox-boundary");
  });

  const writeThroughVariableDrive = String.raw`$p = 'C:\Windows\x'; Set-Item variable:p 'a.txt'; Remove-Item $p`;
  commandsToParse.push(writeThroughVariableDrive);
  it("refuses a variable-drive write instead of trusting an earlier assignment", () => {
    const command = writeThroughVariableDrive;
    expect(findPowerShellAstPathViolation(parse(command), project, project, [], true, command)?.kind).toBe("dynamic-path");
  });

  it.each(commandsForParsing([`Remove-Item $p`, `Get-Content $p, 'a.txt'`, `$p = 'a.txt'; Get-Content -LiteralPath $p`]))("reports %s as only an unknown operand", (command) => {
    expect(findPowerShellAstPathViolation(parse(command), project, project, [], true, command)).toMatchObject({ kind: "dynamic-path", unresolvedOperand: true });
  });

  it.each(commandsForParsing([
    `Get-CimInstance CIM_LogicalElement`,
    `Get-CimInstance Win32_PageFile`,
    `Get-CimInstance Win32_Process`,
    `Get-CimInstance -ClassName CIM_LogicalFile -Filter "Drive='C:'"`,
    `Get-CimInstance -Query 'SELECT * FROM CIM_LogicalElement'`,
    `Get-CimInstance -Query 'SELECT Name FROM Win32_PageFile'`,
    `Get-CimInstance -Query 'SELECT * FROM Win32_LogicalDisk' -QueryDialect CQL`,
    `Get-CimInstance Win32_LogicalDisk -Query 'SELECT * FROM Win32_PageFile'`,
    `Get-CimInstance Win32_OperatingSystem -Namespace root/default`,
    `Get-CimInstance -Filter "Name='x'"`,
  ]))("reads only allowlisted CIM classes, refusing %s", (command) => {
    expect(violation(command)).not.toBeNull();
  });

  it.each(commandsForParsing([
    `Get-CimInstance Win32_Volume | Select-Object DriveLetter, Capacity`,
    `Get-CimInstance -Query 'select Caption, Version from win32_operatingsystem where Version like "10%"'`,
    `gcim Win32_PhysicalMemory -Property Capacity`,
    String.raw`Get-CimInstance Win32_NetworkAdapterConfiguration -Namespace root\cimv2 -Filter "IPEnabled=TRUE"`,
  ]))("admits the allowlisted CIM read %s", (command) => {
    expect(violation(command)).toBeNull();
  });

  it.each(commandsForParsing([
    `Get-CimInstance -Query 'SELECT * FROM Win32_LogicalDisk'`,
    `Get-CimInstance Win32_OperatingSystem -Namespace root/cimv2 -Property Caption`,
    `Set-Variable -Name count -Value 3; Get-Variable count -ValueOnly`,
    `$ErrorActionPreference = 'Stop'; Write-Output ok`,
    `Get-Content a.txt | Out-File -FilePath out.txt -Encoding utf8`,
  ]))("admits %s", (command) => {
    expect(violation(command)).toBeNull();
  });

  it.each(commandsForParsing([
    `Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID, FreeSpace`,
    `gcim -ClassName Win32_OperatingSystem -Filter "Caption like '%Windows%'"`,
    `Get-CimClass Win32_Process -Namespace root/cimv2`,
    `Get-CimClass Win32_LogicalDisk`,
    `Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'"`,
    `Get-CimInstance -ClassName Win32_LogicalDisk -KeyOnly -ErrorAction Stop`,
  ]))("admits the local CIM read %s", (command) => {
    expect(violation(command)).toBeNull();
  });

  it("loads CimCmdlets on the host route only, so drive Free and Used are filled", () => {
    const deadline = performance.now() + POWER_SHELL_CHILD_BUDGET_MS;
    expect(runPowerShell("[string]((Get-PSDrive C).Free -gt 0)", deadline).trim()).toBe("True");
    expect(createHash("sha256").update(POWERSHELL_MODULE_PRELUDE).digest("hex")).toBe("3a4175f1c823b3d472f01f37ca6e6509adeb3f7b1a9c1daf219381f1addd18d0");
    const contained = preparePowerShellLaunch("", buildSafeChildEnv(), undefined, { hostShell: false });
    try {
      expect(contained.args.at(-1)?.startsWith(POWERSHELL_MODULE_PRELUDE)).toBe(true);
      expect(contained.args.join(" ")).not.toContain("CimCmdlets");
    } finally {
      contained.cleanup();
    }
  });

  it.each(commandsForParsing([
    `Get-Content list.txt | Set-Content -Path out.txt`,
    `Get-Content list.txt | Set-Content -Path:out.txt -ErrorAction SilentlyContinue`,
    String.raw`Remove-Item -Force -ErrorAction SilentlyContinue .\old.txt`,
    String.raw`Clear-Item .\old.txt`,
    String.raw`Remove-Item .\old.txt`,
  ]))("admits the write with an explicit path %s", (command) => {
    expect(violation(command)).toBeNull();
  });

  it.each(commandsForParsing([
    `New-Item -ItemType File -Name 'é한.txt'`,
    `New-Item -Name 'notes.txt' -ItemType File`,
    `New-Item -ItemType Directory -Name:'sub'`,
    String.raw`New-Item -Path .\sub -Name 'notes.txt'`,
    String.raw`New-Item .\sub -Name '..\notes.txt'`,
    `ni -N 'notes.txt'`,
    "New-Item -Path 'a','sub' -Name 'notes.txt'",
  ]))("binds New-Item's -Name under its -Path or the working directory: %s", (command) => {
    expect(violation(command)).toBeNull();
  });

  it.each(commandsForParsing([
    [String.raw`New-Item -Name '..\outside.txt'`, "sandbox-boundary"],
    [String.raw`New-Item -Path .\sub -Name '..\..\outside.txt'`, "sandbox-boundary"],
    ["New-Item -Path '..' -Name 'x.txt'", "sandbox-boundary"],
    [String.raw`New-Item -Name 'C:\outside\x.txt'`, "sandbox-boundary"],
    ["New-Item -Name $n", "dynamic-path"],
    ["New-Item -Path $p -Name 'x.txt'", "dynamic-path"],
    [String.raw`New-Item -Path 'a','sub' -Name '..\..\outside' -ItemType File`, "sandbox-boundary"],
    [String.raw`New-Item 'a','sub' -Name '..\..\outside' -ItemType File`, "sandbox-boundary"],
    [String.raw`New-Item -Path 'sub' -Name '..\..\outside' -ItemType File`, "sandbox-boundary"],
    ["New-Item -Path @('sub') -Name 'x.txt'", "dynamic-path"],
    ["New-Item -Path ('a','sub') -Name 'x.txt'", "dynamic-path"],
    ["New-Item -Path $d -Name 'x.txt'", "dynamic-path"],
    ["New-Item -Name", "dynamic-path"],
  ]))("checks New-Item's joined target %s", (command, kind) => {
    const found = violation(command);
    expect(typeof found === "string" ? "dynamic-path" : found?.kind).toBe(kind);
  });

  const linkForms = ["-Name j", String.raw`-Path .\j`, String.raw`.\j`];
  const linkTypes = ["-ItemType SymbolicLink", "-ItemType Junction", "-ItemType HardLink", "-Type SymbolicLink", "-It Junction", "-ItemType Sym", "-ItemType $t"];
  it.each(commandsForParsing(linkForms.flatMap((form) => linkTypes.flatMap((type) => ["-Value", "-Target"].flatMap((value) => [
    String.raw`New-Item ${form} ${type} ${value} 'C:\Windows'`,
    String.raw`New-Item ${form} ${type} ${value} '..\..'`,
  ])))))("refuses the outside link target in %s", (command) => {
    expect(violation(command)).not.toBeNull();
  });

  it.each(commandsForParsing([
    String.raw`New-Item -Name j -ItemType Junction -Value '.\sub'`,
    String.raw`New-Item -Path .\j -ItemType SymbolicLink -Target 'sub\x.txt'`,
    String.raw`New-Item -Name notes.txt -ItemType File -Value 'C:\Windows'`,
    String.raw`New-Item -Name notes.txt -Value '..\..'`,
  ]))("admits %s, whose link target stays in the project or whose value is content", (command) => {
    expect(violation(command)).toBeNull();
  });

  it.each(commandsForParsing([
    String.raw`'C:\Windows' | New-Item -Name j -ItemType Junction`,
    String.raw`'C:\Windows' | New-Item .\j -ItemType Junction`,
    String.raw`'C:\Windows' | New-Item sub -Name j -ItemType Junction`,
    String.raw`'C:\Windows' | New-Item -Path .\j -ItemType SymbolicLink -Force`,
  ]))("asks for a link whose target comes from the pipeline: %s", (command) => {
    const found = violation(command);
    expect(typeof found === "string" ? "dynamic-path" : found?.kind).toBe("dynamic-path");
  });

  it.each(commandsForParsing([
    "Import-Csv p.csv | New-Item -Name z1 -ItemType File",
    String.raw`[pscustomobject]@{Path='..\outside'} | New-Item -Name z2 -ItemType File -Value x`,
    String.raw`Import-Csv t.csv | New-Item -Name j10 -Value '..\..\outside'`,
    "Get-Item sub | New-Item -Name z3 -ItemType File",
    "Import-Csv p.csv | New-Item -Name .git",
    String.raw`[pscustomobject]@{Name='..\..\outside\n2'} | New-Item sub -ItemType File -Value x`,
    "Import-Csv n.csv | New-Item -Path sub -ItemType File -Value x",
    "Import-Csv n.csv | New-Item -Path sub -ItemType Directory",
    "Import-Csv n.csv | New-Item -Path . -ItemType File -Value x",
  ]))("asks when pipeline input may bind New-Item's path, name or type: %s", (command) => {
    const found = violation(command);
    expect(typeof found === "string" ? "dynamic-path" : found?.kind).toBe("dynamic-path");
  });

  it.each(commandsForParsing([
    String.raw`New-Item -Name j -Ty Junction -Value 'C:\Windows'`,
    String.raw`New-Item -Name j -Typ SymbolicLink -Ta 'C:\Windows'`,
    String.raw`New-Item -Name j -ItemType Junction -Tar '..\..'`,
  ]))("refuses a link target given through a shortened alias: %s", (command) => {
    expect(violation(command)).not.toBeNull();
  });

  const pipelineLinkTarget = String.raw`Import-Csv t.csv | New-Item -Path . -Name j -Value '..\..\outside'`;
  const pipelineFileTarget = "Get-Item a.txt | New-Item -Path . -Name z -ItemType File";
  commandsToParse.push(pipelineLinkTarget, pipelineFileTarget);
  it("checks -Value as a link target when pipeline input may bind the type", () => {
    expect(violation(pipelineLinkTarget)).not.toBeNull();
    expect(violation(pipelineFileTarget)).toBeNull();
  });

  // The decision's text scan must find every variable the parser tags, so its pre-card refusal covers the tool's.
  const PROVIDER_VARIABLES = ["$" + "{C`:/outside/x} = 'a'", "Write-Output \"$(\"it's\")\"; $" + "{C:x} = 'a'", "Write-Output 1,#it's\n$" + "{C:x} = 'a'", "Get-ChildItem @C:x",
    "Remove-P`SDrive env; $env:x = 'a'", "$" + "{C:x} = 'a'", "$C:x = 'a'", "$" + "{C:x} += 'a'", "$" + "{D:/x} = 'a'", "$x = $" + "{C:x}", "Write-Output $" + "{D:/outside/secret}", "Write-Output \"$C:x\"",
    "Write-Output \"it's $" + "{C:x}\"", "$" + "{alias:Get-Content} = 'Remove-Item'; Get-Content .git/config", "$" + "{function:Get-Content} = { 'x' }", "$HKCU:x = 'a'", "$" + "{cert:x}",
    "$Alias:gc = 'x'", "Remove-PSDrive env; New-PSDrive env FileSystem D:/; $" + "{env:x} = 'a'", "$" + "{env:x} = 'a'; ndr env FileSystem D:/", "Microsoft.PowerShell.Management\\New-PSDrive env FileSystem D:/; $env:x = 'a'",
    "& 'new-psdrive' env FileSystem D:/; $env:x = 'a'", ". 'Remove-PSDrive' env; $env:x", "mount env FileSystem D:/ -Scope Global -Persist; $env:x = 'a'", "rdr env; Write-Output $env:PATH",
    "NEW-PSDRIVE workflow FileSystem D:/; $" + "{workflow:x} = 'a'", "$" + "{workflow:x} = 'a'", "$Workflow:x", "Write-Output @\"\n$C:x\n\"@", "# it's\n$" + "{C:x} = 'a'",
    "Write-Output ``$C:x", "\"``$" + "{C:x}\"", "\"``$C:x\"", "$x = \"a``$C:x\"", "Write-Output @\"\n``$C:x\n\"@"];
  const ORDINARY_VARIABLES = ["$x = 1", "$script:x = 1", "$global:y", "$local:z = 1", "$private:p = 1", "Invoke-Command -ScriptBlock { $using:x }", "Write-Output $env:PATH",
    "$env:X = 'a'", "$env:FOO = '1'", "$" + "{env:X} = 'a'", "New-PSDrive x FileSystem D:/", "Remove-PSDrive x; $variable:v", "$variable:v", "$sCript:x = 1", "$x::y",
    "Get-Content mount.txt; Write-Output $env:PATH", "git log --grep mount; Write-Output $env:PATH", "Write-Output a@b:c", "Write-Output ```$C:x"];
  // The decision does not track quotes or comments, so it also refuses these; the parser reads them as text.
  const DECISION_ONLY = ["Write-Output '$C:x'", "Write-Output @'\n$C:x\n'@", "# $C:x", "``$" + "{C:/outside/x}", "a``$C:x"];
  it.each(commandsForParsing(PROVIDER_VARIABLES))("refuses the provider-qualified variable in %s as unsupported structure", (command) => {
    const ast = parse(command);
    expect(ast.unsupported).toContain("ProviderVariable");
    expect(validatePowerShellAstStructure(ast)).toBe(POWERSHELL_PROVIDER_VARIABLE_REASON);
    expect(powerShellProviderVariable(command)).toBeDefined();
  });
  it.each(commandsForParsing(DECISION_ONLY))("refuses %s before the card although the parser reads text", (command) => {
    expect(parse(command).unsupported).not.toContain("ProviderVariable");
    expect(powerShellProviderVariable(command)).toBeDefined();
  });
  it.each(commandsForParsing(ORDINARY_VARIABLES))("keeps %s an ordinary variable", (command) => {
    expect(parse(command).unsupported).not.toContain("ProviderVariable");
    expect(powerShellProviderVariable(command)).toBeUndefined();
  });
  // The tool refuses alias definitions, drive mapping and computed command names after consent.
  it.each(commandsForParsing(["Set-Alias x New-PSDrive; x y FileSystem D:/", "sal y Remove-PSDrive; y env", "nal y rdr; y env", "& (Get-Command New-PSDrive) y FileSystem D:/",
    "& (Get-Command Remove-PSDrive) env", "New-PSDrive y FileSystem D:/", "Microsoft.PowerShell.Management\\New-PSDrive y FileSystem D:/", "& 'ndr' y FileSystem D:/", "New-P`SDrive y FileSystem D:/", "Set-A`lias y rdr; y env"]))(
    "refuses %s after consent", (command) => {
      expect(violation(command)).not.toBeNull();
    });
  // The decision reads each command name as the native parser resolves it, or refuses to read it.
  // A name the decision cannot read takes the analysis limit; the decision matrix asserts that outcome for these rows.
  it.each(commandsForParsing(POWERSHELL_COMMAND_NAME_ROWS))("reads every command name in %s as the parser does", (command) => {
    const native = parse(command).commands.map((entry) => entry.name ?? undefined);
    const decision = _powerShellCommandNamesForTest(command);
    if (!decision.limited) expect(decision.names).toEqual(native);
  });
  it.each(["Remove-PS`Drive`t x", "& 'Rem`ove-Item' .git/config", "Set\u2013Content .git/config x", "& \"Set\u2013Content\" .git/config x"])(
    "leaves the unreadable name in %s to the analysis limit", (command) => {
      expect(_powerShellCommandNamesForTest(command).limited).toBe(true);
    });
  it.each(commandsForParsing([
    "$n = Get-ChildItem -Name -Filter *.csv | Select-Object -First 1; Get-Content $n", "$n = 's.csv'; Set-Content $n 'x'", "Get-Content a.txt -TotalCount $k",
    "Select-String -Pattern $x -Path a.txt", "Get-ChildItem -Filter $f", "& $cmd", "python $n", "Get-Content (Join-Path a b)", "Get-Content @('a', $b)",
    "Get-Content \"$d/a.txt\"", "Get-Content $" + "{n}", "Get-Content -Path:$p", "Copy-Item a.txt -Destination $env:TEMP",
    "Get-ChildItem -Filter *.csv | Select-Object -First 1 | Get-Content", "Get-Content 's.csv'",
    "Get-ChildItem -Name; \"pid=$PID\"", "$p | Get-Content", "\"$p\" | Remove-Item", "$x = $p; $x | Get-Item", "'x' > $p", "\"x\" >> \"$d/a.txt\"",
    "$x = Get-Content $p", "$n += 1; Get-Content $n", "\"$(Get-Content $p)\"", "$a.Replace('a', $b) | Get-Content", "[IO.File]::ReadAllText($p)",
    "# it's\nGet-Content $p", "<# ' #> Get-Content $p", "Get-Content \"$p\"", "Get-Content `$p", "Get-Content '$p'", "Get-Content \"a(b).txt\"",
    "if ($true) { Get-Content $p }", "$p = 'a.txt'\nGet-Content $p", "Get-Content a.txt 2>&1 > $out", "$env:TEMP; Get-Content ~\\a.txt",
    "1..3 | % { Get-Content $_ }", "-not $x; Remove-Item $p", "\"a\" + $b | Set-Content x.txt", "$x = \"$p\"; Get-Content $x",
    "2to3 -w $p", "2to3 $p", "1.exe $p", "Get-Item x; 2to3 -w $p", "Write-Output a<#; Set-Content $p x #>",
    ...GLUED_COMMENT,
    ...FROM_VARIABLE,
  ]))("parses %s into the gate corpus", (command) => {
    expect(parse(command).errors).toEqual([]);
  });
  it.each([
    "Get-ChildItem -Name; \"pid=$PID\"", "Get-ChildItem -Name; $PID", "$x = 1; Get-ChildItem -Name", "Get-ChildItem -Name # $x",
    "Write-Output a <# $x #> b", "0x1F; $PID", "1kb; \"pid=$PID\"",
  ])("keeps %s, whose variables are only in expression statements, out of the parse before the card", (command) => {
    expect(containedPreCardParseWanted(command, project)).toBe(false);
  });
  it.each(GLUED_COMMENT)("sends %s, whose <# follows no separator, to the parse before the card", (command) => {
    expect(containedPreCardParseWanted(command, project)).toBe(true);
  });
  it.each(commandsForParsing(["Get-ChildItem 2>$null", "Get-ChildItem *>$null", "Get-ChildItem 3>>$null | Out-Null", "git status > $null"]))("finds no path in the redirect of %s", (command) => {
    expect(parse(command)).toMatchObject({ errors: [], redirections: [{ kind: "dynamic", text: "$null" }] });
    expect(violation(command)).toBeNull();
  });
  it.each(commandsForParsing(["t.cmd one>$null out.txt", "Write-Output x2>$null", "Write-Output `2>$null", "Write-Output a` 2>$null"]))("finds no redirect in %s", (command) => {
    expect(parse(command)).toMatchObject({ errors: [], redirections: [] });
  });
  it.each(commandsForParsing(["Get-ChildItem > $null/x", "Get-ChildItem > $null.x", "Get-ChildItem > \"$null\"", "Get-ChildItem 2>$null > $x"]))("keeps the redirect target of %s unresolved", (command) => {
    expect(violation(command)).toMatchObject({ kind: "dynamic-path" });
  });
  it.each(commandsForParsing(FROM_VARIABLE))("finds that the target or command of %s comes from a variable or a subexpression", (command) => {
    expect(findPowerShellAstPathViolationInDecision(parse(command), project, project, [], true, command)).toMatchObject({ kind: "dynamic-path", fromVariable: true });
  });
  it.each(commandsForParsing(["Get-ChildItem | Remove-Item", "'a.txt' | Remove-Item", "(Get-ChildItem) | Remove-Item"]))("finds that the target of %s comes from neither a variable nor a subexpression", (command) => {
    expect(findPowerShellAstPathViolationInDecision(parse(command), project, project, [], true, command)?.fromVariable).toBeUndefined();
  });
  it("observes a retargeted junction in the next AST path decision", async () => {
    const deadline = performance.now() + POWER_SHELL_CHILD_BUDGET_MS;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-ps-junction-")));
    try {
      const cwd = join(root, "project");
      const inside = join(cwd, "ordinary");
      const protectedDirectory = join(cwd, ".password-store");
      const link = join(cwd, "link");
      mkdirSync(inside, { recursive: true });
      mkdirSync(protectedDirectory);
      symlinkSync(inside, link, "junction");
      const command = "Write-Output example";
      const ast = normalizePowerShellAstSummary(JSON.parse(runPowerShell(utf8Console + POWER_SHELL_AST_PARSER, deadline, command)));
      const check = () => {
        const fresh = findPowerShellAstPathViolation(ast, link, cwd, [], true, command);
        const uncached = withLocalityDecision(() =>
          _findPowerShellAstPathViolationForTest(canonicalizePathForMatch, ast, link, cwd, [], true, command));
        expect(fresh).toEqual(uncached);
        const shared = withLocalityDecision(() => {
          const canonicalize = createShellPathCanonicalizer();
          const checkAlias = () => _findPowerShellAstPathViolationForTest(canonicalize, ast, link, cwd, [], true, command);
          return [checkAlias(), checkAlias()];
        });
        expect(shared).toEqual([uncached, uncached]);
        return fresh;
      };
      expect(check()).toBeNull();

      unlinkSync(link);
      symlinkSync(protectedDirectory, link, "junction");
      expect(check()).toMatchObject({ kind: "sensitive-path" });
    } finally {
      await cleanupTmpDir(root);
    }
  });

  const checkPath = ({ command, ast }: ParsedCommand, canonicalize: (path: string) => string) =>
    _findPowerShellAstPathViolationForTest(canonicalize, ast, project, project, [], true, command);
  const checkCorpusPaths = (corpus: readonly ParsedCommand[]) => withLocalityDecision(() => {
    const canonicalize = createShellPathCanonicalizer();
    return corpus.map((entry) => checkPath(entry, canonicalize));
  });

  it("gets the same AST summaries from batched and isolated parses", () => {
    const commands = [
      "",
      "Import-Csv 매출.csv | Group-Object 부서",
      "Write-Output @\"\n$C:x\n\"@",
      "$p `\n| Get-Content",
      "[math]::Round(1.5)",
      "if (",
      "Get-Content recovery.txt",
      "Write-Output @'\r\nfirst line\r\nsecond line\r\n'@",
    ];
    const deadline = performance.now() + POWER_SHELL_CHILD_BUDGET_MS;
    const isolated = commands.map((command) => ({
      command,
      ast: normalizePowerShellAstSummary(JSON.parse(runPowerShell(utf8Console + POWER_SHELL_AST_PARSER, deadline, command))),
    }));
    expect(parseBatch(commands, deadline)).toEqual(isolated);
  });

  describe("gets the same path violations with a shared locality decision as with fresh decisions", () => {
    const chunks = [0, 1, 2, 3, 4, 5];
    const comparedCommands: string[] = [];
    let corpus: ParsedCommand[];
    let shared: ReturnType<typeof checkCorpusPaths>;
    beforeAll(() => {
      corpus = [...parsedByCommand.values()];
      expect(corpus).toHaveLength(518);
      shared = checkCorpusPaths(corpus);
    });

    it.each(chunks)("compares chunk %i", (chunk) => {
      for (let index = chunk; index < corpus.length; index += chunks.length) {
        const entry = corpus[index];
        expect(shared[index], entry.command).toEqual(withLocalityDecision(() => checkPath(entry, canonicalizePathForMatch)));
        comparedCommands.push(entry.command);
      }
    });

    it("covers every distinct path input exactly once", () => {
      expect(comparedCommands).toHaveLength(corpus.length);
      expect(new Set(comparedCommands)).toEqual(new Set(corpus.map(({ command }) => command)));
    });
  });

  it("sends every command with an operand the parser finds dynamic through the gate before the card", () => {
    const violations = checkCorpusPaths(parsedCorpus);
    const misses = parsedCorpus.filter(({ command }, index) => {
      const violation = violations[index];
      return (violation?.unresolvedOperand === true || violation?.fromVariable === true) && !containedPreCardParseWanted(command, project);
    }).map(({ command }) => command);
    expect(parsedCorpus.length).toBeGreaterThan(100);
    expect(misses).toEqual([]);
  });
  it("finds every parser-tagged variable path in the scan before the card", () => {
    expect(parsedCorpus.length).toBeGreaterThan(100);
    const scanMisses = parsedCorpus.filter(({ command, ast }) =>
      ast.unsupported.includes("ProviderVariable") && powerShellProviderVariable(command) === undefined
    ).map(({ command }) => command);
    expect(scanMisses).toEqual([]);
  });
});
