import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { normalizePowerShellAstSummary, POWER_SHELL_AST_PARSER } from "../powershell-ast.js";
import { preparePowerShellLaunch } from "../powershell-launch.js";
import { buildSafeChildEnv } from "../safe-env.js";
import { findPowerShellAstPathViolation, validatePowerShellAst } from "../shell-tools.js";

const powerShell = join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const utf8Console = "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);\n";

function parse(command: string) {
  const launch = preparePowerShellLaunch(utf8Console + POWER_SHELL_AST_PARSER, buildSafeChildEnv(), undefined, { hostShell: true });
  try {
    const result = spawnSync(powerShell, launch.args, { env: launch.env, input: Buffer.from(command, "utf8"), windowsHide: true, timeout: 60_000 });
    expect(result.status, result.stderr.toString("utf8")).toBe(0);
    return normalizePowerShellAstSummary(JSON.parse(result.stdout.toString("utf8")));
  } finally {
    launch.cleanup();
  }
}

describe.runIf(process.platform === "win32")("Windows PowerShell pure members and pipeline cmdlets", () => {
  const project = process.platform === "win32" ? realpathSync(mkdtempSync(join(tmpdir(), "ave-ps-pure-"))) : "";
  beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));
  afterAll(() => cleanupTmpDir(project));
  const violation = (command: string) => {
    const ast = parse(command);
    return validatePowerShellAst(ast) ?? findPowerShellAstPathViolation(ast, project, project, [], true, command);
  };

  it.each([
    `Get-PSDrive C | Select-Object Name, @{n='FreeGB';e={[math]::Round($_.Free/1GB,1)}}`,
    `Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID, @{n='FreeGB';e={[System.Math]::Round($_.FreeSpace/1GB,1)}}`,
    `Import-Csv -LiteralPath 'sales.csv' | Group-Object dept | ForEach-Object { [pscustomobject]@{ dept = $_.Name; total = ($_.Group | Measure-Object amount -Sum).Sum } }`,
    `Import-Csv -LiteralPath '매출.csv' | Group-Object 부서 | ForEach-Object { [pscustomobject]@{ 부서 = $_.Name; 합계 = ($_.Group | Measure-Object 금액 -Sum).Sum } }`,
    String.raw`Import-Csv .\sales.csv | Where-Object { $_.amount -gt 10 } | Sort-Object { [double]$_.amount } -Descending | % -Process { [string]::Join(',', $_.dept, [Math]::Floor($_.amount)) }`,
    `[timespan]::FromSeconds(90).TotalMinutes; [datetime]::Parse('2026-01-02').Year`,
  ])("admits %s", (command) => {
    expect(violation(command)).toBeNull();
  });

  it.each([
    `[IO.File]::WriteAllText('x.txt', 'a')`,
    `[Diagnostics.Process]::Start('notepad.exe')`,
    `[Environment]::SetEnvironmentVariable('A', '1', 'User')`,
  ])("refuses the member call %s as an unsupported execution state", (command) => {
    expect(validatePowerShellAst(parse(command))).toBe("unsupported PowerShell execution state: InvokeMemberExpressionAst");
  });

  it.each([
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
  ])("still refuses %s", (command) => {
    expect(violation(command)).not.toBeNull();
  });

  it.each([
    `[int]'5' + ('6' -as [int]) + [double]'1.5'`,
    `$v = [ordered]@{ a = [timespan]'00:01:00'; b = [regex]'a+'; c = [version]'1.2' }; [void]($v.Count -is [int])`,
    `[int[]]@(1, 2) | ForEach-Object { [pscustomobject]@{ n = [string]$_; d = [datetime]'2026-01-02' } }`,
  ])("admits the value cast in %s", (command) => {
    expect(violation(command)).toBeNull();
  });

  it.each([
    String.raw`[System.IO.StreamWriter]'C:\outside\x.txt'`,
    String.raw`[math]::Round([System.IO.StreamWriter]'C:\outside\x.txt')`,
    String.raw`'x' -as [IO.FileInfo]`,
    String.raw`[IO.DirectoryInfo]'C:\outside'`,
    `$t = 'System.IO.StreamWriter'; 'p' -as $t`,
    String.raw`[IO.StreamWriter]$w = 'C:\outside\x.txt'`,
    `'x' -is [IO.FileInfo]`,
    `[NoSuchType]'x'`,
  ])("refuses the conversion %s as an unsupported execution state", (command) => {
    expect(validatePowerShellAst(parse(command))).toMatch(/^unsupported PowerShell execution state: (?:TypeConstraintAst|BinaryExpressionAst)$/u);
  });

  it.each([
    `Get-Content list.txt | Remove-Item`,
    `Import-Csv paths.csv | Remove-Item`,
    `$x | Set-Content`,
    `Get-ChildItem | Clear-Content`,
  ])("refuses the pipeline-bound write %s", (command) => {
    expect(violation(command)).toMatchObject({ kind: "dynamic-path", reason: "PowerShell pipeline path is unresolved" });
  });

  it.each([
    `Get-Content list.txt | Set-Content -Path out.txt`,
    String.raw`Remove-Item .\old.txt`,
  ])("admits the write with an explicit path %s", (command) => {
    expect(violation(command)).toBeNull();
  });
});
