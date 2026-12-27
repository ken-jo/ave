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
  ["echo", "a\\nb"],
  ["pwd", "-L"],
  ["cat"],
  ["cat", ""],
  ["cat", "a\nb"],
  ["head", "-n"],
  ["head", "-n", "0", "file"],
  ["head", "-n", "1", "-c", "1", "file"],
  ["grep", "pattern"],
  ["grep", "-e", "one", "-e", "two", "file"],
  ["grep", "-e"],
  ["grep", "-FE", "pattern", "file"],
  ["grep", "-c", "-l", "pattern", "file"],
  ["grep", "-r", "pattern", "."],
  ["grep", "pattern", "-"],
  ["find", ".", "-L"],
  ["find", ".", "-maxdepth", "33"],
  ["find", ".", "-maxdepth", "1", "-maxdepth", "2"],
  ["find", ".", "-name"],
  ["find", ".", "-name", "a/b"],
  ["find", ".", "-type", "s"],
  ["find", ".", "-print", "-name", "a"],
  ["find", "", "-print"],
  ["find", ".", "(", "-name", "a", ")"],
  ["sort", "file"],
])("refuses unverified operand forms %j", (...input) => {
  expect(localReadArguments(input)).toBeUndefined();
});

// The targets decide which paths the policy checks, so an operand must never be missing from them or read as an option.
it.each([
  [["cat", "-n", "--", "-secret"], ["-n", "--", "-secret"], [{ path: "-secret", access: "content" }]],
  [["tail", "-n", "0", "one", "two"], ["-n", "0", "--", "one", "two"], [{ path: "one", access: "content" }, { path: "two", access: "content" }]],
  [["grep", "-n", "pattern", "file"], ["-n", "-e", "pattern", "--", "file"], [{ path: "file", access: "content" }]],
  [["grep", "-e", "pattern", "one", "two"], ["-e", "pattern", "--", "one", "two"], [{ path: "one", access: "content" }, { path: "two", access: "content" }]],
  [["grep", "--", "-e", "file"], ["-e", "-e", "--", "file"], [{ path: "file", access: "content" }]],
  [["rg", "pattern", "src"], ["--no-config", "--no-ignore-global", "-e", "pattern", "--", "src"],
    [{ path: "src", access: "content", depth: Infinity, acceptFile: true, searchIgnores: true }]],
  [["ls", "-la", "one"], ["-la", "--", "one"], [{ path: "one", access: "metadata", depth: 1, acceptFile: true }]],
  [["ls", "-ad"], ["-ad", "--"], [{ path: ".", access: "metadata", depth: 0, acceptFile: true }]],
  [["find"], ["-P", ".", "-print"], [{ path: ".", access: "metadata", depth: Infinity, acceptFile: true, followLeaf: false }]],
  [["find", "one", "two", "-xdev", "-maxdepth", "2", "-type", "f", "-iname", "*.ts", "-print0"],
    ["-P", "one", "two", "-xdev", "-maxdepth", "2", "-type", "f", "-iname", "*.ts", "-print0"],
    ["one", "two"].map(path => ({ path, access: "metadata", depth: 2, acceptFile: true, followLeaf: false }))],
])("names every path %j reads", (input, args, targets) => {
  expect(localReadArguments(input)).toEqual({ args, targets });
});

it.each([
  ["Get-Content", "-LiteralPath"],
  ["Get-Content", "-Raw"],
  ["Get-Content", "-LiteralPath", "one", "-literalpath", "two"],
  ["Get-Content", "-LiteralPath", "C:\\file"],
  ["Get-Content", "-LiteralPath", ""],
  ["Get-Content", "-LiteralPath", "file", "-Tail", "-1"],
  ["Get-Content", "-LiteralPath", "file", "-Raw", "-Tail", "1"],
  ["Test-Path"],
  ["Test-Path", "-LiteralPath", "file", "-PathType", "Other"],
  ["Get-Location", "-Stack"],
  ["Select-String", "-LiteralPath", "file"],
  ["Select-String", "-LiteralPath", "file", "-Pattern", "a", "-Quiet", "-List"],
  ["Other.Module\\Get-Content", "-LiteralPath", "file"],
])("refuses the PowerShell argument form %j", (...input) => {
  expect(powerShellReadArguments(input)).toBeUndefined();
});

it.each([
  [["get-content", "-LiteralPath", "file", "-Tail", "5"], ["-LiteralPath", "file", "-Tail", "5"], { path: "file", access: "content" }],
  [["Get-ChildItem"], [], { path: ".", access: "metadata", depth: 1, acceptFile: true }],
  [["Test-Path", "-LiteralPath", "file"], ["-LiteralPath", "file"], { path: "file", access: "metadata", acceptFile: true, allowMissing: true }],
  [["Select-String", "-LiteralPath", "file", "-Pattern", "-List", "-SimpleMatch", "-Quiet"],
    ["-LiteralPath", "file", "-Pattern", "-List", "-SimpleMatch", "-Quiet"], { path: "file", access: "content" }],
])("names the path the PowerShell form %j reads", (input, args, target) => {
  const recipe = powerShellReadArguments(input);
  expect(recipe?.args.slice(1)).toEqual(args);
  expect(recipe?.targets).toEqual([target]);
});
