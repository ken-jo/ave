<#
.SYNOPSIS
Removes a stale Windows installer helper (Git architecture and notification cleanup) build reservation.
.EXAMPLE
powershell.exe -NoProfile -File scripts/recover-windows-git-arch-package.ps1 -Architecture x64
.DESCRIPTION
Run from the repository root. Supply -BuildResourcesDirectory when packaging
uses a custom resources directory. A missing or invalid builder lock requires
manual investigation because this command cannot establish the builder's identity.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('x64', 'arm64')][string]$Architecture,
  [string]$BuildResourcesDirectory = 'build'
)

$ErrorActionPreference = 'Stop'
$resources = (Get-Item -LiteralPath $BuildResourcesDirectory).FullName
$directory = Join-Path $resources ".ave-git-arch-$Architecture"
# Serialize recovery commands across sessions. Builders publish by renaming
# a populated directory and cannot replace an existing reservation.
$mutex = [Threading.Mutex]::new($false, "Global\AveGitArchitectureRecovery-$Architecture")
try {
  try { [void]$mutex.WaitOne() } catch [Threading.AbandonedMutexException] {}
  try {
    $item = Get-Item -LiteralPath $directory -Force
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Invalid Windows Git architecture reservation: $directory"
    }
    $lock = Get-Content -LiteralPath (Join-Path $directory 'builder.lock') -Raw | ConvertFrom-Json
    if (($lock.builderPid -isnot [int] -and $lock.builderPid -isnot [long]) -or
        $lock.builderPid -le 0 -or $lock.builderPid -gt [int]::MaxValue -or
        $lock.startedAt -isnot [string] -or $lock.startedAt -notmatch '\A[0-9]+\z') {
      throw "Invalid Windows Git architecture builder lock: $directory"
    }
    $builder = $null
    try {
      $builder = [Diagnostics.Process]::GetProcessById($lock.builderPid)
    } catch [ArgumentException] {}
    if ($null -ne $builder) {
      try {
        if (-not $builder.HasExited -and [string]$builder.StartTime.ToFileTimeUtc() -eq $lock.startedAt) {
          throw "Windows Git architecture build is active (PID $($lock.builderPid)): $directory"
        }
      } finally {
        $builder.Dispose()
      }
    }
    # Free the published path atomically. Cleanup cannot touch a later build.
    $stale = "$directory-stale-$([Guid]::NewGuid())"
    [IO.Directory]::Move($directory, $stale)
    Remove-Item -LiteralPath $stale -Recurse -Force
  } finally {
    [void]$mutex.ReleaseMutex()
  }
} finally {
  $mutex.Dispose()
}
