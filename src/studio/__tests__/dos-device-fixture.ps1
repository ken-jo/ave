param(
  [Parameter(Mandatory)][ValidateSet('add', 'remove')][string]$Operation,
  [Parameter(Mandatory)][ValidatePattern('^[A-Z]:$')][string]$Drive,
  [Parameter(Mandatory)][string]$Target
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
# GitHub-hosted runners are disposable and always elevated; local runs must stay non-elevated.
$disposableCi = $env:GITHUB_ACTIONS -eq 'true' -and $env:RUNNER_ENVIRONMENT -eq 'github-hosted'
$elevated = $identity.IsSystem -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($elevated -and -not $disposableCi) {
  throw 'DOS device fixtures require a non-elevated user'
}

Add-Type @'
using System.Runtime.InteropServices;
using System.Text;

public static class DosDeviceFixture {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool DefineDosDevice(uint flags, string device, string target);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern uint QueryDosDevice(string device, StringBuilder target, int capacity);
}
'@

$rawTarget = '\??\' + $Target
# DDD_RAW_TARGET_PATH | DDD_NO_BROADCAST_SYSTEM
$flags = 9
if ($Operation -eq 'add') {
  $buffer = [Text.StringBuilder]::new(1024)
  if ([DosDeviceFixture]::QueryDosDevice($Drive, $buffer, $buffer.Capacity) -ne 0) {
    throw "Fixture drive is already in use: $Drive"
  }
  if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -ne 2) {
    throw "Could not verify fixture drive: $Drive"
  }
} else {
  # DDD_REMOVE_DEFINITION | DDD_EXACT_MATCH_ON_REMOVE
  $flags = $flags -bor 6
}
if (-not [DosDeviceFixture]::DefineDosDevice($flags, $Drive, $rawTarget)) {
  $failure = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  if ($Operation -ne 'remove' -or $failure -ne 2) {
    throw [ComponentModel.Win32Exception]::new($failure)
  }
}
