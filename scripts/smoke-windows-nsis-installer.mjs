/**
 * Smoke-test the Windows NSIS setup.exe, not just win-unpacked/Ave.exe.
 *
 * The packaged-app smoke catches missing runtime files in win-unpacked. This
 * script covers the installer path: silent install, launch installed app,
 * GUI and silent uninstall while always preserving user data.
 * Genuine removal starts from a verified medium-integrity non-admin token of
 * the same user, so the uninstaller must retain an outer process and elevate.
 * A retained filtered owner creates the outer process directly; consent
 * availability is logged, and elevation failure fails the smoke.
 */

import { deepStrictEqual } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { describeBootTimeout, listWindowsProcesses } from "./lib/packaged-boot-timeout.mjs";
import { windowsPowerShellEnv } from "./lib/windows-powershell-env.mjs";
import {
  assertDisposableSmokeGate,
  assertUninstallDialogReport,
  observeUninstallDialogs as observeUninstallDialogsWith,
} from "./lib/windows-disposable-smoke-gate.mjs";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import {
  prepareElectronLaunchArgs,
  prepareElectronLaunchEnv,
} from "./lib/electron-launch-options.mjs";
import {
  bootReadinessTimestamp,
  interfaceDrawnTimestamp,
  reachedBootReadiness,
  readProductionLogsSince,
  snapshotProductionLogs,
  undrawnInterfaceFailure,
} from "./lib/packaged-smoke-readiness.mjs";
import { updaterObservation } from "./lib/published-updater-observation.mjs";
import { seedRehearsalSettings, verifyRehearsalAppVersion } from "./lib/release-rehearsal-smoke.mjs";
import { prepareNotificationRecoveryPair, resolveNotificationRecoveryArch } from "./lib/windows-notification-recovery.mjs";

const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
export const MAX_OUTPUT_CHARS = 16_000;
export { assertDisposableSmokeGate, assertUninstallDialogReport };
const REGISTRY_VIEWS = ["64", "32"];
const UNINSTALL_REGISTRY_PATH =
  "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
const PROTOCOL_REGISTRY_ROOT = "SOFTWARE\\Classes\\ave";
const PROTOCOL_ICON_REGISTRY_PATH = "SOFTWARE\\Classes\\ave\\DefaultIcon";
const PROTOCOL_REGISTRY_PATH = "SOFTWARE\\Classes\\ave\\shell\\open\\command";
const USER_DATA_SENTINEL_NAME = "nsis-smoke-sentinel.txt";
const USER_DATA_SENTINEL_CONTENT = "Ave Windows uninstall smoke\n";
const NSIS_PER_MACHINE_MARKER_NAME = ".ave-nsis-per-machine-v1";
const WINDOWS_TOAST_ACTIVATOR_CLSID =
  "{62FD3EFB-B3D2-4235-9402-6979F52C0286}";
// Fixture setup, verification and restoration, including timeout margins.
export const TOAST_PROBE_OVERHEAD_MS = 510_000;
const TOAST_CLSID_REGISTRY_ROOT = "SOFTWARE\\Classes\\CLSID";
const BOOT_TIMEOUT_LISTING_MS = 8_000;
let hostedDeadline;

function hostedOperationTimeout(timeoutMs) {
  if (hostedDeadline === undefined) return timeoutMs;
  const remainingMs = hostedDeadline - performance.now();
  if (remainingMs <= 0) throw new Error("hosted installer smoke exceeded its time budget");
  return Math.min(timeoutMs, Math.ceil(remainingMs));
}

function usage() {
  process.stdout.write(
    `${[
      "Usage: node scripts/smoke-windows-nsis-installer.mjs [options]",
      "",
      "Options:",
      "  --installer <path>       NSIS setup.exe path",
      "  --release-dir <path>     Release directory to search (default: release)",
      "  --hosted-silent         Hosted CI only: protected install, ready launch, elevated keep-data uninstall",
      "  --install-timeout-ms <n> Silent install timeout (default: 180000)",
      "  --launch-timeout-ms <n>  App launch health window (default: 12000)",
      "  --hosted-timeout-ms <n> Hosted pass budget before failure cleanup",
      "  --uninstall-timeout-ms <n> Silent uninstall timeout (default: 120000)",
      "  --help                   Show this help",
    ].join("\n")}\n`,
  );
}

function parseArgs(argv) {
  const options = {
    installer: null,
    releaseDir: "release",
    hostedSilent: false,
    installTimeoutMs: 180_000,
    launchTimeoutMs: 12_000,
    uninstallTimeoutMs: 120_000,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--hosted-silent") {
      options.hostedSilent = true;
      continue;
    }
    if (arg === "--hosted-timeout-ms") {
      options.hostedTimeoutMs = parsePositiveInt(argv[++i], arg);
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      usage();
      process.exit(0);
    }
    if (arg === "--installer") {
      const value = argv[++i];
      if (!value || value.startsWith("--"))
        throw new Error("--installer requires a path");
      options.installer = value;
      continue;
    }
    if (arg === "--release-dir") {
      const value = argv[++i];
      if (!value || value.startsWith("--"))
        throw new Error("--release-dir requires a path");
      options.releaseDir = value;
      continue;
    }
    if (arg === "--install-timeout-ms") {
      options.installTimeoutMs = parsePositiveInt(
        argv[++i],
        "--install-timeout-ms",
      );
      continue;
    }
    if (arg === "--launch-timeout-ms") {
      options.launchTimeoutMs = parsePositiveInt(
        argv[++i],
        "--launch-timeout-ms",
      );
      continue;
    }
    if (arg === "--uninstall-timeout-ms") {
      options.uninstallTimeoutMs = parsePositiveInt(
        argv[++i],
        "--uninstall-timeout-ms",
      );
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

function parsePositiveInt(value, flag) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} requires a positive integer`);
  }
  return parsed;
}

function walkFiles(dir, depth = 0, maxDepth = 3) {
  if (depth > maxDepth || !existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(fullPath, depth + 1, maxDepth));
    } else if (entry.isFile()) {
      out.push(fullPath);
    }
  }
  return out;
}

function findInstaller(options) {
  if (options.installer) {
    const installer = resolve(options.installer);
    if (!existsSync(installer))
      throw new Error(`installer not found: ${installer}`);
    return installer;
  }

  const releaseDir = resolve(options.releaseDir);
  const matches = walkFiles(releaseDir, 0, 1).filter((file) => {
    const name = basename(file).toLowerCase();
    return (
      name.startsWith("ave-") &&
      name.includes("-windows-") &&
      name.endsWith("-setup.exe")
    );
  });
  if (matches.length === 0) {
    throw new Error(`Windows setup.exe not found in ${releaseDir}`);
  }
  if (matches.length > 1) {
    throw new Error(
      `multiple Windows setup.exe files found: ${matches.join(", ")}`,
    );
  }
  return matches[0];
}

function requiredPackageString(value, field) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`package.json ${field} must be a non-empty string`);
  }
  return value;
}

function localAppDataInstallDir() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) throw new Error("LOCALAPPDATA is not set");
  return join(
    localAppData,
    "Programs",
    requiredPackageString(packageJson.name, "name"),
  );
}

function programFilesInstallCandidates() {
  const roots = [
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
  ].filter(Boolean);
  if (roots.length === 0) {
    throw new Error("ProgramW6432/ProgramFiles environment roots are missing");
  }
  const appName = requiredPackageString(
    packageJson.build?.productName,
    "build.productName",
  );
  const unique = new Map();
  for (const root of roots) {
    const candidate = join(root, appName);
    unique.set(normalizeComparablePath(candidate), candidate);
  }
  return [...unique.values()];
}

function powershellExecutable() {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot/WINDIR is not set");
  return join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function expandWindowsEnvironment(value) {
  return value.replace(/%([^%]+)%/g, (match, name) => {
    const key = Object.keys(process.env).find(
      (candidate) => candidate.toLowerCase() === name.toLowerCase(),
    );
    return key ? (process.env[key] ?? match) : match;
  });
}

function normalizeComparablePath(value) {
  return normalize(
    expandWindowsEnvironment(value).replace(/[\\/]+$/, ""),
  ).toLowerCase();
}

function samePath(left, right) {
  return normalizeComparablePath(left) === normalizeComparablePath(right);
}

function isPathInside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function parseExecutableFromCommand(command) {
  if (typeof command !== "string" || command.trim().length === 0) return null;
  const expanded = expandWindowsEnvironment(command.trim());
  const quoted = expanded.match(/^"([^"]+\.exe)"/i);
  if (quoted) return quoted[1];
  return expanded.match(/^(.+?\.exe)(?:\s|$)/i)?.[1] ?? null;
}

export function buildPowerShellScript(lines) {
  if (
    !Array.isArray(lines) ||
    lines.length === 0 ||
    !lines.every((line) => typeof line === "string")
  ) {
    throw new TypeError(
      "PowerShell script lines must be a non-empty string array",
    );
  }
  return lines.join("\n");
}

/**
 * `IOException.HResult` for a read on a registry key marked for deletion.
 * .NET Framework's RegistryKey (Windows PowerShell 5.1, which runs the query
 * script) passes the raw Win32 code ERROR_KEY_DELETED (1018) as the HResult;
 * the win32 test observes it on a real key.
 */
export const REGISTRY_KEY_DELETED_ERROR = 1018;
/** How long a registry key may stay marked for deletion before a query fails. */
export const REGISTRY_PENDING_DELETION_SETTLE_MS = 10_000;
const REGISTRY_PENDING_DELETION_POLL_MS = 250;

export const REGISTRY_QUERY_SCRIPT = buildPowerShellScript([
  "$ErrorActionPreference = 'Stop'",
  "$hive = switch ($env:AVE_REGISTRY_HIVE) {",
  "  'HKLM' { [Microsoft.Win32.RegistryHive]::LocalMachine; break }",
  "  'HKCU' { [Microsoft.Win32.RegistryHive]::CurrentUser; break }",
  '  default { throw "unsupported registry hive: $env:AVE_REGISTRY_HIVE" }',
  "}",
  "$view = switch ($env:AVE_REGISTRY_VIEW) {",
  "  '64' { [Microsoft.Win32.RegistryView]::Registry64; break }",
  "  '32' { [Microsoft.Win32.RegistryView]::Registry32; break }",
  '  default { throw "unsupported registry view: $env:AVE_REGISTRY_VIEW" }',
  "}",
  "$prefix = if ($env:AVE_REGISTRY_HIVE -eq 'HKLM') { 'HKEY_LOCAL_MACHINE' } else { 'HKEY_CURRENT_USER' }",
  "$baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)",
  "$key = $null",
  "try {",
  "  $key = $baseKey.OpenSubKey($env:AVE_REGISTRY_PATH, $false)",
  "  if ($null -eq $key) {",
  "    [PSCustomObject]@{ keyExists = $false; valueExists = $false; value = $null; valueKind = $null; entries = @() } | ConvertTo-Json -Depth 6 -Compress",
  "    return",
  "  }",
  "  if ($env:AVE_REGISTRY_MODE -eq 'default' -or $env:AVE_REGISTRY_MODE -eq 'value') {",
  "    $valueName = if ($env:AVE_REGISTRY_MODE -eq 'default') { '' } else { $env:AVE_REGISTRY_VALUE_NAME }",
  "    $valueExists = @($key.GetValueNames()) -contains $valueName",
  "    $valueKind = if ($valueExists) { [string]$key.GetValueKind($valueName) } else { $null }",
  "    $value = if ($valueExists) { [string]$key.GetValue($valueName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { $null }",
  "    [PSCustomObject]@{ keyExists = $true; valueExists = $valueExists; value = $value; valueKind = $valueKind; entries = @() } | ConvertTo-Json -Depth 6 -Compress",
  "    return",
  "  }",
  "  if ($env:AVE_REGISTRY_MODE -ne 'tree') { throw \"unsupported registry query mode: $env:AVE_REGISTRY_MODE\" }",
  '  if ([string]::IsNullOrWhiteSpace($env:AVE_REGISTRY_DISPLAY_NAME_FILTER)) { throw "AVE_REGISTRY_DISPLAY_NAME_FILTER is required for tree mode" }',
  "  $entries = @()",
  "  foreach ($subName in $key.GetSubKeyNames()) {",
  "    $child = $null",
  "    try {",
  "      $child = $key.OpenSubKey($subName, $false)",
  '      if ($null -eq $child) { throw "registry subkey disappeared during query: $subName" }',
  "      $displayName = $child.GetValue('DisplayName', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
  "      if ($null -eq $displayName -or -not ([string]::Equals([string]$displayName, $env:AVE_REGISTRY_DISPLAY_NAME_FILTER, [System.StringComparison]::Ordinal))) { continue }",
  "      $values = [ordered]@{}",
  "      foreach ($valueName in $child.GetValueNames()) {",
  "        $name = if ($valueName.Length -eq 0) { '(Default)' } else { $valueName }",
  "        $raw = $child.GetValue($valueName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
  "        $values[$name] = if ($null -eq $raw) { $null } else { [string]$raw }",
  "      }",
  '      $entries += [PSCustomObject]@{ key = "$prefix\\$env:AVE_REGISTRY_PATH\\$subName"; view = $env:AVE_REGISTRY_VIEW; values = $values }',
  "    } finally {",
  "      if ($null -ne $child) { $child.Dispose() }",
  "    }",
  "  }",
  "  [PSCustomObject]@{ keyExists = $true; valueExists = $false; value = $null; valueKind = $null; entries = @($entries) } | ConvertTo-Json -Depth 6 -Compress",
  "} catch {",
  // A key another process is deleting fails reads with ERROR_KEY_DELETED,
  // which .NET raises as an IOException carrying that code. It is reported
  // as pending deletion so the caller can re-query once the deletion
  // settles; every other error still fails the query.
  "  $keyDeleted = $_.Exception",
  "  while ($null -ne $keyDeleted -and -not ($keyDeleted -is [System.IO.IOException])) { $keyDeleted = $keyDeleted.InnerException }",
  `  if ($null -eq $keyDeleted -or $keyDeleted.HResult -ne ${REGISTRY_KEY_DELETED_ERROR}) { throw }`,
  "  [PSCustomObject]@{ keyExists = $false; pendingDeletion = $true; valueExists = $false; value = $null; valueKind = $null; entries = @() } | ConvertTo-Json -Depth 6 -Compress",
  "} finally {",
  "  if ($null -ne $key) { $key.Dispose() }",
  "  $baseKey.Dispose()",
  "}",
]);

const FOREIGN_PROTOCOL_FIXTURE_VALUE_NAME = "Ave NSIS Smoke Foreign";
const FOREIGN_PROTOCOL_FIXTURE_SUBKEY_NAME = "foreign-smoke";

export const FOREIGN_PROTOCOL_FIXTURE_SCRIPT = buildPowerShellScript([
  `$ErrorActionPreference = 'Stop'`,
  `$view = switch ($env:AVE_REGISTRY_VIEW) {`,
  `  '64' { [Microsoft.Win32.RegistryView]::Registry64; break }`,
  `  '32' { [Microsoft.Win32.RegistryView]::Registry32; break }`,
  `  default { throw "unsupported registry view: $env:AVE_REGISTRY_VIEW" }`,
  `}`,
  `$rootPath = 'SOFTWARE\\Classes\\ave'`,
  `$commandPath = 'SOFTWARE\\Classes\\ave\\shell\\open\\command'`,
  `$iconPath = 'SOFTWARE\\Classes\\ave\\DefaultIcon'`,
  `$subkeyPath = "$rootPath\\$env:AVE_FOREIGN_PROTOCOL_SUBKEY_NAME"`,
  `$foreignName = $env:AVE_FOREIGN_PROTOCOL_VALUE_NAME`,
  `if ([string]::IsNullOrWhiteSpace($env:AVE_FOREIGN_PROTOCOL_TOKEN)) { throw 'fixture token is required' }`,
  `$token = $env:AVE_FOREIGN_PROTOCOL_TOKEN`,
  `$baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, $view)`,
  `$expectedUrlProtocolKind = switch ($env:AVE_FOREIGN_PROTOCOL_KIND) {`,
  `  'ExpandString' { [Microsoft.Win32.RegistryValueKind]::ExpandString; break }`,
  `  'Binary' { [Microsoft.Win32.RegistryValueKind]::Binary; break }`,
  `  default { throw "unsupported foreign URL Protocol kind: $env:AVE_FOREIGN_PROTOCOL_KIND" }`,
  `}`,
  `function Remove-EmptyFixtureKey([string]$path) {`,
  `  $key = $baseKey.OpenSubKey($path, $false)`,
  `  if ($null -eq $key) { return }`,
  `  try { $empty = @($key.GetValueNames()).Count -eq 0 -and @($key.GetSubKeyNames()).Count -eq 0 } finally { $key.Dispose() }`,
  `  if ($empty) { $baseKey.DeleteSubKey($path, $false) }`,
  `}`,
  `try {`,
  `  switch ($env:AVE_FOREIGN_PROTOCOL_ACTION) {`,
  `    'seed' {`,
  `      $rootKey = $baseKey.CreateSubKey($rootPath, $true)`,
  `      try {`,
  `        if ($env:AVE_FOREIGN_PROTOCOL_KIND -eq 'ExpandString') {`,
  `          $rootKey.SetValue('URL Protocol', '', [Microsoft.Win32.RegistryValueKind]::ExpandString)`,
  `        } else {`,
  `          $rootKey.SetValue('URL Protocol', [byte[]]@(), [Microsoft.Win32.RegistryValueKind]::Binary)`,
  `        }`,
  `      } finally { $rootKey.Dispose() }`,
  `      $commandKey = $baseKey.CreateSubKey($commandPath, $true)`,
  `      try { $commandKey.SetValue($foreignName, $token, [Microsoft.Win32.RegistryValueKind]::String) } finally { $commandKey.Dispose() }`,
  `      $foreignKey = $baseKey.CreateSubKey($subkeyPath, $true)`,
  `      try { $foreignKey.SetValue('', $token, [Microsoft.Win32.RegistryValueKind]::String) } finally { $foreignKey.Dispose() }`,
  `      break`,
  `    }`,
  `    'assert-preserved' {`,
  `      $rootKey = $baseKey.OpenSubKey($rootPath, $false)`,
  `      if ($null -eq $rootKey) { throw 'foreign fixture root was removed' }`,
  `      try {`,
  `        $names = @($rootKey.GetValueNames())`,
  `        if ($names -contains '') { throw 'owned ave root marker survived uninstall' }`,
  `        if (-not ($names -contains 'URL Protocol')) { throw 'foreign wrong-typed URL Protocol was removed' }`,
  `        if ($rootKey.GetValueKind('URL Protocol') -ne $expectedUrlProtocolKind) { throw 'foreign URL Protocol kind changed' }`,
  `        if ($env:AVE_FOREIGN_PROTOCOL_KIND -eq 'ExpandString') {`,
  `          $foreignUrlProtocolValue = [string]$rootKey.GetValue('URL Protocol', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
  `          if (-not [string]::Equals($foreignUrlProtocolValue, '', [System.StringComparison]::Ordinal)) { throw 'foreign URL Protocol value changed' }`,
  `        } elseif (([byte[]]$rootKey.GetValue('URL Protocol')).Length -ne 0) {`,
  `          throw 'foreign URL Protocol value changed'`,
  `        }`,
  `      } finally { $rootKey.Dispose() }`,
  `      $commandKey = $baseKey.OpenSubKey($commandPath, $false)`,
  `      if ($null -eq $commandKey) { throw 'foreign command value key was removed' }`,
  `      try {`,
  `        $commandNames = @($commandKey.GetValueNames())`,
  `        if ($commandNames -contains '') { throw 'owned ave command survived uninstall' }`,
  `        if (-not ($commandNames -contains $foreignName)) { throw 'foreign named command value was removed' }`,
  `        if ($commandKey.GetValueKind($foreignName) -ne [Microsoft.Win32.RegistryValueKind]::String) { throw 'foreign named command value kind changed' }`,
  `        $foreignValue = [string]$commandKey.GetValue($foreignName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
  `        if (-not [string]::Equals($foreignValue, $token, [System.StringComparison]::Ordinal)) { throw 'foreign named command value changed' }`,
  `      } finally { $commandKey.Dispose() }`,
  `      $iconKey = $baseKey.OpenSubKey($iconPath, $false)`,
  `      if ($null -ne $iconKey) { $iconKey.Dispose(); throw 'owned ave DefaultIcon key survived uninstall' }`,
  `      $foreignKey = $baseKey.OpenSubKey($subkeyPath, $false)`,
  `      if ($null -eq $foreignKey) { throw 'foreign subkey was removed' }`,
  `      try {`,
  `        if ($foreignKey.GetValueKind('') -ne [Microsoft.Win32.RegistryValueKind]::String) { throw 'foreign subkey value kind changed' }`,
  `        $foreignSubValue = [string]$foreignKey.GetValue('', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
  `        if (-not [string]::Equals($foreignSubValue, $token, [System.StringComparison]::Ordinal)) { throw 'foreign subkey value changed' }`,
  `      } finally { $foreignKey.Dispose() }`,
  `      break`,
  `    }`,
  `    'cleanup' {`,
  `      $rootKey = $baseKey.OpenSubKey($rootPath, $true)`,
  `      if ($null -ne $rootKey) {`,
  `        try {`,
  `          $names = @($rootKey.GetValueNames())`,
  `          if ($names -contains 'URL Protocol') {`,
  `            if ($rootKey.GetValueKind('URL Protocol') -ne $expectedUrlProtocolKind) { throw 'refusing to clean changed URL Protocol kind' }`,
  `            if ($env:AVE_FOREIGN_PROTOCOL_KIND -eq 'ExpandString') {`,
  `              $foreignUrlProtocolValue = [string]$rootKey.GetValue('URL Protocol', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
  `              if (-not [string]::Equals($foreignUrlProtocolValue, '', [System.StringComparison]::Ordinal)) { throw 'refusing to clean changed URL Protocol value' }`,
  `            } elseif (([byte[]]$rootKey.GetValue('URL Protocol')).Length -ne 0) {`,
  `              throw 'refusing to clean changed URL Protocol value'`,
  `            }`,
  `            $rootKey.DeleteValue('URL Protocol', $false)`,
  `          }`,
  `        } finally { $rootKey.Dispose() }`,
  `      }`,
  `      $commandKey = $baseKey.OpenSubKey($commandPath, $true)`,
  `      if ($null -ne $commandKey) {`,
  `        try {`,
  `          $commandNames = @($commandKey.GetValueNames())`,
  `          if ($commandNames -contains $foreignName) {`,
  `            if ($commandKey.GetValueKind($foreignName) -ne [Microsoft.Win32.RegistryValueKind]::String) { throw 'refusing to clean changed foreign command value kind' }`,
  `            $foreignValue = [string]$commandKey.GetValue($foreignName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
  `            if (-not [string]::Equals($foreignValue, $token, [System.StringComparison]::Ordinal)) { throw 'refusing to clean changed foreign command value' }`,
  `            $commandKey.DeleteValue($foreignName, $false)`,
  `          }`,
  `        } finally { $commandKey.Dispose() }`,
  `      }`,
  `      $foreignKey = $baseKey.OpenSubKey($subkeyPath, $true)`,
  `      if ($null -ne $foreignKey) {`,
  `        try {`,
  `          if (@($foreignKey.GetValueNames()).Count -ne 1 -or -not (@($foreignKey.GetValueNames()) -contains '') -or @($foreignKey.GetSubKeyNames()).Count -ne 0) { throw 'refusing to clean changed foreign subkey' }`,
  `          if ($foreignKey.GetValueKind('') -ne [Microsoft.Win32.RegistryValueKind]::String) { throw 'refusing to clean changed foreign subkey kind' }`,
  `          $foreignSubValue = [string]$foreignKey.GetValue('', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
  `          if (-not [string]::Equals($foreignSubValue, $token, [System.StringComparison]::Ordinal)) { throw 'refusing to clean changed foreign subkey value' }`,
  `          $foreignKey.DeleteValue('', $false)`,
  `        } finally { $foreignKey.Dispose() }`,
  `        $baseKey.DeleteSubKey($subkeyPath, $false)`,
  `      }`,
  `      Remove-EmptyFixtureKey $commandPath`,
  `      Remove-EmptyFixtureKey 'SOFTWARE\\Classes\\ave\\shell\\open'`,
  `      Remove-EmptyFixtureKey 'SOFTWARE\\Classes\\ave\\shell'`,
  `      $rootKey = $baseKey.OpenSubKey($rootPath, $false)`,
  `      $rootIsEmpty = $false`,
  `      if ($null -ne $rootKey) {`,
  `        try { $rootIsEmpty = @($rootKey.GetValueNames()).Count -eq 0 -and @($rootKey.GetSubKeyNames()).Count -eq 0 } finally { $rootKey.Dispose() }`,
  `      }`,
  `      if ($rootIsEmpty) { $baseKey.DeleteSubKey($rootPath, $false) }`,
  `      break`,
  `    }`,
  `    default { throw "unsupported foreign fixture action: $env:AVE_FOREIGN_PROTOCOL_ACTION" }`,
  `  }`,
  `  [PSCustomObject]@{ ok = $true; action = $env:AVE_FOREIGN_PROTOCOL_ACTION; view = $env:AVE_REGISTRY_VIEW; kind = $env:AVE_FOREIGN_PROTOCOL_KIND } | ConvertTo-Json -Compress`,
  `} finally { $baseKey.Dispose() }`,
]);

async function registryQuery(
  hive,
  path,
  view,
  mode,
  displayNameFilter,
  valueName,
) {
  if (
    mode === "tree" &&
    (typeof displayNameFilter !== "string" ||
      displayNameFilter.trim().length === 0)
  ) {
    throw new Error(
      "AVE_REGISTRY_DISPLAY_NAME_FILTER is required for tree mode",
    );
  }
  if (
    mode === "value" &&
    (typeof valueName !== "string" || valueName.length === 0)
  ) {
    throw new Error("AVE_REGISTRY_VALUE_NAME is required for value mode");
  }
  const env = {
    AVE_REGISTRY_HIVE: hive,
    AVE_REGISTRY_PATH: path,
    AVE_REGISTRY_VIEW: view,
    AVE_REGISTRY_MODE: mode,
  };
  if (mode === "tree")
    env.AVE_REGISTRY_DISPLAY_NAME_FILTER = displayNameFilter;
  if (mode === "value") env.AVE_REGISTRY_VALUE_NAME = valueName;
  return await settleRegistryPendingDeletion(
    async () =>
      validateRegistryQueryResult(
        await runPowerShellJson(REGISTRY_QUERY_SCRIPT, env),
        { hive, path, view, mode },
      ),
    `${hive} ${view}-bit ${path}`,
  );
}

/**
 * Re-run a registry query while its key is marked for deletion. Such a key is
 * being removed by another process (for example the uninstaller), so its
 * state is not yet observable; the settled result is returned unchanged. A
 * key that stays pending past the bound fails with the last observed state.
 */
export async function settleRegistryPendingDeletion(
  runQuery,
  label,
  {
    timeoutMs = REGISTRY_PENDING_DELETION_SETTLE_MS,
    pollMs = REGISTRY_PENDING_DELETION_POLL_MS,
    now = Date.now,
    delay = (delayMs) =>
      new Promise((resolvePromise) => setTimeout(resolvePromise, delayMs)),
  } = {},
) {
  const startedAt = now();
  for (;;) {
    const result = await runQuery();
    if (result.pendingDeletion !== true) return result;
    if (now() - startedAt >= timeoutMs) {
      throw new Error(
        `registry key stayed marked for deletion for ${timeoutMs} ms: ${label}; last state ${JSON.stringify(result)}`,
      );
    }
    await delay(pollMs);
  }
}

export function validateRegistryQueryResult(
  result,
  { hive, path, view, mode },
) {
  if (mode !== "tree" && mode !== "default" && mode !== "value") {
    throw new Error(
      `unsupported registry query validation mode: ${String(mode)}`,
    );
  }
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    typeof result.keyExists !== "boolean" ||
    typeof result.valueExists !== "boolean" ||
    (result.pendingDeletion !== undefined &&
      typeof result.pendingDeletion !== "boolean") ||
    (result.valueKind !== null &&
      (typeof result.valueKind !== "string" ||
        result.valueKind.length === 0)) ||
    !Array.isArray(result.entries)
  ) {
    throw new Error(
      `registry query returned an invalid contract for ${hive} ${view}-bit ${path}: ${JSON.stringify(result)}`,
    );
  }
  if (
    result.pendingDeletion === true &&
    (result.keyExists ||
      result.valueExists ||
      result.value !== null ||
      result.valueKind !== null ||
      result.entries.length !== 0)
  ) {
    throw new Error(
      `registry query returned an invalid pending-deletion state for ${hive} ${view}-bit ${path}: ${JSON.stringify(result)}`,
    );
  }
  if (
    !result.keyExists &&
    (result.valueExists ||
      result.value !== null ||
      result.valueKind !== null ||
      result.entries.length !== 0)
  ) {
    throw new Error(
      `registry query returned an invalid missing-key state for ${hive} ${view}-bit ${path}: ${JSON.stringify(result)}`,
    );
  }
  if (mode === "tree") {
    if (
      result.valueExists ||
      result.value !== null ||
      result.valueKind !== null
    ) {
      throw new Error(
        `registry tree query returned an invalid state for ${hive} ${view}-bit ${path}: ${JSON.stringify(result)}`,
      );
    }
    for (const entry of result.entries) {
      if (
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        typeof entry.key !== "string" ||
        entry.key.length === 0 ||
        entry.view !== view ||
        !entry.values ||
        typeof entry.values !== "object" ||
        Array.isArray(entry.values) ||
        typeof entry.values.DisplayName !== "string"
      ) {
        throw new Error(
          `registry tree query returned a malformed entry for ${hive} ${view}-bit ${path}: ${JSON.stringify(result)}`,
        );
      }
    }
  } else if (
    result.entries.length !== 0 ||
    (result.valueExists
      ? typeof result.value !== "string" || typeof result.valueKind !== "string"
      : result.value !== null || result.valueKind !== null)
  ) {
    throw new Error(
      `registry ${mode} query returned an invalid state for ${hive} ${view}-bit ${path}: ${JSON.stringify(result)}`,
    );
  }
  return result;
}

async function queryRegistryTree(hive, path, view, displayNameFilter) {
  const result = await registryQuery(
    hive,
    path,
    view,
    "tree",
    displayNameFilter,
  );
  return result.keyExists ? result.entries : [];
}

async function queryRegistryDefault(hive, path, view) {
  return await registryQuery(hive, path, view, "default");
}

async function queryRegistryValue(hive, path, view, valueName) {
  return await registryQuery(hive, path, view, "value", undefined, valueName);
}

function productDisplayName() {
  return requiredPackageString(
    packageJson.build?.nsis?.uninstallDisplayName ??
      packageJson.build?.productName,
    "build.nsis.uninstallDisplayName",
  );
}

async function productUninstallEntries(hive) {
  const displayName = productDisplayName();
  const entries = [];
  for (const view of REGISTRY_VIEWS) {
    entries.push(
      ...(await queryRegistryTree(
        hive,
        UNINSTALL_REGISTRY_PATH,
        view,
        displayName,
      )),
    );
  }
  return entries.filter((entry) => entry.values.DisplayName === displayName);
}

function machineUninstallExecutable(command, label) {
  const executable = parseExecutableFromCommand(command);
  if (!executable) {
    throw new Error(`${label} does not start with an executable: ${command}`);
  }
  if (
    !/(?:^|\s)\/allusers(?:\s|$)/i.test(command) ||
    /(?:^|\s)\/currentuser(?:\s|$)/i.test(command)
  ) {
    throw new Error(
      `${label} must contain /allusers and must not contain /currentuser: ${command}`,
    );
  }
  return executable;
}

function resolveMachineInstall(entries) {
  if (entries.length !== 1) {
    throw new Error(
      `expected exactly one HKLM uninstall entry across 32/64-bit views; found ${entries.length}: ${entries
        .map((entry) => `${entry.view}:${entry.key}`)
        .join(", ")}`,
    );
  }

  const entry = entries[0];
  const hklmPrefix = "HKEY_LOCAL_MACHINE\\";
  if (!entry.key.toUpperCase().startsWith(hklmPrefix)) {
    throw new Error(
      `HKLM uninstall entry has an unexpected canonical key: ${entry.key}`,
    );
  }
  const registryPath = entry.key.slice(hklmPrefix.length);
  const appGuid = packageJson.build?.nsis?.guid || registryPath.split("\\").at(-1);
  const installLocation = entry.values.InstallLocation?.replace(/^"|"$/g, "");
  const uninstallString = entry.values.UninstallString;
  const quietUninstallString = entry.values.QuietUninstallString;
  if (!installLocation || !uninstallString || !quietUninstallString) {
    throw new Error(
      `HKLM uninstall entry must expose InstallLocation, UninstallString, and QuietUninstallString: ${entry.key}`,
    );
  }
  const uninstallExe = machineUninstallExecutable(
    uninstallString,
    "UninstallString",
  );
  const quietUninstallExe = machineUninstallExecutable(
    quietUninstallString,
    "QuietUninstallString",
  );
  if (
    !samePath(dirname(uninstallExe), installLocation) ||
    !samePath(quietUninstallExe, uninstallExe)
  ) {
    throw new Error(
      `InstallLocation/uninstall commands disagree: ${installLocation} vs ${uninstallExe} vs ${quietUninstallExe}`,
    );
  }

  const programFilesRoots = [
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
  ].filter(Boolean);
  if (!programFilesRoots.some((root) => isPathInside(root, installLocation))) {
    throw new Error(
      `perMachine install is outside Program Files: ${installLocation} (roots: ${programFilesRoots.join(", ")})`,
    );
  }

  return {
    entry,
    registryPath,
    installMetadataPath: `Software\\${appGuid}`,
    installDir: installLocation,
    uninstaller: uninstallExe,
    installedExe: join(installLocation, "Ave.exe"),
    markerPath: join(installLocation, NSIS_PER_MACHINE_MARKER_NAME),
  };
}

export function parseJsonProcessResult(result, label) {
  if (
    !result ||
    typeof result.stdout !== "string" ||
    typeof result.stderr !== "string" ||
    typeof result.stdoutTruncated !== "boolean" ||
    typeof result.stderrTruncated !== "boolean"
  ) {
    throw new Error(`${label} returned an invalid process output contract`);
  }
  if (result.stdoutTruncated || result.stderrTruncated) {
    const truncatedStreams = [
      result.stdoutTruncated ? "stdout" : null,
      result.stderrTruncated ? "stderr" : null,
    ].filter(Boolean);
    throw new Error(
      `${label} ${truncatedStreams.join(" and ")} exceeded the ${MAX_OUTPUT_CHARS}-character capture limit`,
    );
  }
  const stdout = result.stdout.trim();
  if (stdout.length === 0) {
    throw new Error(`${label} returned empty JSON output`);
  }
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `${label} returned malformed JSON: ${error.message}; stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)}`,
    );
  }
}

async function runPowerShellJson(script, env, processState) {
  const result = await runProcess(
    powershellExecutable(),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      script,
    ],
    { timeoutMs: 30_000, env: windowsPowerShellEnv({ ...process.env, ...env }), processState },
  );
  return parseJsonProcessResult(result, "PowerShell");
}

// The first PowerShell start on a fresh hosted runner took 1.2-15.7 s in 14 passing jobs and over 30 s in a failed one; every
// later start took under 1 s. Start it once here, so the 30 s limit of each query measures the query.
async function startPowerShellOnce() {
  const startedAt = performance.now();
  await runProcess(powershellExecutable(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "exit 0"],
    { timeoutMs: 120_000, env: windowsPowerShellEnv() });
  process.stdout.write(`[windows-installer-smoke] first PowerShell start took ${Math.round(performance.now() - startedAt)} ms\n`);
}

async function reportRehearsalUninstall(phase) {
  const time = new Date().toISOString();
  try {
    const status = await runPowerShellJson(buildPowerShellScript([
      "$runner = @(Get-Process -Name Runner.Listener, Runner.Worker -ErrorAction SilentlyContinue | Select-Object ProcessName, Id)",
      "@{ runner = $runner } | ConvertTo-Json -Compress",
    ]));
    process.stdout.write(`[windows-installer-smoke] ${time} ${phase}: ${JSON.stringify(status)}\n`);
  } catch (error) {
    process.stderr.write(`[windows-installer-smoke] ${time} ${phase}: runner snapshot failed: ${error.message}\n`);
  }
}

async function shortcutInfo(shortcutPath) {
  if (!existsSync(shortcutPath)) return null;
  return runPowerShellJson(
    buildPowerShellScript([
      "$shortcutPath = $env:AVE_SHORTCUT_PATH",
      "$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcutPath)",
      "$shell = New-Object -ComObject Shell.Application",
      "$folder = $shell.Namespace([System.IO.Path]::GetDirectoryName($shortcutPath))",
      "if ($null -eq $folder) { throw 'could not open shortcut parent folder' }",
      "$item = $folder.ParseName([System.IO.Path]::GetFileName($shortcutPath))",
      "if ($null -eq $item) { throw 'could not read shortcut property store' }",
      "[PSCustomObject]@{ target = $shortcut.TargetPath; workingDirectory = $shortcut.WorkingDirectory; arguments = $shortcut.Arguments; description = $shortcut.Description; appUserModelId = [string]$item.ExtendedProperty('System.AppUserModel.ID'); toastClsid = [string]$item.ExtendedProperty('System.AppUserModel.ToastActivatorCLSID') } | ConvertTo-Json -Compress",
    ]),
    { AVE_SHORTCUT_PATH: shortcutPath },
  );
}

async function shortcutTarget(shortcutPath) {
  const result = await shortcutInfo(shortcutPath);
  return typeof result?.target === "string" ? result.target : null;
}

export function normalizeToastActivatorClsid(value) {
  if (typeof value !== "string") return null;
  const match =
    /^(?:\{([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))$/i.exec(
      value,
    );
  const normalized = match?.[1] ?? match?.[2];
  return normalized ? `{${normalized.toUpperCase()}}` : null;
}

export function isOwnedRuntimeShortcut(shortcut, expected) {
  if (!shortcut || !expected) return false;
  if (
    typeof shortcut.target !== "string" ||
    typeof shortcut.workingDirectory !== "string" ||
    typeof shortcut.arguments !== "string" ||
    typeof shortcut.description !== "string" ||
    typeof shortcut.appUserModelId !== "string" ||
    normalizeToastActivatorClsid(shortcut.toastClsid) === null ||
    typeof expected.installedExe !== "string" ||
    typeof expected.installDir !== "string" ||
    typeof expected.description !== "string" ||
    typeof expected.appUserModelId !== "string"
  ) {
    return false;
  }
  return (
    samePath(shortcut.target, expected.installedExe) &&
    samePath(shortcut.workingDirectory, expected.installDir) &&
    shortcut.arguments === "" &&
    shortcut.description === expected.description &&
    shortcut.appUserModelId === expected.appUserModelId
  );
}

async function waitForRuntimeShortcut(shortcutPath, timeoutMs = 5_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const shortcut = lstatSync(shortcutPath, { throwIfNoEntry: false });
    if (shortcut) return shortcut;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  return null;
}

async function toastActivatorRegistrations(toastClsid) {
  const normalizedClsid = normalizeToastActivatorClsid(toastClsid);
  if (!normalizedClsid) throw new Error("invalid toast activator CLSID");
  const path = `${TOAST_CLSID_REGISTRY_ROOT}\\${normalizedClsid}`;
  const registrations = [];
  for (const view of REGISTRY_VIEWS) {
    const [rootDefault, customActivator, localServer] = await Promise.all([
      queryRegistryDefault("HKCU", path, view),
      queryRegistryValue("HKCU", path, view, "CustomActivator"),
      queryRegistryDefault("HKCU", `${path}\\LocalServer32`, view),
    ]);
    if (
      rootDefault.valueExists ||
      customActivator.valueExists ||
      localServer.valueExists
    ) {
      registrations.push({ view, rootDefault, customActivator, localServer });
    }
  }
  return registrations;
}

function assertOwnedToastRegistrations(registrations, installedExe) {
  if (registrations.length === 0) {
    throw new Error("Electron runtime toast CLSID registration is missing");
  }
  for (const registration of registrations) {
    if (
      registration.rootDefault.value !== "Electron Notification Activator" ||
      registration.rootDefault.valueKind !== "String" ||
      registration.customActivator.value !== "1" ||
      registration.customActivator.valueKind !== "DWord" ||
      !registration.localServer.valueExists ||
      registration.localServer.valueKind !== "String" ||
      !samePath(registration.localServer.value, installedExe)
    ) {
      throw new Error(
        `Electron runtime toast registration is not exact in HKCU ${registration.view}-bit view`,
      );
    }
  }
}

async function assertRuntimeNotificationArtifacts(machineInstall) {
  const provenance = machineInstall.runtimeShortcutProvenance;
  if (!provenance?.absentBeforeLaunch || !provenance.path) {
    throw new Error(
      "runtime notification artifact assertion requires pre-launch absence provenance",
    );
  }

  const shortcutStat = await waitForRuntimeShortcut(provenance.path);
  if (!shortcutStat?.isFile()) {
    throw new Error(
      `Electron runtime shortcut was not created as a regular file: ${provenance.path}`,
    );
  }
  const expected = {
    installedExe: machineInstall.installedExe,
    installDir: machineInstall.installDir,
    description: requiredPackageString(
      packageJson.build?.productName,
      "build.productName",
    ),
    appUserModelId: requiredPackageString(
      packageJson.build?.appId,
      "build.appId",
    ),
  };
  const shortcut = await shortcutInfo(provenance.path);
  if (!isOwnedRuntimeShortcut(shortcut, expected)) {
    throw new Error(
      `Electron runtime shortcut ownership fields do not match: ${provenance.path}`,
    );
  }
  const toastClsid = normalizeToastActivatorClsid(shortcut.toastClsid);
  if (toastClsid !== WINDOWS_TOAST_ACTIVATOR_CLSID) {
    throw new Error(
      `Electron runtime shortcut toast CLSID is not the product-owned fixed value: ${toastClsid}`,
    );
  }

  const registrations = await toastActivatorRegistrations(toastClsid);
  assertOwnedToastRegistrations(registrations, machineInstall.installedExe);

  provenance.toastClsid = toastClsid;
  provenance.ownedBeforeUninstall = true;
  process.stdout.write(
    `[windows-installer-smoke] exact current-user notification shortcut and CLSID registration verified: ${toastClsid}\n`,
  );
}

export const REPLACE_TOAST_SERVER_DEFAULT_SCRIPT = buildPowerShellScript([
  "$ErrorActionPreference = 'Stop'",
  "$identity = [Security.Principal.WindowsIdentity]::GetCurrent()",
  "$principal = New-Object Security.Principal.WindowsPrincipal($identity)",
  "if ($identity.User.Value -ne $env:AVE_WINDOWS_SMOKE_OWNER_SID -or -not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'expected the elevated smoke owner' }",
  "$baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)",
  "$root = $null",
  "$key = $null",
  "try {",
  "  $root = $baseKey.OpenSubKey($env:AVE_TOAST_CLSID_PATH)",
  "  if ($null -ne $root) { $key = $root.OpenSubKey('LocalServer32', $true) }",
  "  if ($null -eq $key) { throw 'toast server key is missing' }",
  "  $restore = $env:AVE_TOAST_SERVER_RESTORE -eq '1'",
  "  if ($key.GetValueNames() -contains '') {",
  "    if ($key.GetValueKind('') -ne [Microsoft.Win32.RegistryValueKind]::String) { throw 'toast server default has an unexpected kind' }",
  "    $current = $key.GetValue('')",
  "    if ($restore -and [string]::Equals($current, $env:AVE_TOAST_SERVER_REPLACEMENT, [System.StringComparison]::Ordinal)) {",
  "      @{ replaced = $true } | ConvertTo-Json -Compress",
  "      return",
  "    }",
  "    if (-not [string]::Equals($current, $env:AVE_TOAST_SERVER_EXPECTED, [System.StringComparison]::Ordinal)) { throw 'toast server default changed before replacement' }",
  "  } elseif (-not $restore -or $root.GetValueNames() -notcontains '' -or $root.GetValueNames() -notcontains 'CustomActivator' -or $root.GetValueKind('') -ne [Microsoft.Win32.RegistryValueKind]::String -or -not [string]::Equals($root.GetValue(''), $env:AVE_TOAST_ROOT_DEFAULT, [System.StringComparison]::Ordinal) -or $root.GetValueKind('CustomActivator') -ne [Microsoft.Win32.RegistryValueKind]::DWord -or $root.GetValue('CustomActivator') -ne 1) {",
  "    throw 'missing toast server default has no matching ownership evidence'",
  "  }",
  "  $key.SetValue('', $env:AVE_TOAST_SERVER_REPLACEMENT, [Microsoft.Win32.RegistryValueKind]::String)",
  "  @{ replaced = $true } | ConvertTo-Json -Compress",
  "} finally {",
  "  if ($null -ne $key) { $key.Dispose() }",
  "  if ($null -ne $root) { $root.Dispose() }",
  "  $baseKey.Dispose()",
  "}",
]);

async function replaceToastServerDefault(toastClsid, expected, replacement, { originalRegistration, processState } = {}) {
  const result = await runPowerShellJson(REPLACE_TOAST_SERVER_DEFAULT_SCRIPT, {
    AVE_TOAST_CLSID_PATH: `${TOAST_CLSID_REGISTRY_ROOT}\\${toastClsid}`,
    AVE_TOAST_SERVER_RESTORE: originalRegistration ? "1" : "0",
    AVE_TOAST_ROOT_DEFAULT: originalRegistration?.rootDefault.value ?? "",
    AVE_TOAST_SERVER_EXPECTED: expected,
    AVE_TOAST_SERVER_REPLACEMENT: replacement,
  }, processState);
  if (result?.replaced !== true) {
    throw new Error("toast server default replacement was not confirmed");
  }
}

function snapshotInstallTree(root) {
  return readdirSync(root, { recursive: true }).sort().map((entry) => {
    const { mode, size, mtimeMs } = lstatSync(join(root, entry));
    return { entry, mode, size, mtimeMs };
  });
}

async function snapshotRefusedUninstallSurface(machineInstall) {
  const { installDir, installedExe, markerPath, uninstaller, registryPath, installMetadataPath } = machineInstall;
  const runtimeShortcut = machineInstall.runtimeShortcutProvenance.path;
  const { ProgramData: programData, PUBLIC: publicDir, USERPROFILE: userProfile } = process.env;
  const shortcutName = requiredPackageString(packageJson.build?.nsis?.shortcutName, "build.nsis.shortcutName");
  const shortcuts = [...machineShortcutPaths(programData, publicDir, shortcutName), runtimeShortcut];
  const files = [installedExe, markerPath, uninstaller, ...shortcuts].map((file) => {
    if (!lstatSync(file).isFile()) throw new Error(`expected a regular file: ${file}`);
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  });
  const quarantine = readdirSync(dirname(runtimeShortcut)).filter((name) =>
    /\.ave-uninstall-[0-9a-f]{32}\.lnk$/i.test(name),
  ).sort();
  const expectedMetadata = {
    InstallLocation: installDir,
    KeepShortcuts: "true",
    ShortcutName: shortcutName,
    MenuDirectory: undefined,
  };
  const [uninstallEntries, userUninstallEntries, exactUninstallKeys, installMetadata, machineProtocol, userProtocol] = await Promise.all([
    productUninstallEntries("HKLM"),
    productUninstallEntries("HKCU"),
    Promise.all(REGISTRY_VIEWS.map((view) =>
      queryRegistryDefault("HKLM", registryPath, view),
    )),
    Promise.all(REGISTRY_VIEWS.map((view) => Promise.all(
      Object.entries(expectedMetadata).map(async ([name, expected]) => {
        const value = await queryRegistryValue("HKLM", installMetadataPath, view, name);
        if (view === machineInstall.entry.view && expected !== undefined &&
            (value.valueKind !== "String" || value.value !== expected)) {
          throw new Error(`missing or invalid HKLM ${view}-bit NSIS install metadata: ${installMetadataPath} (${name})`);
        }
        return value;
      }),
    ))),
    protocolRegistrations("HKLM"),
    protocolRegistrations("HKCU"),
  ]);
  return {
    installTree: snapshotInstallTree(installDir),
    files,
    quarantine,
    uninstallEntries,
    userUninstallEntries,
    perUserInstallExists: existsSync(localAppDataInstallDir()),
    perUserDesktopShortcutExists: existsSync(userDesktopShortcutPath(userProfile, shortcutName)),
    exactUninstallKeys,
    installMetadata,
    machineProtocol,
    userProtocol,
  };
}

async function probeForeignToastUninstall(state, launch, timeoutMs, foreign) {
  const { machineInstall } = state;
  const { toastClsid } = machineInstall.runtimeShortcutProvenance;
  const before = await toastActivatorRegistrations(toastClsid);
  assertOwnedToastRegistrations(before, machineInstall.installedExe);
  const originalRegistration = before.find(({ view }) => view === "64");
  const original = originalRegistration?.localServer;
  if (!original) {
    throw new Error("expected the owned REG_SZ toast server in HKCU Registry64");
  }

  const surface = await snapshotRefusedUninstallSurface(machineInstall);
  const userData = snapshotUserData();
  assertOwnedMachineProtocol(surface.machineProtocol, machineInstall.installedExe);
  const ownerDeadline = Number(process.env.AVE_WINDOWS_SMOKE_OWNER_DEADLINE_UNIX_MS);
  const requiredBudgetMs = 2 * timeoutMs + TOAST_PROBE_OVERHEAD_MS;
  if (!Number.isFinite(ownerDeadline) || ownerDeadline - Date.now() < requiredBudgetMs) {
    throw new Error("owner deadline leaves insufficient time for the toast refusal and restoration");
  }
  const writer = {};
  let probeError;
  try {
    await replaceToastServerDefault(toastClsid, original.value, foreign, { processState: writer });
    const planted = await toastActivatorRegistrations(toastClsid);
    // The 32-bit view may alias the 64-bit view.
    deepStrictEqual(planted, before.map((registration, index) => {
      if (registration.view === "32" && planted[index]?.localServer.value !== foreign) return registration;
      return { ...registration, localServer: { ...registration.localServer, value: foreign } };
    }), "toast fixture changed unexpected registration slots");

    await launch(1);
    deepStrictEqual(snapshotUserData(), userData, "toast refusal changed the seeded user data");
    deepStrictEqual(await snapshotRefusedUninstallSurface(machineInstall), surface, "toast refusal changed the installed surface");
    deepStrictEqual(await toastActivatorRegistrations(toastClsid), planted);
  } catch (error) {
    probeError = error;
  }

  try {
    if (writer.started && !writer.exited) throw new Error("toast fixture writer exit was not verified");
    if (state.workerLifecycle.mayBeRunning) throw new Error("uninstall worker exit was not verified");
    await replaceToastServerDefault(toastClsid, foreign, original.value, { originalRegistration });
    deepStrictEqual(await toastActivatorRegistrations(toastClsid), before);
  } catch (error) {
    state.discardRunner = true;
    throw new Error(`Discard the disposable runner: toast restoration was not verified. ${error.message}`, { cause: error });
  }
  if (probeError) throw probeError;
}

async function cleanupOwnedRuntimeNotificationArtifacts(machineInstall) {
  const provenance = machineInstall.runtimeShortcutProvenance;
  if (!provenance?.absentBeforeLaunch || !provenance.path) {
    throw new Error(
      "refusing failure cleanup without pre-launch absence provenance",
    );
  }
  const arch = resolveNotificationRecoveryArch({
    installDir: machineInstall.installDir,
    buildArch: machineInstall.arch,
    installerPath: machineInstall.installerPath,
    receiptPath: process.env.AVE_RELEASE_REHEARSAL === "1" ? process.env.AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT : undefined,
  });
  const recovery = prepareNotificationRecoveryPair({ arch });
  try {
    await runProcess(
      powershellExecutable(),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        recovery.script,
        "-InstalledExecutable",
        machineInstall.installedExe,
        "-ShortcutName",
        requiredPackageString(packageJson.build?.productName, "build.productName"),
        "-AppUserModelId",
        requiredPackageString(packageJson.build?.appId, "build.appId"),
        "-InstallMarker",
        machineInstall.markerPath,
        "-CleanupSha256",
        recovery.sha256,
      ],
      { timeoutMs: 30_000, env: windowsPowerShellEnv() },
    );
  } finally {
    rmSync(recovery.directory, { recursive: true, force: true });
  }
}


export async function assertRuntimeNotificationArtifactsRemoved(
  machineInstall,
  {
    pathExists = existsSync,
    findToastRegistrations = toastActivatorRegistrations,
  } = {},
) {
  const provenance = machineInstall.runtimeShortcutProvenance;
  if (!provenance?.ownedBeforeUninstall) return;
  if (!provenance.path || !provenance.toastClsid) {
    throw new Error(
      "notification cleanup postcondition requires owned shortcut path and toast CLSID provenance",
    );
  }
  if (pathExists(provenance.path)) {
    throw new Error(
      `genuine uninstall left current-user notification shortcut residue: ${provenance.path}`,
    );
  }

  const toastResidue = await findToastRegistrations(
    provenance.toastClsid,
  );
  if (toastResidue.length > 0) {
    throw new Error(
      `genuine uninstall left current-user notification toast residue in HKCU views ${toastResidue
        .map(({ view }) => view)
        .join(", ")}: ${provenance.toastClsid}`,
    );
  }
}

export function isExactProtocolCommand(command, executable) {
  if (typeof command !== "string" || typeof executable !== "string") {
    return false;
  }
  const expected = `"${executable}" "%1"`;
  return command.toLowerCase() === expected.toLowerCase();
}

export function isExactProtocolIcon(icon, executable) {
  if (typeof icon !== "string" || typeof executable !== "string") {
    return false;
  }
  const expected = `"${executable}",0`;
  return icon.toLowerCase() === expected.toLowerCase();
}

async function protocolRegistrations(hive) {
  const registrations = [];
  for (const view of REGISTRY_VIEWS) {
    const [rootDefault, urlProtocol, command, defaultIcon] = await Promise.all([
      queryRegistryDefault(hive, PROTOCOL_REGISTRY_ROOT, view),
      queryRegistryValue(hive, PROTOCOL_REGISTRY_ROOT, view, "URL Protocol"),
      queryRegistryDefault(hive, PROTOCOL_REGISTRY_PATH, view),
      queryRegistryDefault(hive, PROTOCOL_ICON_REGISTRY_PATH, view),
    ]);
    if (rootDefault.keyExists || command.keyExists || defaultIcon.keyExists) {
      registrations.push({
        view,
        rootDefault: rootDefault.valueExists ? rootDefault.value : null,
        urlProtocol: urlProtocol.valueExists ? urlProtocol.value : null,
        urlProtocolKind: urlProtocol.valueKind,
        command: command.valueExists ? command.value : null,
        defaultIcon: defaultIcon.valueExists ? defaultIcon.value : null,
      });
    }
  }
  return registrations;
}

async function runForeignProtocolFixtureAction(action, fixture) {
  for (const view of REGISTRY_VIEWS) {
    const result = await runPowerShellJson(FOREIGN_PROTOCOL_FIXTURE_SCRIPT, {
      AVE_FOREIGN_PROTOCOL_ACTION: action,
      AVE_FOREIGN_PROTOCOL_TOKEN: fixture.token,
      AVE_FOREIGN_PROTOCOL_KIND: fixture.kind,
      AVE_FOREIGN_PROTOCOL_VALUE_NAME: FOREIGN_PROTOCOL_FIXTURE_VALUE_NAME,
      AVE_FOREIGN_PROTOCOL_SUBKEY_NAME: FOREIGN_PROTOCOL_FIXTURE_SUBKEY_NAME,
      AVE_REGISTRY_VIEW: view,
    });
    if (
      result?.ok !== true ||
      result.action !== action ||
      result.view !== view ||
      result.kind !== fixture.kind
    ) {
      throw new Error(
        `foreign protocol fixture ${action} returned an invalid ${view}-bit result`,
      );
    }
  }
}

function createForeignProtocolFixture(keepAppData) {
  return {
    token: `AVE-NSIS-SMOKE-FOREIGN-${keepAppData ? "KEEP" : "DELETE"}`,
    kind: keepAppData ? "ExpandString" : "Binary",
  };
}

async function seedForeignProtocolFixture(fixture) {
  await runForeignProtocolFixtureAction("seed", fixture);
}

async function assertForeignProtocolFixturePreserved(fixture) {
  await runForeignProtocolFixtureAction("assert-preserved", fixture);
}

async function cleanupForeignProtocolFixture(fixture) {
  await runForeignProtocolFixtureAction("cleanup", fixture);
}

async function assertNoCurrentUserProtocolHandlers(context) {
  const registrations = await protocolRegistrations("HKCU");
  if (registrations.length !== 0) {
    throw new Error(
      `${context} wrote HKCU ave protocol handlers: ${registrations
        .map(({ view }) => view)
        .join(", ")}`,
    );
  }
}

export const OWNED_PROTOCOL_FIXTURE_SCRIPT = buildPowerShellScript([
    "$ErrorActionPreference = 'Stop'",
    "foreach ($view in @([Microsoft.Win32.RegistryView]::Registry64, [Microsoft.Win32.RegistryView]::Registry32)) {",
    "  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, $view)",
    "  try {",
    "    $root = $base.CreateSubKey('SOFTWARE\\Classes\\ave')",
    "    try { $root.SetValue('', 'URL:ave'); $root.SetValue('URL Protocol', '', [Microsoft.Win32.RegistryValueKind]::String) } finally { $root.Dispose() }",
    "    $command = $base.CreateSubKey('SOFTWARE\\Classes\\ave\\shell\\open\\command')",
    `    try { $command.SetValue('', '"' + $env:AVE_INSTALLED_EXECUTABLE + '" "%1"') } finally { $command.Dispose() }`,
    "    $icon = $base.CreateSubKey('SOFTWARE\\Classes\\ave\\DefaultIcon')",
    `    try { $icon.SetValue('', '"' + $env:AVE_INSTALLED_EXECUTABLE + '",0') } finally { $icon.Dispose() }`,
    "  } finally { $base.Dispose() }",
    "}",
    "@{ seeded = $true } | ConvertTo-Json -Compress",
]);

async function seedOwnedCurrentUserProtocol(machineInstall) {
  await assertNoCurrentUserProtocolHandlers("before owned protocol fixture");
  const result = await runPowerShellJson(OWNED_PROTOCOL_FIXTURE_SCRIPT, {
    AVE_INSTALLED_EXECUTABLE: machineInstall.installedExe,
  });
  if (result?.seeded !== true) throw new Error("owned current-user protocol fixture was not seeded");
  const registrations = await protocolRegistrations("HKCU");
  if (registrations.length === 0 || registrations.some(({ command }) => !isExactProtocolCommand(command, machineInstall.installedExe))) {
    throw new Error("owned current-user protocol fixture is missing its exact command");
  }
}

function userDesktopShortcutPath(userProfile, shortcutName) {
  return join(userProfile, "Desktop", `${shortcutName}.lnk`);
}

function machineShortcutPaths(programData, publicDir, shortcutName) {
  return [
    join(publicDir, "Desktop", `${shortcutName}.lnk`),
    join(programData, "Microsoft", "Windows", "Start Menu", "Programs", `${shortcutName}.lnk`),
  ];
}

function assertOwnedMachineProtocol(machineProtocol, installedExe) {
  if (machineProtocol.length === 0) {
    throw new Error(
      "ave protocol handler is missing from HKLM 32/64-bit registry views",
    );
  }
  for (const registration of machineProtocol) {
    if (registration.rootDefault !== "URL:ave") {
      throw new Error(
        `HKLM ${registration.view}-bit ave protocol root default is invalid`,
      );
    }
    if (
      registration.urlProtocol !== "" ||
      registration.urlProtocolKind !== "String"
    ) {
      throw new Error(
        `HKLM ${registration.view}-bit ave URL Protocol must be an empty REG_SZ`,
      );
    }
    if (!isExactProtocolCommand(registration.command, installedExe)) {
      throw new Error(
        `HKLM ${registration.view}-bit ave command must exactly equal the quoted installed executable plus "%1"`,
      );
    }
    if (!isExactProtocolIcon(registration.defaultIcon, installedExe)) {
      throw new Error(
        `HKLM ${registration.view}-bit ave DefaultIcon must exactly equal the quoted installed executable plus ,0`,
      );
    }
  }
}

async function assertInstalledSurface(machineInstall) {
  const { installDir, installedExe, markerPath, uninstaller } = machineInstall;
  await waitForFile(installedExe, 30_000);
  await waitForFile(uninstaller, 30_000);
  await waitForFile(markerPath, 30_000);
  const marker = statSync(markerPath);
  if (!marker.isFile() || marker.size !== 0) {
    throw new Error(
      `NSIS per-machine marker must be a zero-byte regular file: ${markerPath}`,
    );
  }

  if (existsSync(localAppDataInstallDir())) {
    throw new Error(
      `per-user install residue exists: ${localAppDataInstallDir()}`,
    );
  }

  const hkcuUninstall = await productUninstallEntries("HKCU");
  if (hkcuUninstall.length !== 0) {
    throw new Error(
      `perMachine install wrote HKCU uninstall entries: ${hkcuUninstall.map((entry) => entry.key).join(", ")}`,
    );
  }

  assertOwnedMachineProtocol(await protocolRegistrations("HKLM"), installedExe);
  await assertNoCurrentUserProtocolHandlers("perMachine install");

  const shortcutName = requiredPackageString(
    packageJson.build?.nsis?.shortcutName,
    "build.nsis.shortcutName",
  );
  const programData = process.env.ProgramData;
  const publicDir = process.env.PUBLIC;
  const appData = process.env.APPDATA;
  const userProfile = process.env.USERPROFILE;
  if (!programData || !publicDir || !appData || !userProfile) {
    throw new Error("ProgramData/PUBLIC/APPDATA/USERPROFILE must be set");
  }

  for (const shortcut of machineShortcutPaths(programData, publicDir, shortcutName)) {
    const target = await shortcutTarget(shortcut);
    if (!target || !samePath(target, installedExe)) {
      throw new Error(
        `machine shortcut does not target ${installedExe}: ${shortcut} -> ${target}`,
      );
    }
  }

  const userStartMenuShortcut = join(
    appData,
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    `${shortcutName}.lnk`,
  );
  const userShortcuts = [
    userDesktopShortcutPath(userProfile, shortcutName),
    userStartMenuShortcut,
  ];
  const userResidue = userShortcuts.filter((shortcut) => existsSync(shortcut));
  if (userResidue.length > 0) {
    throw new Error(
      `perMachine install left per-user shortcuts: ${userResidue.join(", ")}`,
    );
  }

  process.stdout.write(
    `[windows-installer-smoke] perMachine install surface verified from HKLM ${machineInstall.entry.view}-bit view: ${installDir}\n`,
  );
  return {
    path: userStartMenuShortcut,
    absentBeforeLaunch: true,
  };
}

async function assertUninstalledSurface(machineInstall) {
  const { installDir, entry, markerPath, registryPath, installMetadataPath } = machineInstall;
  await waitForPathRemoved(installDir, 30_000);
  if (existsSync(markerPath)) {
    throw new Error(`uninstall left NSIS per-machine marker: ${markerPath}`);
  }
  for (const view of REGISTRY_VIEWS) {
    const exactEntry = await registryQuery(
      "HKLM",
      registryPath,
      view,
      "default",
    );
    if (exactEntry.keyExists) {
      throw new Error(
        `uninstall left exact HKLM ${view}-bit key (discovered in ${entry.view}-bit view): ${entry.key}`,
      );
    }
    if ((await queryRegistryDefault("HKLM", installMetadataPath, view)).keyExists) {
      throw new Error(`uninstall left HKLM ${view}-bit NSIS install metadata: ${installMetadataPath}`);
    }
  }
  const machineEntries = await productUninstallEntries("HKLM");
  const userEntries = await productUninstallEntries("HKCU");
  if (machineEntries.length !== 0 || userEntries.length !== 0) {
    throw new Error(
      `uninstall registration residue: HKLM=${machineEntries.length} HKCU=${userEntries.length}`,
    );
  }
  if (existsSync(localAppDataInstallDir())) {
    throw new Error(
      `uninstall left per-user install residue: ${localAppDataInstallDir()}`,
    );
  }
  if (
    (await protocolRegistrations("HKLM")).length !== 0 ||
    (await protocolRegistrations("HKCU")).length !== 0
  ) {
    throw new Error("uninstall left ave protocol handler registry residue");
  }
  const shortcutName = requiredPackageString(
    packageJson.build?.nsis?.shortcutName,
    "build.nsis.shortcutName",
  );
  const {
    ProgramData: programData,
    PUBLIC: publicDir,
    APPDATA: appData,
    USERPROFILE: userProfile,
  } = process.env;
  if (!programData || !publicDir || !appData || !userProfile) {
    throw new Error("ProgramData/PUBLIC/APPDATA/USERPROFILE must be set");
  }
  const shortcutResidue = [
    ...machineShortcutPaths(programData, publicDir, shortcutName),
    userDesktopShortcutPath(userProfile, shortcutName),
    join(
      appData,
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      `${shortcutName}.lnk`,
    ),
  ].filter((shortcut) => existsSync(shortcut));
  if (shortcutResidue.length > 0) {
    throw new Error(
      `uninstall left shortcut residue: ${shortcutResidue.join(", ")}`,
    );
  }

  const toastClsid =
    machineInstall.runtimeShortcutProvenance?.toastClsid ?? null;
  if (toastClsid) {
    const toastResidue = await toastActivatorRegistrations(toastClsid);
    if (toastResidue.length > 0) {
      throw new Error(
        `uninstall left current-user toast CLSID residue: ${toastClsid}`,
      );
    }
  }
}

export function captureOutputChunk(current, chunk) {
  const next = current + chunk.toString("utf8");
  const truncated = next.length > MAX_OUTPUT_CHARS;
  return {
    output: truncated ? next.slice(next.length - MAX_OUTPUT_CHARS) : next,
    truncated,
  };
}

function removeTempDirBestEffort(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    process.stderr.write(
      `[windows-installer-smoke] warning: could not remove temp dir ${dir}: ${err.message}\n`,
    );
  }
}

function terminateProcessTree(child, label) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return "already exited";
  }
  if (!Number.isInteger(child.pid) || child.pid <= 0) {
    throw new Error(`cannot terminate ${label}: child PID is invalid`);
  }

  const reports = [];
  let taskkillRequested = false;
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
    if (!systemRoot) throw new Error("SystemRoot/WINDIR is not set");
    try {
      const killer = spawn(
        join(systemRoot, "System32", "taskkill.exe"),
        ["/PID", String(child.pid), "/T", "/F"],
        { stdio: "ignore", windowsHide: true },
      );
      killer.on("error", (error) => {
        process.stderr.write(
          `[windows-installer-smoke] warning: taskkill failed for ${label} pid ${child.pid}: ${error.message}\n`,
        );
      });
      killer.unref?.();
      reports.push("taskkill /T /F requested");
      taskkillRequested = true;
    } catch (error) {
      reports.push(`taskkill spawn failed: ${error.message}`);
    }
  }
  if (!taskkillRequested && child.kill("SIGKILL")) {
    reports.push("direct SIGKILL requested");
  }
  return reports.join("; ") || "termination request was rejected";
}

async function runProcess(
  command,
  args,
  {
    timeoutMs, cwd, argv0, env = process.env, input, allowNonZero = false,
    windowsVerbatimArguments = false, onStdout, processState,
  } = {},
) {
  process.stdout.write(
    `[windows-installer-smoke] $ ${command} ${args.join(" ")}\n`,
  );
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`invalid process timeout for ${command}: ${timeoutMs}`);
  }
  timeoutMs = hostedOperationTimeout(timeoutMs);

  return await new Promise((resolvePromise, reject) => {
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    let terminationReport = "not requested";
    let graceTimer = null;
    let drainTimer = null;
    const child = spawn(command, args, {
      cwd,
      argv0,
      env,
      windowsVerbatimArguments,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    child.once("spawn", () => {
      if (processState) processState.started = true;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        terminationReport = terminateProcessTree(
          child,
          `${command} ${args.join(" ")}`,
        );
      } catch (error) {
        terminationReport = `termination failed: ${error.message}`;
      }
      graceTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new Error(
            `process timed out after ${timeoutMs}ms and did not exit within the 5s termination grace (pid=${child.pid}; ${terminationReport})\n${stdout + stderr}`,
          ),
        );
      }, 5_000);
    }, timeoutMs);

    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer !== null) clearTimeout(graceTimer);
      if (drainTimer !== null) clearTimeout(drainTimer);
      callback(value);
    };

    child.stdout?.on("data", (chunk) => {
      onStdout?.(chunk);
      const captured = captureOutputChunk(stdout, chunk);
      stdout = captured.output;
      stdoutTruncated ||= captured.truncated;
    });
    child.stderr?.on("data", (chunk) => {
      const captured = captureOutputChunk(stderr, chunk);
      stderr = captured.output;
      stderrTruncated ||= captured.truncated;
    });
    child.on("error", (error) => {
      if (timedOut) {
        settle(
          reject,
          new Error(
            `process timed out after ${timeoutMs}ms (pid=${child.pid}; ${terminationReport}): ${error.message}\n${stdout + stderr}`,
          ),
        );
      } else {
        settle(reject, error);
      }
    });
    child.on("exit", (code, signal) => {
      if (processState) {
        processState.exited = true;
        processState.exitedNormally = !timedOut && signal === null && Number.isInteger(code);
      }
      if (timedOut) return;
      // After a confirmed exit, close only drains output under its own bound; never a timeout.
      clearTimeout(timer);
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code, signal);
      }, 5_000);
    });
    const finish = (code, signal) => {
      const output = stdout + stderr;
      if (timedOut) {
        settle(
          reject,
          new Error(
            `process timed out after ${timeoutMs}ms (pid=${child.pid}; ${terminationReport})\n${output}`,
          ),
        );
        return;
      }
      const result = {
        code,
        signal,
        stdout,
        stderr,
        output,
        stdoutTruncated,
        stderrTruncated,
      };
      if (code === 0 || allowNonZero) {
        settle(resolvePromise, result);
        return;
      }
      settle(
        reject,
        new Error(
          `process exited with code=${code} signal=${signal ?? "none"}\n${output}`,
        ),
      );
    };
    child.on("close", finish);

    if (input !== undefined) child.stdin?.end(input);
  });
}

async function waitForFile(file, timeoutMs) {
  timeoutMs = hostedOperationTimeout(timeoutMs);
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (existsSync(file) && statSync(file).isFile()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  throw new Error(`timed out waiting for file: ${file}`);
}

async function waitForFileRemoved(file, timeoutMs) {
  timeoutMs = hostedOperationTimeout(timeoutMs);
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (!existsSync(file)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  throw new Error(`timed out waiting for file removal: ${file}`);
}

async function waitForPathRemoved(file, timeoutMs) {
  timeoutMs = hostedOperationTimeout(timeoutMs);
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (!existsSync(file)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  throw new Error(`timed out waiting for path removal: ${file}`);
}

function userDataTargets() {
  const { USERPROFILE, APPDATA, LOCALAPPDATA } = process.env;
  if (!USERPROFILE) throw new Error("USERPROFILE is not set");
  if (!APPDATA) throw new Error("APPDATA is not set");
  if (!LOCALAPPDATA) throw new Error("LOCALAPPDATA is not set");
  const appNames = [
    requiredPackageString(packageJson.build?.productName, "build.productName"),
    requiredPackageString(packageJson.name, "name"),
  ];
  const candidates = [
    join(USERPROFILE, ".ave"),
    ...appNames.flatMap((name) => [
      join(APPDATA, name),
      join(LOCALAPPDATA, name),
    ]),
  ];
  const unique = new Map();
  for (const target of candidates) {
    unique.set(normalizeComparablePath(target), target);
  }
  return [...unique.values()];
}

function snapshotUserData() {
  return userDataTargets().map((target) => {
    if (!lstatSync(target).isDirectory()) throw new Error(`expected a user-data directory: ${target}`);
    const entries = readdirSync(target, { recursive: true, withFileTypes: true }).map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const name = relative(target, path);
      if (entry.isDirectory()) return { name };
      if (!entry.isFile()) throw new Error(`expected a regular user-data file: ${path}`);
      const data = readFileSync(path);
      return { name, size: data.length, hash: createHash("sha256").update(data).digest("hex") };
    });
    entries.sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name));
    return { target, entries };
  });
}

function userDataSentinel(target) {
  return join(target, USER_DATA_SENTINEL_NAME);
}

function hasExpectedUserDataSentinel(target) {
  const sentinel = userDataSentinel(target);
  return (
    existsSync(sentinel) &&
    readFileSync(sentinel, "utf8") === USER_DATA_SENTINEL_CONTENT
  );
}

function assertNoExistingUserDataTargets() {
  const existing = userDataTargets().filter((target) => existsSync(target));
  if (existing.length > 0) {
    throw new Error(
      [
        "installer smoke requires clean Ave user-data paths:",
        ...existing.map((target) => `- ${target}`),
        "Run this smoke only in a disposable Windows runner or VM.",
      ].join("\n"),
    );
  }
}

function cleanupSmokeUserDataBestEffort() {
  for (const target of userDataTargets()) {
    if (hasExpectedUserDataSentinel(target)) removeTempDirBestEffort(target);
  }
}

function createUserDataSentinels(targets = userDataTargets()) {
  for (const target of targets) {
    mkdirSync(target, { recursive: true });
    writeFileSync(userDataSentinel(target), USER_DATA_SENTINEL_CONTENT, "utf8");
  }
}

function assertUserDataTargetsExist(targets = userDataTargets()) {
  const changed = targets.filter(
    (target) => !hasExpectedUserDataSentinel(target),
  );
  if (changed.length > 0) {
    throw new Error(
      `uninstall removed or modified preserved user data: ${changed.join(", ")}`,
    );
  }
}

async function stopChildProcess(child, label) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolvePromise, reject) => {
    let settled = false;
    let terminationReport;
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      settle(
        reject,
        new Error(
          `timed out stopping ${label} pid ${child.pid} (${terminationReport})`,
        ),
      );
    }, 10_000);
    child.once("error", (error) => {
      settle(reject, error);
    });
    child.once("exit", () => {
      settle(resolvePromise);
    });
    terminationReport = terminateProcessTree(child, label);
  });
}

async function startInstalledApp(executable, timeoutMs, hostedProfile) {
  if (hostedOperationTimeout(timeoutMs) < timeoutMs) {
    throw new Error("hosted installer smoke has insufficient time for the app readiness window");
  }
  const userDataDir = hostedProfile?.userData ?? mkdtempSync(join(tmpdir(), "ave-nsis-smoke-user-data-"));
  const homeDir = hostedProfile?.home ?? (process.env.AVE_HOME || join(process.env.USERPROFILE, ".ave"));
  const cleanupUserData = () => {
    if (!hostedProfile) removeTempDirBestEffort(userDataDir);
  };
  const offerPath = process.env.AVE_PUBLISHED_UPDATER_OFFER;
  if (offerPath && !hostedProfile) throw new Error("Updater observation requires a fresh hosted profile");
  // A run without a profile of its own uses the home of the account, whose settings are not this script's to write.
  seedRehearsalSettings(userDataDir, hostedProfile || process.env.AVE_HOME ? homeDir : undefined, { autoCheckEnabled: Boolean(offerPath) });
  if (process.env.AVE_RELEASE_REHEARSAL === "1") {
    await verifyRehearsalAppVersion(join(dirname(executable), "resources", "app.asar"), process.env.AVE_REHEARSAL_VERSION);
  }
  const updateConfig = join(dirname(executable), "resources", "app-update.yml");
  const feedConfig = offerPath && existsSync(updateConfig) ? readFileSync(updateConfig, "utf8") : undefined;
  const logSnapshot = snapshotProductionLogs(homeDir);
  const env = prepareElectronLaunchEnv({
    ...process.env,
    ...(hostedProfile && { AVE_HOME: homeDir }),
    ELECTRON_ENABLE_LOGGING: "1",
    AVE_DEV_CONSOLE: "0",
    AVE_USER_DATA_DIR: userDataDir,
  });
  if (process.env.AVE_RELEASE_REHEARSAL === "1") {
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    delete env.GITHUB_RUNTIME_TOKEN;
  }

  const args = prepareElectronLaunchArgs([], env, {
    profileName: "Ave",
    platform: "win32",
  });

  try {
    return await new Promise((resolvePromise, reject) => {
      let output = "";
      const launchedAt = Date.now();
      process.stdout.write(`[windows-installer-smoke] installed app boot start: ${launchedAt}\n`);
      const child = spawn(executable, [...new Set(args)], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const timer = setTimeout(async () => {
        const timedOutAt = Date.now();
        cleanupListeners();
        try {
          const productionLog = readProductionLogsSince(homeDir, logSnapshot);
          if (offerPath) {
            writeFileSync(offerPath, JSON.stringify({
              ...updaterObservation(productionLog, process.env.AVE_PUBLISHED_EXPECTED_OFFER), feedConfig,
            }));
          }
          process.stdout.write(`[windows-installer-smoke] installed app output:\n${output}\nproduction log tail:\n${productionLog.slice(-8_000)}\n`);
          const readyAt = bootReadinessTimestamp(productionLog);
          process.stdout.write(`[windows-installer-smoke] startup timing: ${JSON.stringify({ launchedAt, readyAt, drawnAt: interfaceDrawnTimestamp(productionLog), durationMs: readyAt === null ? null : readyAt - launchedAt, budgetMs: timeoutMs })}\n`);
          if (hostedProfile && !reachedBootReadiness(productionLog)) {
            const pending = await describeBootTimeout({
              logText: productionLog, timedOutAt, rootPid: child.pid,
              listProcesses: () => listWindowsProcesses(BOOT_TIMEOUT_LISTING_MS),
            });
            process.stdout.write(`[windows-installer-smoke] boot time-out: ${pending}\n`);
            throw new Error(`installed app did not report boot readiness within ${timeoutMs}ms`);
          }
          if (hostedProfile) process.stdout.write("[windows-installer-smoke] installed app boot readiness confirmed\n");
          // A published app can predate the "main interface drawn" record.
          const undrawn = hostedProfile && !process.env.PUBLISHED_VERSION ? undrawnInterfaceFailure(productionLog) : null;
          if (undrawn) throw new Error(`installed app is ready but ${undrawn}`);
        } catch (error) {
          try {
            await stopChildProcess(child, "installed app");
          } catch (stopError) {
            reject(new AggregateError([error, stopError], "installed app validation and termination failed"));
            return;
          }
          reject(error);
          return;
        }
        process.stdout.write(
          `[windows-installer-smoke] app stayed up for ${timeoutMs}ms; launch smoke passed\n`,
        );
        resolvePromise({
          child,
          async stop() {
            try {
              await stopChildProcess(child, "installed app");
            } finally {
              cleanupUserData();
            }
          },
        });
      }, timeoutMs);

      const cleanupListeners = () => {
        clearTimeout(timer);
        child.stdout?.removeAllListeners("data");
        child.stderr?.removeAllListeners("data");
        child.removeAllListeners("error");
        child.removeAllListeners("exit");
      };

      child.stdout?.on("data", (chunk) => {
        output = captureOutputChunk(output, chunk).output;
      });
      child.stderr?.on("data", (chunk) => {
        output = captureOutputChunk(output, chunk).output;
      });
      child.on("error", (error) => {
        cleanupListeners();
        cleanupUserData();
        reject(error);
      });
      child.on("exit", (code, signal) => {
        cleanupListeners();
        cleanupUserData();
        reject(
          new Error(
            `installed app exited early with code=${code} signal=${signal ?? "none"}\n${output}`,
          ),
        );
      });
    });
  } catch (err) {
    cleanupUserData();
    throw err;
  }
}

async function assertCleanInstallSurface() {
  const machineEntries = await productUninstallEntries("HKLM");
  const userEntries = await productUninstallEntries("HKCU");
  const machineProtocol = await protocolRegistrations("HKLM");
  const userProtocol = await protocolRegistrations("HKCU");
  const programFilesResidue = programFilesInstallCandidates().filter((target) =>
    existsSync(target),
  );
  if (
    machineEntries.length !== 0 ||
    userEntries.length !== 0 ||
    machineProtocol.length !== 0 ||
    userProtocol.length !== 0 ||
    existsSync(localAppDataInstallDir()) ||
    programFilesResidue.length !== 0
  ) {
    throw new Error(
      `installer smoke requires a clean install surface: HKLM=${machineEntries.length} HKCU=${userEntries.length} protocol(HKLM/HKCU)=${machineProtocol.length}/${userProtocol.length} LocalAppData=${existsSync(localAppDataInstallDir())} ProgramFiles=${programFilesResidue.join(", ") || "absent"}`,
    );
  }
}

async function waitForMachineInstall(timeoutMs) {
  timeoutMs = hostedOperationTimeout(timeoutMs);
  const startedAt = Date.now();
  let lastCount = 0;
  while (Date.now() - startedAt < timeoutMs) {
    const entries = await productUninstallEntries("HKLM");
    lastCount = entries.length;
    if (entries.length === 1) return resolveMachineInstall(entries);
    if (entries.length > 1) return resolveMachineInstall(entries);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  throw new Error(
    `timed out waiting for the HKLM uninstall entry in 32/64-bit views (last count ${lastCount})`,
  );
}

export async function waitForExactUninstallRegistrationRemoved(
  machineInstall,
  timeoutMs = 30_000,
  {
    queryRegistry = registryQuery,
    now = Date.now,
    delay = (delayMs) =>
      new Promise((resolvePromise) => setTimeout(resolvePromise, delayMs)),
  } = {},
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("uninstall registration wait timeout must be positive");
  }
  timeoutMs = hostedOperationTimeout(timeoutMs);
  const startedAt = now();
  let remainingViews = [];
  while (now() - startedAt < timeoutMs) {
    const registrations = await Promise.all(
      REGISTRY_VIEWS.map(async (view) => ({
        view,
        registration: await queryRegistry(
          "HKLM",
          machineInstall.registryPath,
          view,
          "default",
        ),
      })),
    );
    for (const { view, registration } of registrations) {
      if (typeof registration?.keyExists !== "boolean") {
        throw new Error(
          `invalid exact HKLM uninstall registration query contract for ${view}-bit view`,
        );
      }
    }
    remainingViews = registrations
      .filter(({ registration }) => registration.keyExists)
      .map(({ view }) => view);
    if (remainingViews.length === 0) return;
    await delay(500);
  }
  throw new Error(
    `timed out waiting for exact HKLM uninstall registration removal at ${machineInstall.registryPath}; key survived in registry views: ${remainingViews.join(", ") || "unknown"} (discovered ${machineInstall.entry.view}-bit key ${machineInstall.entry.key})`,
  );
}

async function installAndDiscover(installer, timeoutMs, hosted) {
  const extraction = hosted ? observeHostedHelperExtraction(HOSTED_GIT_EXTRACTION, timeoutMs) : null;
  try {
    await runProcess(installer, ["/S", "/allusers"], { timeoutMs });
  } finally {
    extraction?.close();
  }
  if (extraction) await extraction.verify();
  const machineInstall = await waitForMachineInstall(30_000);
  machineInstall.runtimeShortcutProvenance =
    await assertInstalledSurface(machineInstall);
  machineInstall.installerPath = installer;
  machineInstall.arch = resolveNotificationRecoveryArch({
    installDir: machineInstall.installDir,
    installerPath: installer,
  });
  return machineInstall;
}

const HOSTED_GIT_EXTRACTION = { label: "Git", script: "install-windows-git.ps1", exe: "ave-git-arch.exe" };
const HOSTED_NOTIFICATION_EXTRACTION = {
  label: "notification cleanup", script: "uninstall-windows-notification-artifacts.ps1", exe: "ave-notification-cleanup.exe",
};

/**
 * 0.17.0 is the first release with ave-git-arch.exe, ave-owner-claim.exe and ave-notification-cleanup.exe. Only the run that
 * installs the previously published client may meet an older package; startInstalledApp checks that version in its app.asar.
 */
export function packagePredatesNativeHelpers(env = process.env) {
  if (!env.AVE_PUBLISHED_UPDATER_OFFER) return false;
  const version = /^(\d+)\.(\d+)\.\d+$/u.exec(env.AVE_REHEARSAL_VERSION ?? "");
  if (!version) throw new Error(`Unreadable prior client version: ${env.AVE_REHEARSAL_VERSION}`);
  return Number(version[1]) === 0 && Number(version[2]) < 17;
}

/** A package with the helper must extract it, and one from before the helper must not. */
export function assertHelperExtraction(label, observed, env = process.env) {
  const predates = packagePredatesNativeHelpers(env);
  if (!observed && !predates) throw new Error(`NSIS ${label} helper extraction was not observed`);
  if (observed && predates) throw new Error(`NSIS ${label} helper was extracted by a release that has none`);
  if (predates) process.stdout.write(`[windows-installer-smoke] ${env.AVE_REHEARSAL_VERSION} has no ${label} helper, and none was extracted\n`);
}

function isHostedRunner() {
  return process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
}

let cachedSmokeUserSid;
function resolveExpectedInstallingUserSid() {
  if (process.env.AVE_WINDOWS_SMOKE_OWNER_SID !== undefined) {
    return process.env.AVE_WINDOWS_SMOKE_OWNER_SID;
  }
  if (cachedSmokeUserSid === undefined) {
    const sid = execFileSync(
      powershellExecutable(),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value"],
      { encoding: "utf8", windowsHide: true, env: windowsPowerShellEnv() },
    ).trim();
    if (!/^S-1-\d+(?:-\d+)+$/u.test(sid)) {
      throw new Error(`could not resolve smoke process user SID: ${sid}`);
    }
    cachedSmokeUserSid = sid;
  }
  return cachedSmokeUserSid;
}

// Watches one NSIS launch for its $PLUGINSDIR helper pair: the protected-ACL
// probe runs while the pair exists, and both files must be gone after exit.
// Refusal texts thrown by assert-windows-nsis-install-acl.ps1 -ExtractionDirectory.
const EXTRACTION_ROUTE_MISMATCH = /NSIS extraction route token mismatch/u;
const EXTRACTION_IDENTITY_MISMATCH = /NSIS extraction probing user SID mismatch/u;
const EXTRACTION_ACL_REFUSAL = /NSIS extraction (?:path|DACL)|Unsupported NSIS extraction DACL entry|Protected path|Unsupported protected DACL/u;

function quoteWindowsArg(arg) {
  return /[\s"]/u.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg;
}

async function runFilteredExtractionProbe(scriptPath, directory, expectedInstallingUserSid, timeoutMs) {
  const ownerDirectory = process.env.AVE_WINDOWS_SMOKE_OWNER_DIRECTORY;
  if (!ownerDirectory) {
    throw new Error("The filtered owner launcher is not available for extraction ACL probing");
  }
  const deadlineUnixMs = Date.now() + hostedOperationTimeout(timeoutMs);
  const requestPath = join(ownerDirectory, `${randomUUID()}.probe.json`);
  const responsePath = `${requestPath}.response`;
  const args = [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath,
    "-ExtractionDirectory", directory,
    "-ExpectedInstallingUserSid", expectedInstallingUserSid,
    "-ExpectedRoute", "filtered",
  ];
  process.stdout.write(`[windows-installer-smoke] filtered probe: ${powershellExecutable()} ${args.join(" ")}\n`);
  writeFileSync(`${requestPath}.tmp`, JSON.stringify({
    filePath: powershellExecutable(),
    arguments: args.map(quoteWindowsArg).join(" "),
    workingDirectory: tmpdir(),
    deadlineUnixMs,
    userSid: expectedInstallingUserSid,
  }), "utf8");
  renameSync(`${requestPath}.tmp`, requestPath);
  try {
    while (!existsSync(responsePath)) {
      if (Date.now() >= deadlineUnixMs) {
        throw new Error("filtered extraction ACL probe exceeded its timeout");
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
    const report = JSON.parse(readFileSync(responsePath, "utf8").replace(/^\uFEFF/u, ""));
    if (report.stdout) process.stdout.write(report.stdout);
    if (report.error || report.exitCode !== 0) {
      const detail = [report.stdout, report.stderr, report.error].filter(Boolean).join("\n");
      throw new Error(`process exited with code=${report.exitCode ?? "null"} signal=none\n${detail}`);
    }
  } finally {
    for (const file of [`${requestPath}.tmp`, requestPath, responsePath]) {
      rmSync(file, { force: true });
    }
  }
}

function observeHostedHelperExtraction({ label, script, exe }, timeoutMs, { filtered = false } = {}) {
  const expectedInstallingUserSid = resolveExpectedInstallingUserSid();
  const route = filtered ? "filtered" : "elevated";
  const aclSource = fileURLToPath(new URL("./lib/assert-windows-nsis-install-acl.ps1", import.meta.url));
  const stagedRoot = process.env.AVE_WINDOWS_SMOKE_OWNER_DIRECTORY || tmpdir();
  const stagedAclDir = filtered ? mkdtempSync(join(stagedRoot, "ave-acl-probe-")) : null;
  const aclScript = stagedAclDir ? join(stagedAclDir, "assert-windows-nsis-install-acl.ps1") : aclSource;
  if (stagedAclDir) copyFileSync(aclSource, aclScript);
  const observedHelpers = new Set();
  const roots = new Set([tmpdir(), join(process.env.SystemRoot ?? "C:\\Windows", "Temp")]);
  const probes = new Map();
  const watchers = [];
  const errors = [];
  process.stdout.write(`[windows-installer-smoke] watching ${label} extraction (${route}) under ${JSON.stringify([...roots])}\n`);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const watcher = watch(root, { recursive: true }, (_event, name) => {
      if (!name) return;
      const file = basename(name).toLowerCase();
      if (file !== script && file !== exe) return;
      const directory = dirname(join(root, name));
      if (dirname(directory).toLowerCase() !== root.toLowerCase()) return;
      if (file === exe && existsSync(join(directory, exe))) observedHelpers.add(directory);
      if (file !== script || probes.has(directory) || !existsSync(join(directory, script))) return;
      const probe = filtered
        ? runFilteredExtractionProbe(aclScript, directory, expectedInstallingUserSid, timeoutMs)
        : runProcess(powershellExecutable(), [
          "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
          aclScript,
          "-ExtractionDirectory", directory,
          "-ExpectedInstallingUserSid", expectedInstallingUserSid,
          "-ExpectedRoute", "elevated",
        ], { timeoutMs, env: windowsPowerShellEnv(), onStdout: chunk => process.stdout.write(chunk) });
      probes.set(directory, probe.then(() => null, error => error));
    });
    watcher.on("error", error => errors.push(error));
    watchers.push(watcher);
  }
  return {
    close() {
      for (const watcher of watchers) watcher.close();
      if (stagedAclDir) {
        void Promise.allSettled(probes.values()).finally(() => rmSync(stagedAclDir, { recursive: true, force: true }));
      }
    },
    async verify() {
      try {
        if (errors.length) throw new AggregateError(errors, `Could not observe NSIS ${label} extraction`);
        if (probes.size !== 1) throw new Error(`Expected one observed NSIS ${label} extraction directory, found ${probes.size}`);
        for (const [directory, probe] of probes) {
          const error = await probe;
          if (error && EXTRACTION_ROUTE_MISMATCH.test(String(error.message))) {
            throw new Error(`NSIS ${label} extraction route token mismatch: ${directory}: ${error.message}`, { cause: error });
          }
          if (error && EXTRACTION_IDENTITY_MISMATCH.test(String(error.message))) {
            throw new Error(`NSIS ${label} extraction installing-user identity mismatch: ${directory}: ${error.message}`, { cause: error });
          }
          if (error && EXTRACTION_ACL_REFUSAL.test(String(error.message))) {
            throw new Error(`NSIS ${label} extraction ACL refused: ${directory}: ${error.message}`, { cause: error });
          }
          if (error) {
            throw new Error(`NSIS ${label} extraction capture incomplete: the ACL probe of ${directory} did not complete: ${error.message}`, { cause: error });
          }
          assertHelperExtraction(label, observedHelpers.has(directory));
          for (const file of [script, exe]) {
            if (existsSync(join(directory, file))) throw new Error(`NSIS ${label} extraction left ${file} in ${directory}`);
          }
        }
        process.stdout.write(`[windows-installer-smoke] verified extracted ${label} helper cleanup after exit\n`);
      } finally {
        if (stagedAclDir) rmSync(stagedAclDir, { recursive: true, force: true });
      }
    },
  };
}

export function assertHostedGitPlacement({ installDir }, env = process.env) {
  // build/installer.nsh leaves the script's exit code and message here when Git was not placed.
  const failure = join(installDir, "git-install-failure.txt");
  if (existsSync(failure)) throw new Error(`Setup did not install Git: ${readFileSync(failure, "utf8").trim()}`);
  const prefix = process.arch === "arm64" ? "clangarm64" : "ucrt64";
  const gitDir = join(installDir, "git");
  // Match the pinned archive layout checked by build/install-windows-git.ps1.
  for (const name of [
    "cmd/git.exe",
    join(prefix, "bin", "git-remote-https.exe"),
  ]) {
    const file = join(gitDir, name);
    const info = lstatSync(file);
    if (!info.isFile() || info.size === 0) throw new Error(`Invalid installed Git file: ${file}`);
  }
  const gitCoreDir = join(gitDir, prefix, "libexec", "git-core");
  if (!lstatSync(gitCoreDir).isDirectory()) throw new Error(`Invalid installed Git directory: ${gitCoreDir}`);
  const residue = readdirSync(installDir).filter(name =>
    name === "git.partial" || /^MinGit-.*\.zip$/iu.test(name));
  if (residue.length) throw new Error(`Git staging residue: ${residue.join(", ")}`);
  const resources = join(installDir, "resources", "windows-path-kind", process.arch);
  const helpers = readdirSync(resources).sort();
  const expected = packagePredatesNativeHelpers(env) ? ["ave-path-kind.exe"] : ["ave-owner-claim.exe", "ave-path-kind.exe"];
  // Older published clients did not carry the in-process path reader.
  if (expected.length === 2 && !(env.AVE_PUBLISHED_UPDATER_OFFER && /^0\.17\.[0-3]$/u.test(env.AVE_REHEARSAL_VERSION))) {
    expected.push("ave_path_facts.dll");
  }
  deepStrictEqual(helpers, expected);
  process.stdout.write("[windows-installer-smoke] verified MinGit layout and cleanup\n");
}

async function assertHostedInstallAcl(machineInstall) {
  await runProcess(powershellExecutable(), [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
    fileURLToPath(new URL("./lib/assert-windows-nsis-install-acl.ps1", import.meta.url)),
    "-InstallDirectory", machineInstall.installDir,
    "-Uninstaller", machineInstall.uninstaller,
    "-Architecture", process.arch,
  ], { timeoutMs: 30_000, env: windowsPowerShellEnv(), onStdout: chunk => process.stdout.write(chunk) });
}

async function uninstallAndVerify(
  machineInstall,
  keepAppData,
  timeoutMs,
  foreignProtocolFixture,
  gui,
  deleteAppData,
  launchUninstaller,
) {
  const args = ["/S", "/allusers", ...(keepAppData ? ["/KEEP_APP_DATA"] : [])];
  if (deleteAppData) args.push("--delete-app-data");
  if (launchUninstaller) {
    await launchUninstaller(0);
  } else if (gui) {
    await runLimitedUninstaller(machineInstall, args.filter((arg) => arg !== "/S"), timeoutMs, true);
  } else {
    await runLimitedUninstaller(machineInstall, args, timeoutMs);
  }
  await waitForExactUninstallRegistrationRemoved(machineInstall, timeoutMs);
  await waitForFileRemoved(machineInstall.installedExe, timeoutMs);
  await assertRuntimeNotificationArtifactsRemoved(machineInstall);
  if (foreignProtocolFixture) {
    await assertForeignProtocolFixturePreserved(foreignProtocolFixture);
    await cleanupForeignProtocolFixture(foreignProtocolFixture);
  }
  await assertUninstalledSurface(machineInstall);
  process.stdout.write(
    `[windows-installer-smoke] ${gui ? "GUI" : keepAppData ? "SILENT_KEEP_APP_DATA" : "SILENT"} genuine uninstall pass completed\n`,
  );
}

export function assertLimitedUninstallResult(result, expectedExit = 0) {
  if (
    result?.administrator !== false ||
    result?.mediumIntegrity !== true ||
    typeof result?.userSid !== "string" ||
    !result.userSid.startsWith("S-1-5-") ||
    result?.exitCode !== expectedExit
  ) {
    throw new Error(`limited uninstall did not complete successfully: ${JSON.stringify(result)}`);
  }
}

async function observeUninstallDialogs({ executable, ownerSid, timeoutMs, launch }) {
  return await observeUninstallDialogsWith({
    executable,
    ownerSid,
    timeoutMs,
    launch,
    runObserver: runProcess,
  });
}

function requireUninstallerExit(result, expectedExit, label) {
  if (result.signal !== null || result.code !== expectedExit) {
    throw new Error(`${label}: expected exit ${expectedExit}, got code=${result.code} signal=${result.signal}\n${result.output}`);
  }
}

async function runCopiedUninstaller(machineInstall, args, timeoutMs, { observeExtraction = true, ...options } = {}) {
  const extraction = observeExtraction && isHostedRunner()
    ? observeHostedHelperExtraction(HOSTED_NOTIFICATION_EXTRACTION, timeoutMs, { filtered: Boolean(options.filtered) })
    : null;
  try {
    await runObservedCopiedUninstaller(machineInstall, args, timeoutMs, options);
  } finally {
    extraction?.close();
  }
  await extraction?.verify();
}

async function runObservedCopiedUninstaller(
  machineInstall, args, timeoutMs, { filtered, gui, expectedExit = 0, lifecycle, workerDirectory } = {},
) {
  const processState = {};
  let workerExited = false;
  const reportRoot = workerDirectory ?? mkdtempSync(join(tmpdir(), "ave-uninstall-worker-"));
  try {
    // A copy with final unquoted _?= runs the result-bearing worker directly.
    const worker = join(reportRoot, basename(machineInstall.uninstaller));
    copyFileSync(machineInstall.uninstaller, worker);
    const workerArgs = [...args, `_?=${machineInstall.installDir}`];
    if (!filtered) {
      const rehearsal = process.env.AVE_RELEASE_REHEARSAL === "1";
      if (rehearsal) await reportRehearsalUninstall("uninstall-before");
      let result;
      try {
        result = await runProcess(worker, workerArgs, {
          cwd: reportRoot, argv0: `"${worker}"`, timeoutMs, allowNonZero: true,
          windowsVerbatimArguments: true, processState,
        });
      } finally {
        if (rehearsal) {
          process.stdout.write(`[windows-installer-smoke] ${new Date().toISOString()} uninstall worker result: ${JSON.stringify({ code: result?.code, signal: result?.signal, ...processState })}\n`);
          await reportRehearsalUninstall("uninstall-after");
        }
      }
      workerExited = processState.exitedNormally;
      requireUninstallerExit(result, expectedExit, "elevated owner uninstall");
      return;
    }

    const launcher = join(reportRoot, "limited.ps1");
    copyFileSync(fileURLToPath(new URL("./lib/run-limited-windows-process.ps1", import.meta.url)), launcher);
    process.stdout.write(`[windows-installer-smoke] uninstall arguments: ${JSON.stringify(args)}\n`);
    const parent = await runPowerShellJson(buildPowerShellScript([
      "$identity = [Security.Principal.WindowsIdentity]::GetCurrent()",
      "$principal = New-Object Security.Principal.WindowsPrincipal($identity)",
      "@{ elevatedParent = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); consentEnabled = [bool](Get-ItemPropertyValue 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System' EnableLUA) } | ConvertTo-Json -Compress",
    ]));
    if (parent?.elevatedParent !== true) throw new Error("limited uninstall smoke requires an elevated parent");
    process.stdout.write(`[windows-installer-smoke] parent token: ${JSON.stringify(parent)}; launching a medium-integrity non-admin outer uninstaller\n`);
    const launch = async (deadlineUnixMs) => {
      const reportPath = join(reportRoot, `result-${randomUUID()}.json`);
      let result;
      let report;
      let launchError;
      try {
        result = await runProcess(
          powershellExecutable(),
          [
            "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
            "-File", launcher,
            "-FilePath", worker,
            "-ArgumentsBase64", Buffer.from(JSON.stringify(workerArgs)).toString("base64"),
            "-WorkingDirectory", tmpdir(),
            "-ReportPath", reportPath,
            "-DeadlineUnixMs", String(deadlineUnixMs),
          ],
          { timeoutMs, env: windowsPowerShellEnv(), allowNonZero: Boolean(lifecycle), processState },
        );
        report = parseJsonProcessResult(result, "limited uninstall");
      } catch (error) {
        launchError = error;
        try {
          report = JSON.parse(readFileSync(reportPath, "utf8").replace(/^\uFEFF/, ""));
        } catch {
          throw error;
        }
      }
      if (report?.userSid !== process.env.AVE_WINDOWS_SMOKE_OWNER_SID) {
        throw new Error("filtered uninstall reported a different owner");
      }
      if (report?.error || !Number.isInteger(report?.exitCode)) {
        throw new Error("filtered uninstall did not report a worker exit");
      }
      assertLimitedUninstallResult(report, report.exitCode);
      workerExited = launchError !== undefined || processState.exitedNormally;
      if (!result || result.stderrTruncated) throw launchError;
      assertLimitedUninstallResult(report, result.code);
      requireUninstallerExit(result, expectedExit, "filtered owner uninstall");
      return report;
    };
    if (gui && workerArgs.includes("/S")) throw new Error("GUI uninstall was given /S");
    const { result: report, report: dialogs } = await observeUninstallDialogs({
      executable: worker, ownerSid: process.env.AVE_WINDOWS_SMOKE_OWNER_SID, timeoutMs, launch,
    });
    process.stdout.write(`[windows-installer-smoke] limited uninstall: ${JSON.stringify(report)}\n`);
    const dataState = userDataTargets().map(target => ({ target, present: hasExpectedUserDataSentinel(target) }));
    process.stdout.write(`[windows-installer-smoke] ${gui ? "GUI" : "SILENT"}: ${JSON.stringify({ ...dialogs, dataState })}\n`);
    assertUserDataTargetsExist();
    assertUninstallDialogReport(dialogs, { gui: gui === true });
  } finally {
    if (lifecycle) lifecycle.mayBeRunning = processState.started === true && !workerExited;
    if (!workerDirectory) removeTempDirBestEffort(reportRoot);
  }
}

function runLimitedUninstaller(machineInstall, args, timeoutMs, gui) {
  return runCopiedUninstaller(machineInstall, args, timeoutMs, { filtered: true, gui });
}

async function cleanupFailedInstallerPass(state, timeoutMs) {
  const notes = [];
  const failures = [];
  const step = async (label, action) => {
    try {
      await action();
      notes.push(`${label}: ok`);
    } catch (error) {
      failures.push(`${label}: ${error.message}`);
    }
  };

  if (state.runningApp) {
    await step("stop installed app process tree", async () => {
      await state.runningApp.stop();
      state.runningApp = null;
    });
  }

  if (!state.machineInstall) {
    await step("discover partial machine install", async () => {
      const entries = await productUninstallEntries("HKLM");
      if (entries.length > 0) {
        state.machineInstall = resolveMachineInstall(entries);
        state.machineInstall.installerPath = state.installer;
        notes.push(`discovered ${state.machineInstall.installDir} for cleanup`);
      }
    });
  }

  if (state.machineInstall?.runtimeShortcutProvenance?.absentBeforeLaunch) {
    await step("exact-owner notification artifact failure cleanup", async () => {
      await cleanupOwnedRuntimeNotificationArtifacts(state.machineInstall);
    });
  }

  if (state.machineInstall && existsSync(state.machineInstall.uninstaller)) {
    await step(
      "genuine uninstaller process exit",
      async () => {
        const args = [
          "/S",
          "/allusers",
          ...(state.keepAppData ? ["/KEEP_APP_DATA"] : []),
        ];
        // Failure cleanup proves process exit only; extraction is verified on the passing routes.
        await runCopiedUninstaller(state.machineInstall, args, timeoutMs, { observeExtraction: false });
      },
    );
  } else {
    notes.push(
      "genuine uninstaller process exit: skipped (no runnable uninstaller discovered)",
    );
  }

  if (state.foreignProtocolFixture) {
    await step("foreign protocol fixture cleanup", async () => {
      await cleanupForeignProtocolFixture(state.foreignProtocolFixture);
      state.foreignProtocolFixture = null;
    });
  }

  await step("machine install surface absent", async () => {
    if (state.machineInstall) {
      await assertUninstalledSurface(state.machineInstall);
    } else {
      await assertCleanInstallSurface();
    }
  });

  await step("user-data sentinel content preserved", async () => {
    assertUserDataTargetsExist();
  });

  return [
    ...notes.map((note) => `- ${note}`),
    ...failures.map((failure) => `- RESIDUE: ${failure}`),
  ].join("\n");
}

async function runInstallerPass(
  installer,
  options,
  { keepAppData, launchInstalledApp, gui, deleteAppData, toastRefusalRoute, hostedProfile },
) {
  const rehearsal = process.env.AVE_RELEASE_REHEARSAL === "1";
  const state = {
    installer,
    keepAppData,
    machineInstall: null,
    runningApp: null,
    foreignProtocolFixture: null,
    discardRunner: false,
    workerLifecycle: { mayBeRunning: false },
  };
  let workerDirectory;
  try {
    state.machineInstall = await installAndDiscover(
      installer,
      options.installTimeoutMs,
      Boolean(hostedProfile),
    );
    if (hostedProfile) {
      assertHostedGitPlacement(state.machineInstall);
      await assertHostedInstallAcl(state.machineInstall);
    }

    let launchError = null;
    if (launchInstalledApp) {
      try {
        state.runningApp = await startInstalledApp(
          state.machineInstall.installedExe,
          options.launchTimeoutMs,
          hostedProfile,
        );
      } catch (error) {
        launchError = error;
        if (rehearsal) process.stderr.write(`[windows-installer-smoke] ${new Date().toISOString()} installed app launch failed before uninstall: ${error.message}\n`);
      }
      if (state.runningApp) {
        await state.runningApp.stop();
        state.runningApp = null;
        try {
          await assertNoCurrentUserProtocolHandlers("installed app launch");
          await assertRuntimeNotificationArtifacts(state.machineInstall);
          // A given installer was downloaded, so no unpacked build sits beside it.
          if (hostedProfile && !options.installer) {
            const profileRoot = mkdtempSync(join(process.env.RUNNER_TEMP, "ave-nsis-profile-"));
            state.runningApp = await startInstalledApp(
              join(resolve(options.releaseDir), "win-unpacked", basename(state.machineInstall.installedExe)),
              options.launchTimeoutMs,
              { home: join(profileRoot, "ave-home"), userData: join(profileRoot, "user-data") },
            );
            await state.runningApp.stop();
            state.runningApp = null;
            await assertRuntimeNotificationArtifacts(state.machineInstall);
            process.stdout.write("[windows-installer-smoke] unpacked start left the installed notification entry unchanged\n");
          }
        } catch (error) {
          launchError ??= error;
          process.stderr.write(`[windows-installer-smoke] launch postcondition failed; retaining failure while verifying uninstall: ${error.message}\n`);
        }
      }
    }

    // Let first launch create its protected home. A plain pre-launch mkdir
    // creates an inherited boundary that startup is required to refuse.
    const dataTargets = userDataTargets();
    if (hostedProfile && !launchError) dataTargets.push(hostedProfile.home, hostedProfile.userData);
    createUserDataSentinels(dataTargets);
    await seedOwnedCurrentUserProtocol(state.machineInstall);
    // The compatibility-flag pass checks clean owned protocol keys with no
    // fixture deletion that could mask an empty root. Other passes check that
    // unrelated machine protocol values survive owner-only removal.
    if (!keepAppData) {
      state.foreignProtocolFixture = createForeignProtocolFixture(keepAppData);
      await seedForeignProtocolFixture(state.foreignProtocolFixture);
    }
    let launchToastControl;
    if (toastRefusalRoute && !launchError) {
      const { machineInstall, workerLifecycle: lifecycle } = state;
      const args = ["/S", "/allusers", "/KEEP_APP_DATA"];
      const timeoutMs = options.uninstallTimeoutMs;
      workerDirectory = mkdtempSync(join(tmpdir(), "ave-toast-uninstall-"));
      launchToastControl = (expectedExit) => runCopiedUninstaller(machineInstall, args, timeoutMs, {
        filtered: toastRefusalRoute === "filtered", expectedExit, lifecycle, workerDirectory,
      });
      await probeForeignToastUninstall(state, launchToastControl, timeoutMs, join(workerDirectory, "foreign-toast-server.exe"));
    }
    await uninstallAndVerify(
      state.machineInstall,
      keepAppData,
      options.uninstallTimeoutMs,
      state.foreignProtocolFixture,
      gui,
      deleteAppData,
      hostedProfile
        ? () => runCopiedUninstaller(state.machineInstall, ["/S", "/allusers", "/KEEP_APP_DATA"], options.uninstallTimeoutMs, { lifecycle: state.workerLifecycle })
        : launchToastControl,
    );
    if (launchToastControl) {
      process.stdout.write(`[windows-installer-smoke] ${toastRefusalRoute} owner: exit 1 preserved the install, exit 0 removed it after toast restoration\n`);
    }
    state.foreignProtocolFixture = null;
    state.machineInstall = null;
    assertUserDataTargetsExist(dataTargets);
    if (launchError) throw launchError;
    hostedOperationTimeout(Infinity);
    if (hostedProfile) process.stdout.write("[windows-installer-smoke] default and isolated user-data sentinels preserved\n");
  } catch (error) {
    if (rehearsal) process.stderr.write(`[windows-installer-smoke] ${new Date().toISOString()} pass failed before cleanup: ${error.message}\n`);
    // The smoke budget has expired. Cleanup uses its own operation limits.
    hostedDeadline = undefined;
    if (state.discardRunner) throw error;
    if (state.workerLifecycle.mayBeRunning) {
      throw new Error("Discard the disposable runner: uninstall worker termination could not be verified", { cause: error });
    }
    const report = await cleanupFailedInstallerPass(
      state,
      options.uninstallTimeoutMs,
    );
    if (error instanceof Error) {
      error.message = `${error.message}\n[windows-installer-smoke] cleanup report\n${report}`;
    }
    throw error;
  } finally {
    if (workerDirectory && !state.workerLifecycle.mayBeRunning) removeTempDirBestEffort(workerDirectory);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (process.platform !== "win32") {
    throw new Error(
      "Windows NSIS installer smoke requires process.platform === win32",
    );
  }

  assertDisposableSmokeGate();
  const hosted = isHostedRunner();
  if (options.hostedSilent && (!hosted || !isAbsolute(process.env.RUNNER_TEMP ?? ""))) {
    throw new Error("--hosted-silent requires a hosted Actions runner with an absolute RUNNER_TEMP");
  }
  if (options.hostedTimeoutMs !== undefined && !options.hostedSilent) {
    throw new Error("--hosted-timeout-ms requires --hosted-silent");
  }
  if (options.hostedTimeoutMs !== undefined) hostedDeadline = performance.now() + options.hostedTimeoutMs;
  if (process.env.AVE_RELEASE_REHEARSAL === "1") {
    if (!options.hostedSilent || !process.env.AVE_REHEARSAL_INSTALLER || !process.env.AVE_REHEARSAL_VERSION) {
      throw new Error("Rehearsal requires hosted silent smoke and a verified installer and version");
    }
    options.installer = process.env.AVE_REHEARSAL_INSTALLER;
  }
  const installer = findInstaller(options);
  if (hosted) await startPowerShellOnce();
  await assertCleanInstallSurface();
  assertNoExistingUserDataTargets();

  if (options.hostedSilent) {
    const profileRoot = mkdtempSync(join(process.env.RUNNER_TEMP, "ave-nsis-profile-"));
    try {
      await runInstallerPass(installer, options, {
        keepAppData: true,
        launchInstalledApp: true,
        hostedProfile: { home: join(profileRoot, "ave-home"), userData: join(profileRoot, "user-data") },
      });
    } finally {
      hostedDeadline = undefined;
    }
    cleanupSmokeUserDataBestEffort();
    assertNoExistingUserDataTargets();
    return;
  }
  for (const toastRefusalRoute of hosted ? ["elevated", "filtered"] : [undefined]) {
    await runInstallerPass(installer, options, {
      keepAppData: true,
      launchInstalledApp: true,
      toastRefusalRoute,
    });
    cleanupSmokeUserDataBestEffort();
    assertNoExistingUserDataTargets();
  }

  await runInstallerPass(installer, options, {
    keepAppData: false, launchInstalledApp: false, gui: true,
  });
  cleanupSmokeUserDataBestEffort();
  assertNoExistingUserDataTargets();

  await runInstallerPass(installer, options, {
    keepAppData: false, launchInstalledApp: false,
  });
  cleanupSmokeUserDataBestEffort();
  assertNoExistingUserDataTargets();

  for (const { gui, keepAppData } of [
    { gui: true, keepAppData: false },
    { gui: true, keepAppData: true },
    { gui: false, keepAppData: false },
    { gui: false, keepAppData: true },
  ]) {
    await runInstallerPass(installer, options, {
      gui, keepAppData, deleteAppData: true, launchInstalledApp: false,
    });
    cleanupSmokeUserDataBestEffort();
    assertNoExistingUserDataTargets();
  }
}

function failSmoke(error) {
  process.stderr.write(`[windows-installer-smoke] FAILED: ${error.message}\n`);
  process.exit(1);
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isEntrypoint) main().catch(failSmoke);
