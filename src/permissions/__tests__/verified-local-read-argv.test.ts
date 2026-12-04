import { expect, it } from "vitest";
import { localReadArguments, powerShellReadArguments } from "../rules/verified-local-read-argv.js";
import { literalStandalonePowerShellArgv, parsePowerShellCommand } from "../rules/powershell-exfiltration.js";

it.each([
  ["Get-ChildItem -LiteralPath '.' -Name", "Microsoft.PowerShell.Management\\Get-ChildItem"],
  ["Get-Content -LiteralPath 'file' -Raw", "Microsoft.PowerShell.Management\\Get-Content"],
  ["Microsoft.PowerShell.Management\\Get-Location", "Microsoft.PowerShell.Management\\Get-Location"],
  ["Test-Path -LiteralPath 'file' -PathType Leaf", "Microsoft.PowerShell.Management\\Test-Path"],
  ["Select-String -LiteralPath 'file' -Pattern 'literal' -CaseSensitive", "Microsoft.PowerShell.Utility\\Select-String"],
])("prepares the canonical PowerShell form %s", (text, cmdlet) => {
  const argv = literalStandalonePowerShellArgv(parsePowerShellCommand(text));
  if (!argv) throw new Error("Fixture command did not parse");
  expect(powerShellReadArguments(argv)?.args[0]).toBe(cmdlet);
});

it.each([
  "Get-ChildItem -Recurse",
  "Get-ChildItem -LiteralPath $path",
  "Get-Content -LiteralPath 'Registry::file'",
  "Get-Content -LiteralPath 'file' -Wait",
  "Get-Location; Write-Output other",
  "& Get-Location",
  "Get-Location | Write-Output",
  "Get-Location > log",
  "Get-Location;",
  "gci",
  "Select-String -LiteralPath 'file' -Pattern (Get-Content 'pattern')",
])("keeps PowerShell %s outside the verified recipe", text => {
  const argv = literalStandalonePowerShellArgv(parsePowerShellCommand(text));
  expect(argv && powerShellReadArguments(argv)).toBeUndefined();
});

it.each([
  ["find", ".", "-exec", "cat", "{}", ";"],
  ["find", ".", "-delete"],
  ["find", ".", "-fprint", "output"],
  ["cat", "-"],
  ["head", "-n", "-1", "file"],
  ["tail", "-f", "file"],
  ["ls", "-R", "."],
  ["grep", "-f", "pattern", "file"],
  ["rg", "--pre", "helper", "pattern", "."],
  ["echo", "-n", "literal"],
])("refuses unverified operand forms %j", (...input) => {
  expect(localReadArguments(input)).toBeUndefined();
});
