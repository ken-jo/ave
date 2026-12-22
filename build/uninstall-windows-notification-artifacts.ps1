[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$InstalledExecutable,

  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$ShortcutName,

  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$AppUserModelId,

  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$InstallMarker,

  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$CleanupSha256
)

# Ave NSIS uninstall: launch the pinned native current-user notification cleanup
# (ave-notification-cleanup.exe) extracted beside this script. The native
# transaction owns the lock, ownership checks and every mutation. Exit codes:
#   0 all attributable artifacts verified removed
#   1 cleanup failed (also any wrapper failure or unexpected child result)
#   2 removed, with an unattributable quarantine entry left untouched
$ErrorActionPreference = "Stop"
Set-StrictMode -Version 2
# Windows PowerShell's own modules only; a PowerShell 7 PSModulePath must not supply these cmdlets.
$env:PSModulePath = Join-Path $PSHOME 'Modules'

function Write-CleanupFailure {
  param([Parameter(Mandatory = $true)][string]$Message)

  [PSCustomObject]@{
    component = "ave-notification-cleanup"
    status = "contract-failed"
    artifact = "notification-artifacts"
    detail = $Message
  } | ConvertTo-Json -Compress
  [Console]::Error.WriteLine("Ave current-user notification artifact cleanup failed: {0}", $Message)
}

function Get-NormalizedPath {
  param([Parameter(Mandatory = $true)][string]$Value)

  $full = [System.IO.Path]::GetFullPath($Value)
  while (
    $full.Length -gt 3 -and
    ($full.EndsWith("\", [System.StringComparison]::Ordinal) -or
      $full.EndsWith("/", [System.StringComparison]::Ordinal))
  ) {
    $full = $full.Substring(0, $full.Length - 1)
  }
  return $full
}

# One argument for the Microsoft C runtime's command-line parser.
function ConvertTo-NativeArgument {
  param([Parameter(Mandatory = $true)][string]$Value)

  if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') { return $Value }
  $builder = [System.Text.StringBuilder]::new('"')
  $slashes = 0
  foreach ($character in $Value.ToCharArray()) {
    if ($character -eq '\') { $slashes++; continue }
    if ($character -eq '"') { [void]$builder.Append('\', 2 * $slashes + 1) }
    elseif ($slashes -gt 0) { [void]$builder.Append('\', $slashes) }
    $slashes = 0
    [void]$builder.Append($character)
  }
  [void]$builder.Append('\', 2 * $slashes).Append('"')
  return $builder.ToString()
}

# Resolve the embedded helper relative to this script and deny writes and deletes through execution.
# The extraction ACL probe tolerates DELETE and FILE_DELETE_CHILD on the leaf
# because the read-only helper handle omits FILE_SHARE_DELETE from hashing
# through the child's completion: the held file cannot be renamed, replaced or
# deleted while it is verified and run. Ancestors stay renameable by the same
# user, which the uninstaller already trusts with its own extraction directory.
$helper = Join-Path $PSScriptRoot 'ave-notification-cleanup.exe'
function Assert-OrdinaryCleanupHelperPath {
  foreach ($path in @($PSScriptRoot, $helper)) {
    if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) {
      throw 'Ave notification cleanup helper path contains a reparse point'
    }
  }
  if ([IO.File]::GetAttributes($helper) -band [IO.FileAttributes]::Directory) {
    throw 'Ave notification cleanup helper is not a regular file'
  }
}

try {
  # The fixed installation contract gates every native launch.
  if (-not [System.IO.Path]::IsPathRooted($InstalledExecutable)) {
    throw "InstalledExecutable must be an absolute path"
  }
  if (
    $ShortcutName.IndexOfAny([System.IO.Path]::GetInvalidFileNameChars()) -ge 0 -or
    -not [string]::Equals(
      [System.IO.Path]::GetFileName($ShortcutName),
      $ShortcutName,
      [System.StringComparison]::Ordinal
    )
  ) {
    throw "ShortcutName must be one filename segment"
  }
  $installDir = Get-NormalizedPath ([System.IO.Path]::GetDirectoryName((Get-NormalizedPath $InstalledExecutable)))
  $expectedMarker = Join-Path $installDir ".ave-nsis-per-machine-v1"
  if (-not [string]::Equals(
      (Get-NormalizedPath $InstallMarker), $expectedMarker, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "InstallMarker must be the fixed NSIS marker under the install directory"
  }
  $markerItem = Get-Item -LiteralPath $expectedMarker -Force -ErrorAction SilentlyContinue
  if (
    $null -eq $markerItem -or
    $markerItem.PSIsContainer -or
    (($markerItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) -or
    $markerItem.Length -ne 0
  ) {
    throw "the exact zero-byte regular NSIS marker contract is unavailable: $expectedMarker"
  }
  if ($CleanupSha256 -cnotmatch '\A[0-9a-f]{64}\z') {
    throw 'Ave notification cleanup helper pin is invalid'
  }

  Assert-OrdinaryCleanupHelperPath
  # Windows PowerShell's FileStream path constructor cannot pass OPEN_REPARSE_POINT.
  # Use the framework's CreateFile binding and check the path again with the leaf held.
  $native = [IO.File].Assembly.GetType('Microsoft.Win32.Win32Native', $true)
  $createFile = $native.GetMethod('SafeCreateFile', [Reflection.BindingFlags]'Static,NonPublic,Public')
  $genericRead = [int]0x80000000
  $openReparsePoint = [int]0x00200000
  $handle = $createFile.Invoke($null, @($helper.PSObject.BaseObject, $genericRead, [IO.FileShare]::Read, $null,
      [IO.FileMode]::Open, $openReparsePoint, [IntPtr]::Zero))
  $stream = $null
  $child = $null
  try {
    if ($handle.IsInvalid) { throw 'Cannot open Ave notification cleanup helper' }
    Assert-OrdinaryCleanupHelperPath
    $stream = [IO.FileStream]::new($handle, [IO.FileAccess]::Read)
    if ((Get-FileHash -InputStream $stream -Algorithm SHA256).Hash.ToLowerInvariant() -cne $CleanupSha256) {
      throw 'Ave notification cleanup helper hash mismatch'
    }
    # The child inherits this process's standard handles, so its UTF-8 records pass through unchanged.
    $start = [Diagnostics.ProcessStartInfo]::new($helper)
    $start.UseShellExecute = $false
    $start.Arguments = (@($InstalledExecutable, $ShortcutName, $AppUserModelId, $InstallMarker) |
        ForEach-Object { ConvertTo-NativeArgument $_ }) -join ' '
    $child = [Diagnostics.Process]::Start($start)
    $child.WaitForExit()
    $childExit = $child.ExitCode
  } finally {
    if ($null -ne $child) { $child.Dispose() }
    if ($null -ne $stream) { $stream.Dispose() }
    $handle.Dispose()
  }
}
catch {
  Write-CleanupFailure $_.Exception.Message
  exit 1
}
# Only the pinned child's own result contract passes through.
if ($childExit -in @(0, 1, 2)) { exit $childExit }
Write-CleanupFailure "the native notification cleanup returned an unexpected result: $childExit"
exit 1
