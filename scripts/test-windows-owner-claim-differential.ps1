# CI-only differential. The environment checks prevent accidental runs and do not constrain a hostile administrator.
param(
  [Parameter(Mandatory = $true)][string]$FactsHelper,
  [Parameter(Mandatory = $true)][string]$ClaimHelper,
  [switch]$HostedRunner
)

$ErrorActionPreference = 'Stop'
if (-not $HostedRunner) {
  throw 'Owner claim differential runs only from the hosted CI step, which passes -HostedRunner'
}
if ($env:AVE_CI_OWNER_CLAIM_DIFFERENTIAL -cne '1' -or
    $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted') {
  throw 'Owner claim differential requires the dedicated hosted CI step'
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Owner claim differential requires an administrator token'
}

function Resolve-FixturePath([string]$path) {
  $resolved = & node -e "console.log(require('node:fs').realpathSync.native(process.argv[1]))" $path
  if ($LASTEXITCODE -ne 0 -or !$resolved) { throw 'Unable to resolve the fixture path' }
  return $resolved
}

if ($env:RUNNER_TEMP -notmatch '^[a-z]:[\\/]') { throw 'RUNNER_TEMP must be an absolute drive path' }
$tempPath = [IO.Path]::GetFullPath($env:RUNNER_TEMP)
$tempRoot = Resolve-FixturePath $tempPath
$profileDirectory = '^[a-z]:[\\/]Users(?:[\\/]|$)'
if ($tempPath -match $profileDirectory -or $tempRoot -match $profileDirectory) {
  throw 'RUNNER_TEMP must be outside user profile directories'
}
if (![IO.Directory]::Exists($tempRoot)) { throw 'RUNNER_TEMP must be a directory' }

# Load the baseline from history so the comparison executes its actual batch and handle checks.
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$baseline = '53fd6d7eef091dcdeb2e089d0f7d93837aa3efb8'
$managed = (& git -C $repo show "${baseline}:src/shared/windows-owner-claim.ts") -join "`n"
if ($LASTEXITCODE -ne 0 -or $managed -notmatch '(?s)WINDOWS_OWNER_CLAIM_SOURCE = `([^`]+)`;') {
  throw 'Baseline owner claim source is unavailable'
}
Add-Type -TypeDefinition $Matches[1]
$oldSource = (& git -C $repo show "${baseline}:src/main/codex-executable-location.ts") -join "`n"
if ($LASTEXITCODE -ne 0) { throw 'Baseline owner claim batch is unavailable' }
$newSource = Get-Content -Raw -LiteralPath (Join-Path $repo 'src/main/codex-executable-location.ts')

function Read-AdapterSection($source, $first, $next) {
  $start = $source.IndexOf($first, [StringComparison]::Ordinal)
  if ($start -lt 0) { throw "Adapter section is missing: $first" }
  $end = $source.IndexOf($next, $start, [StringComparison]::Ordinal)
  if ($end -le $start) { throw "Adapter section is incomplete: $next" }
  $lines = @(($source.Substring($start, $end - $start).TrimEnd() -split '\r?\n') | ForEach-Object {
    if ($_ -cnotmatch '^  (".*"),$') { throw "Unexpected adapter line: $_" }
    $Matches[1]
  })
  return [scriptblock]::Create((ConvertFrom-Json ('[' + ($lines -join ',') + ']')) -join "`n")
}

$oldBatch = Read-AdapterSection $oldSource '  "$claims = $null",' '  "$paths = @('

$administrator = 'S-1-5-32-544'
$foreign = 'S-1-5-18'
$user = $identity.User.Value
$icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'

function Set-FixtureOwner($path, $owner) {
  & $icacls $path /setowner "*$owner" /L /Q | Out-Null
  if ($LASTEXITCODE -ne 0 -or [WindowsOwnerClaim]::Owner($path) -cne $owner) {
    throw 'Failed to set the fixture owner'
  }
}

function Hide-PrivateSids([string]$text) {
  $safe = $text -replace 'S-1-5-21(?:-[0-9]+)+', 'S-1-5-21-X'
  return $safe -replace 'S-(?!(?:1-5-21-X|1-5-18|1-5-32-544|1-1-0)(?![0-9-]))[0-9]+(?:-[0-9]+)+', 'SID-X'
}

function Write-NativeFrameDiagnostic($helper, $operation, $exitCode, $frame) {
  $encoding = [Console]::OutputEncoding
  $leaf = [IO.Path]::GetFileName($helper)
  Write-Host ("Native frame helper={0} operation={1} exit={2} lines={3} helperStdinRedirected=True consoleStdinRedirected={4} Console.OutputEncoding={5}/{6} Console.InputEncoding={7}/{8} OutputEncoding={9}/{10}" -f
    $leaf, $operation, $exitCode, $frame.Count, [Console]::IsInputRedirected,
    $encoding.WebName, $encoding.CodePage, [Console]::InputEncoding.WebName, [Console]::InputEncoding.CodePage,
    $OutputEncoding.WebName, $OutputEncoding.CodePage)
  $sid = 'S-1-5-21-X|SID-X|S-1-5-18|S-1-5-32-544|S-1-1-0'
  $claimEntry = '\{"previousOwner":"(?:' + $sid + ')","outcome":"(?:kept|set|unclaimed|refused)"\}'
  $knownLine = '^[\uFEFF\x00-\x1F]*(?:READY|END [0-9]+|\{"error":[0-9]+\}|\{"ownerChanged":true\}|\{"value":\[' +
    $claimEntry + '(?:,' + $claimEntry + ')*\]\})[\uFEFF\x00-\x1F]*\z'
  for ($i = 0; $i -lt $frame.Count; $i++) {
    $line = [string]$frame[$i]
    $safe = Hide-PrivateSids $line
    # Descriptor bytes can contain binary SIDs. Only known protocol text may reach the log.
    if ($safe -cmatch '^([\uFEFF\x00-\x1F]*\{"value":")[A-Za-z0-9+/=]+("\}[\uFEFF\x00-\x1F]*)\z') {
      $safe = $Matches[1] + '[redacted]' + $Matches[2]
    } elseif ($safe -cnotmatch $knownLine) {
      $safe = $safe -replace '[^\uFEFF\x00-\x1F]+', '[redacted]'
    }
    $bytes = $encoding.GetBytes($safe)
    $prefix = [BitConverter]::ToString($bytes, 0, [Math]::Min(160, $bytes.Length)).Replace('-', '')
    Write-Host ("Native frame line={0} length={1} bytes={2} hex={3}" -f $i, $line.Length, $encoding.GetByteCount($line), $prefix)
  }
  # Probe the same native pipeline with a literal containing no fixture data.
  try {
    $probe = "1 $operation 4100" | & node -e "const c=[];process.stdin.on('data',b=>c.push(b));process.stdin.on('end',()=>console.log(Buffer.concat(c).toString('hex')))"
    if ($LASTEXITCODE -eq 0 -and $probe -cmatch '^[0-9a-f]+$') {
      Write-Host "Native stdin probe hex=$probe"
    } else {
      Write-Host 'Native stdin probe unavailable'
    }
  } catch {
    Write-Host 'Native stdin probe unavailable'
  }
}

function Invoke-NativeRequest($helper, $arguments, $operation, $operand) {
  $hex = [BitConverter]::ToString([Text.Encoding]::Unicode.GetBytes($operand)).Replace('-', '')
  $frame = @("1 $operation $hex" | & $helper @arguments)
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0 -or $frame.Count -ne 3 -or $frame[0] -cne 'READY' -or $frame[2] -cne 'END 1') {
    Write-NativeFrameDiagnostic $helper $operation $exitCode $frame
    throw 'Invalid native helper response frame'
  }
  return ConvertFrom-Json $frame[1]
}

function Test-ClaimDirectoryAccess($descriptor) {
  $acl = $descriptor.DiscretionaryAcl
  if (($descriptor.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected) -eq 0 -or
      $null -eq $acl -or $acl.Count -ne 2) {
    return $false
  }
  # Read the ACEs directly. SDDL can include AI, render a SID as an alias, or list SYSTEM first.
  $sids = @(foreach ($ace in $acl) {
    if ($ace -isnot [Security.AccessControl.CommonAce] -or
        $ace.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -or
        $ace.AceFlags -ne [Security.AccessControl.AceFlags]'ObjectInherit, ContainerInherit' -or
        $ace.AccessMask -ne 0x1F01FF) {
      return $false
    }
    $ace.SecurityIdentifier.Value
  })
  return ($sids -ccontains $user) -and ($sids -ccontains $foreign)
}

function Read-Fixtures($paths) {
  foreach ($path in $paths) {
    $reply = Invoke-NativeRequest $FactsHelper @('--executable-acl-facts') 'descriptor' $path
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new([Convert]::FromBase64String($reply.value), 0)
    [pscustomobject]@{
      Owner = $descriptor.Owner.Value
      Access = $descriptor.GetSddlForm([Security.AccessControl.AccessControlSections]::Access)
      HasClaimDirectoryAccess = Test-ClaimDirectoryAccess $descriptor
    }
  }
}

function Format-ClaimEvidence($outcomes, $ownerChanged, $before, $after) {
  $safeOutcomes = @(foreach ($outcome in $outcomes) {
    if ($outcome -cin @('kept', 'set', 'unclaimed', 'refused')) { $outcome } else { '[unknown]' }
  }) -join ','
  $beforeText = Hide-PrivateSids (ConvertTo-Json -InputObject @($before | Select-Object Owner, Access) -Compress)
  $afterText = Hide-PrivateSids (ConvertTo-Json -InputObject @($after | Select-Object Owner, Access) -Compress)
  return "outcomes=[$safeOutcomes] ownerChanged=$ownerChanged before=$beforeText after=$afterText"
}

function Read-PackageEvidence($source) {
  if ($source -cnotmatch 'familyName: "([A-Za-z0-9]+_([A-Za-z0-9]+))", publisherId: "([A-Za-z0-9]+)"') {
    throw 'Adapter package identity is unavailable'
  }
  $desktopPackageIdentity = @{ familyName = $Matches[1]; publisherId = $Matches[3] }
  $packageName = $desktopPackageIdentity.familyName.Split('_')[0]
  if (@(Get-AppxPackage -Name $packageName -ErrorAction Stop |
      Where-Object { $_.PackageFamilyName -ieq $desktopPackageIdentity.familyName }).Count -ne 0) {
    throw 'The absent-package fixture requires the package to be absent'
  }
  # Supply one mapping in memory so both resolvers must reach the package lookup.
  $mappingRoot = 'HKCU:\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Mappings'
  $mappingPath = Join-Path -Path 'Fixture' -ChildPath 'Mapping'
  function Get-ChildItem($LiteralPath, $ErrorAction) {
    if ($LiteralPath -cne $mappingRoot -or $ErrorAction -cne 'Stop') { throw 'Unexpected mapping query' }
    [pscustomobject]@{ PSPath = $mappingPath }
  }
  function Get-ItemProperty($LiteralPath, $Name, $ErrorAction) {
    if ($LiteralPath -cne $mappingPath -or $Name -cne 'Moniker' -or $ErrorAction -cne 'Stop') {
      throw 'Unexpected moniker query'
    }
    [pscustomobject]@{ Moniker = $desktopPackageIdentity.familyName }
  }
  $appxReady = $true
  $request = @{ skipPackage = $false }
  $resolver = Read-AdapterSection $source '  "if ($request.skipPackage' '  "$result = '
  . $resolver
  return $desktopPackage
}

function Compare-DiscoveryEvidence {
  Import-Module -Name (Join-Path $PSHOME 'Modules\Appx\Appx.psd1')
  $oldPackage = Read-PackageEvidence $oldSource
  $newPackage = Read-PackageEvidence $newSource
  foreach ($package in @($oldPackage, $newPackage)) {
    if ($package.status -cne 'unavailable' -or $package.reason -cne 'package-not-installed') {
      throw "Expected package-not-installed for the absent package. Got $($package.status) / $($package.reason)"
    }
  }
  Write-Output "Executable evidence differential passed for absent package ($($newPackage.reason))"
}

function Invoke-Scenario($scenario, $implementation) {
  $base = Join-Path $root "$scenario-$implementation"
  $null = New-Item -ItemType Directory -Path $base
  $first = Join-Path $base 'first'
  $last = Join-Path $base 'last'
  $null = New-Item -ItemType File -Path $first, $last
  Set-FixtureOwner $first $administrator
  Set-FixtureOwner $last $administrator
  $observed = @($first, $last)
  $targets = $observed
  if ($scenario -eq 'foreign') {
    Set-FixtureOwner $last $foreign
  } elseif ($scenario -eq 'repeated') {
    # Both copies preflight as Administrators. The second write then observes the first write.
    $targets = @($first, $first, $last)
  } else {
    $directory = Join-Path $base 'directory'
    $junction = Join-Path $base 'junction'
    $null = New-Item -ItemType Directory -Path $directory
    $null = New-Item -ItemType Junction -Path $junction -Target $directory
    Set-FixtureOwner $directory $administrator
    Set-FixtureOwner $junction $administrator
    $observed = @($first, $directory, $junction)
    $targets = $observed
  }
  $before = @(Read-Fixtures $observed)
  $outcomes = @()
  $ownerChanged = $false
  if ($implementation -eq 'old') {
    $request = @{ setOwner = $true }
    try {
      . $oldBatch
      $outcomes = @($claims | ForEach-Object { $_.outcome })
    } catch {
      if ($_.Exception.ToString() -notmatch 'Owner changed during the claim') { throw }
      $ownerChanged = $true
    }
  } else {
    $reply = Invoke-NativeRequest $ClaimHelper @() 'claim' ($targets -join [char]0)
    if ($reply.ownerChanged -eq $true -and $null -eq $reply.value) {
      $ownerChanged = $true
    } elseif ($null -ne $reply.value) {
      $outcomes = @($reply.value | ForEach-Object { $_.outcome })
    } else {
      throw 'Unexpected native claim reply'
    }
  }
  $after = @(Read-Fixtures $observed)
  if ($scenario -eq 'foreign') {
    if (($outcomes -join ',') -cne 'unclaimed,refused' -or $ownerChanged -or
        (ConvertTo-Json -InputObject $before -Compress) -cne (ConvertTo-Json -InputObject $after -Compress)) {
      throw 'Foreign owner did not preserve the whole batch'
    }
  } elseif ($scenario -eq 'repeated') {
    if (!$ownerChanged -or $outcomes.Count -ne 0 -or $after[0].Owner -cne $user -or $after[1].Owner -cne $administrator) {
      throw 'An owner change did not withhold success and stop subsequent writes'
    }
  } else {
    $failures = @(
      if (($outcomes -join ',') -cne 'set,set,set') { 'expected outcomes set,set,set' }
      $kinds = @('file', 'directory', 'junction')
      for ($i = 0; $i -lt $kinds.Count; $i++) {
        if ($after[$i].Owner -cne $user) { "$($kinds[$i]) owner is not the current user" }
      }
      if ($before[0].Access -cne $after[0].Access) { 'file DACL changed' }
      if ($before[2].Access -cne $after[2].Access) { 'junction DACL changed' }
      if (!$after[1].HasClaimDirectoryAccess) {
        'directory DACL must be protected with exactly two explicit inheritable full-control allows for the user and SYSTEM'
      }
    )
    if ($failures.Count -ne 0) {
      $evidence = Format-ClaimEvidence $outcomes $ownerChanged $before $after
      throw "Owner claim ($implementation) failed for ${scenario}: $($failures -join '; '). Fixture order: file,directory,junction. $evidence"
    }
  }
  return [pscustomobject]@{ After = $after; Outcomes = $outcomes; OwnerChanged = $ownerChanged }
}

$root = Join-Path $tempRoot ('ave-owner-claim-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
$resolvedRoot = Resolve-FixturePath $root
if ($resolvedRoot -ine $root -or [IO.Path]::GetDirectoryName($resolvedRoot) -ine $tempRoot) {
  throw 'Fixture root must resolve to its original location directly under RUNNER_TEMP'
}
try {
  Compare-DiscoveryEvidence
  foreach ($scenario in @('foreign', 'repeated', 'directory')) {
    $old = Invoke-Scenario $scenario 'old'
    $new = Invoke-Scenario $scenario 'new'
    if ((ConvertTo-Json $old -Depth 5 -Compress) -cne (ConvertTo-Json $new -Depth 5 -Compress)) {
      throw "Owner claim implementations differ for $scenario"
    }
    Write-Output "Owner claim differential passed for $scenario"
  }
} finally {
  # Unlink junctions before recursively removing their fixture roots.
  Get-ChildItem -LiteralPath $root -Directory | ForEach-Object {
    $junction = Join-Path $_.FullName 'junction'
    if (Test-Path -LiteralPath $junction) { [IO.Directory]::Delete($junction) }
  }
  Remove-Item -LiteralPath $root -Recurse -Force
}
