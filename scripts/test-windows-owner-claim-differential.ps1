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

function Write-NativeFrameDiagnostic($operation, $exitCode, $frame) {
  $encoding = [Console]::OutputEncoding
  Write-Host ("Native frame operation={0} exit={1} lines={2} helperStdinRedirected=True consoleStdinRedirected={3} Console.OutputEncoding={4}/{5} Console.InputEncoding={6}/{7} OutputEncoding={8}/{9}" -f
    $operation, $exitCode, $frame.Count, [Console]::IsInputRedirected,
    $encoding.WebName, $encoding.CodePage, [Console]::InputEncoding.WebName, [Console]::InputEncoding.CodePage,
    $OutputEncoding.WebName, $OutputEncoding.CodePage)
  for ($i = 0; $i -lt $frame.Count; $i++) {
    $line = [string]$frame[$i]
    Write-Host ("Native frame line={0} length={1} bytes={2}" -f $i, $line.Length, $encoding.GetByteCount($line))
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
    Write-NativeFrameDiagnostic $operation $exitCode $frame
    throw 'Invalid native helper response frame'
  }
  return ConvertFrom-Json $frame[1]
}

function Find-ClaimDirectoryAccessFailures($descriptor) {
  $acl = $descriptor.DiscretionaryAcl
  if (($descriptor.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected) -eq 0) {
    'directory DACL must be protected'
  }
  if ($null -eq $acl -or $acl.Count -ne 2) { 'directory DACL must contain exactly two ACEs' }
  # Inspect readback by index. The DACL may also carry the auto-inherited control flag.
  $expectedSids = @($user, $foreign)
  $expectedLabels = @('claimant', 'system')
  $inheritFlags = [Security.AccessControl.AceFlags]'ObjectInherit, ContainerInherit'
  # Complement the integer mask so PowerShell does not coerce it to the byte-backed enum.
  $explicitFlagsMask = -bnot [int][Security.AccessControl.AceFlags]::Inherited
  for ($i = 0; $null -ne $acl -and $i -lt $acl.Count; $i++) {
    $ace = $acl[$i]
    if ($ace.IsInherited) { "directory ACE $i must be explicit" }
    if ($ace -isnot [Security.AccessControl.CommonAce]) {
      "directory ACE $i has unsupported type $($ace.AceType)"
      continue
    }
    if ($i -ge $expectedSids.Count) { continue }
    if ($ace.SecurityIdentifier.Value -cne $expectedSids[$i]) {
      "directory ACE $i must be for $($expectedLabels[$i])"
    }
    if ($ace.AceType -ne [Security.AccessControl.AceType]::AccessAllowed) { "directory ACE $i must be allow" }
    if (([int]$ace.AceFlags -band $explicitFlagsMask) -ne [int]$inheritFlags) {
      "directory ACE $i must have OI and CI as its only inheritance settings"
    }
    if ($ace.AccessMask -ne 0x1F01FF) {
      "directory ACE $i must grant full control"
    }
  }
}

function Get-PrincipalLabel($sid) {
  if ($sid -ceq $user) { return 'claimant' }
  if ($sid -ceq $administrator) { return 'administrators' }
  if ($sid -ceq $foreign) { return 'system' }
  return 'other'
}

function Get-ClaimFixtureEvidence($descriptor) {
  $acl = $descriptor.DiscretionaryAcl
  $aces = @(for ($i = 0; $null -ne $acl -and $i -lt $acl.Count; $i++) {
    $ace = $acl[$i]
    $label = 'other'
    $mask = $null
    if ($ace -is [Security.AccessControl.KnownAce]) {
      $label = Get-PrincipalLabel $ace.SecurityIdentifier.Value
      $mask = '0x{0:X8}' -f $ace.AccessMask
    }
    [pscustomobject]@{
      index = $i
      label = $label
      type = [string]$ace.AceType
      flags = [string]$ace.AceFlags
      mask = $mask
      inherited = if ($ace.IsInherited) { 'yes' } else { 'no' }
    }
  })
  return [pscustomobject]@{ owner = Get-PrincipalLabel $descriptor.Owner.Value; aces = $aces }
}

function Get-FixtureAccessSnapshot($descriptor) {
  $flagsMask = [Security.AccessControl.ControlFlags]'DiscretionaryAclPresent, DiscretionaryAclProtected, DiscretionaryAclAutoInherited, DiscretionaryAclAutoInheritRequired'
  $flags = $descriptor.ControlFlags -band $flagsMask
  $acl = $descriptor.DiscretionaryAcl
  if ($null -eq $acl) { return "$flags/null" }
  # Compare the DACL in binary form because some valid ACE types cannot be represented in SDDL.
  $bytes = [byte[]]::new($acl.BinaryLength)
  $acl.GetBinaryForm($bytes, 0)
  return "$flags/$([Convert]::ToBase64String($bytes))"
}

function Read-Fixtures($paths) {
  foreach ($path in $paths) {
    $reply = Invoke-NativeRequest $FactsHelper @('--executable-acl-facts') 'descriptor' $path
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new([Convert]::FromBase64String($reply.value), 0)
    [pscustomobject]@{
      Owner = $descriptor.Owner.Value
      Access = Get-FixtureAccessSnapshot $descriptor
      DirectoryAccessFailures = @(Find-ClaimDirectoryAccessFailures $descriptor)
      Evidence = Get-ClaimFixtureEvidence $descriptor
    }
  }
}

function Format-ClaimEvidence($outcomes, $ownerChanged, $before, $after) {
  $safeOutcomes = @(foreach ($outcome in $outcomes) {
    if ($outcome -cin @('kept', 'set', 'unclaimed', 'refused')) { $outcome } else { '[unknown]' }
  }) -join ','
  $beforeText = ConvertTo-Json -InputObject @($before | ForEach-Object { $_.Evidence }) -Depth 5 -Compress
  $afterText = ConvertTo-Json -InputObject @($after | ForEach-Object { $_.Evidence }) -Depth 5 -Compress
  return "outcomes=[$safeOutcomes] ownerChanged=$ownerChanged before=$beforeText after=$afterText"
}

function Stop-ClaimAssertion([string]$message) {
  # Avoid the source path that PowerShell includes when it renders an uncaught throw.
  Write-Host $message
  exit 1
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
  $failures = @(
    if ($scenario -eq 'foreign') {
      if (($outcomes -join ',') -cne 'unclaimed,refused') { 'expected outcomes unclaimed,refused' }
      if ($ownerChanged) { 'unexpected owner-change error' }
      for ($i = 0; $i -lt $before.Count; $i++) {
        if ($before[$i].Owner -cne $after[$i].Owner) { "fixture $i owner changed" }
        if ($before[$i].Access -cne $after[$i].Access) { "fixture $i DACL changed" }
      }
    } elseif ($scenario -eq 'repeated') {
      if (!$ownerChanged) { 'expected owner-change error' }
      if ($outcomes.Count -ne 0) { 'expected no outcomes' }
      if ($after[0].Owner -cne $user) { 'first fixture owner must be claimant' }
      if ($after[1].Owner -cne $administrator) { 'last fixture owner must be administrators' }
    } else {
      if (($outcomes -join ',') -cne 'set,set,set') { 'expected outcomes set,set,set' }
      $kinds = @('file', 'directory', 'junction')
      for ($i = 0; $i -lt $kinds.Count; $i++) {
        if ($after[$i].Owner -cne $user) { "$($kinds[$i]) owner must be claimant" }
      }
      if ($before[0].Access -cne $after[0].Access) { 'file DACL changed' }
      if ($before[2].Access -cne $after[2].Access) { 'junction DACL changed' }
      $after[1].DirectoryAccessFailures
    }
  )
  if ($failures.Count -ne 0) {
    $evidence = Format-ClaimEvidence $outcomes $ownerChanged $before $after
    Stop-ClaimAssertion "Owner claim ($implementation) failed for ${scenario}: $($failures -join '; '). $evidence"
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
    try {
      $implementation = 'old'
      $old = Invoke-Scenario $scenario $implementation
      $implementation = 'new'
      $new = Invoke-Scenario $scenario $implementation
      $implementation = 'comparison'
      if ((ConvertTo-Json $old -Depth 8 -Compress) -cne (ConvertTo-Json $new -Depth 8 -Compress)) {
        $oldEvidence = Format-ClaimEvidence $old.Outcomes $old.OwnerChanged @() $old.After
        $newEvidence = Format-ClaimEvidence $new.Outcomes $new.OwnerChanged @() $new.After
        Stop-ClaimAssertion "Owner claim implementations differ for $scenario. old: $oldEvidence new: $newEvidence"
      }
    } catch {
      # Emit only the frame names and line numbers from ScriptStackTrace.
      $stack = @(foreach ($frame in ($_.ScriptStackTrace -split '\r?\n')) {
        if ($frame -cmatch '^at ([A-Za-z-]+|<ScriptBlock>), .*: line ([0-9]+)$') {
          "at $($Matches[1]): line $($Matches[2])"
        }
      })
      Stop-ClaimAssertion "Owner claim ($implementation) threw $($_.Exception.GetType().Name) for $scenario.`n$($stack -join "`n")"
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
