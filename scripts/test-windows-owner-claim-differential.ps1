# CI-only differential. The environment checks prevent accidental runs and do not constrain a hostile administrator.
param(
  [Parameter(Mandatory = $true)][string]$FactsHelper,
  [Parameter(Mandatory = $true)][string]$ClaimHelper,
  [switch]$HostedRunner
)

$ErrorActionPreference = 'Stop'
function Stop-NativeOperation($operation, $exitCode) {
  $errorDetail = [InvalidOperationException]::new('Native operation failed')
  $errorDetail.Data["operation"] = $operation
  $errorDetail.Data["exitCode"] = $exitCode
  throw $errorDetail
}

function Invoke-CapturedNative($operationLabel, [scriptblock]$command) {
  # Windows PowerShell can treat redirected native stderr as a nonterminating error.
  $ErrorActionPreference = 'Continue'
  $PSNativeCommandUseErrorActionPreference = $false
  $global:LASTEXITCODE = $null
  $output = & $command 2>&1
  if ($null -eq $LASTEXITCODE -or $LASTEXITCODE -ne 0) { Stop-NativeOperation $operationLabel $LASTEXITCODE }
  $output | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] }
}

function Resolve-FixturePath([string]$path) {
  $resolved = Invoke-CapturedNative "node-realpath" {
    & node -e "console.log(require('node:fs').realpathSync.native(process.argv[1]))" $path
  }
  if (!$resolved) { Stop-NativeOperation "node-realpath" 0 }
  return $resolved
}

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

function Check-TranscriptOwnership {
  # Keep the home and sessions boundary user-owned. Give only the disposable conversation data the legacy owner.
  $id = [guid]::ParseExact((Split-Path -Leaf $root).Substring('ave-owner-claim-'.Length), 'N').ToString('D')
  $profileDir = Join-Path $root 'profile'
  $folder = Join-Path $profileDir 'sessions'
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetSecurityDescriptorSddlForm("O:$($user)D:P(A;OICI;FA;;;$($user))(A;OICI;FA;;;SY)")
  [void][IO.Directory]::CreateDirectory($profileDir, $security)
  if ((Resolve-FixturePath $profileDir) -ine $profileDir) { throw 'Unexpected session fixture root' }
  [void][IO.Directory]::CreateDirectory($folder, $security)
  if ((Resolve-FixturePath $folder) -ine $folder) { throw 'Unexpected session fixture location' }
  foreach ($name in 'control',$id) {
    $path = Join-Path $folder ($name + '.jsonl')
    $stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.WriteByte(10) } finally { $stream.Dispose() }
    if ($name -eq 'control') { Set-FixtureOwner $path $user } else { Set-FixtureOwner $path $administrator }
  }
  $turn = Join-Path $folder $id
  $null = New-Item -ItemType Directory -Path $turn
  if ((Resolve-FixturePath $turn) -ine $turn) { throw 'Unexpected journal fixture location' }
  Set-FixtureOwner $turn $administrator
  foreach ($item in @(
      @{ path = (Join-Path $folder ($id + '.meta.json')); data = '{}' },
      @{ path = (Join-Path $turn 'turn-inflight.json'); data = '{"v":1,"startedAt":7}' }
  )) {
    $data = [Text.Encoding]::ASCII.GetBytes($item.data)
    $stream = [IO.File]::Open($item.path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($data, 0, $data.Length) } finally { $stream.Dispose() }
    Set-FixtureOwner $item.path $administrator
  }
  $env:AVE_CI_TRANSCRIPT_ID = $id
  $env:AVE_CI_TRANSCRIPT_DIR = $folder
  try {
    $result = Invoke-CapturedNative "transcript-owner" {
      & cargo test --offline --locked --manifest-path native/windows-path-kind/Cargo.toml --bin ave-path-kind -- --ignored --exact home::owned_tests::hosted_transcript_owners
    }
    if (-not ($result -match 'test result: ok\. 1 passed;')) { throw 'Hosted transcript test did not run' }
    Write-Output 'Hosted session owners, metadata, append, touch, journal directory, journal, archive, deletion and marker recovery verified. Non-elevated saves require a separate trial.'
  } finally {
    $env:AVE_CI_TRANSCRIPT_DIR = $null
    $env:AVE_CI_TRANSCRIPT_ID = $null
  }
}

function Set-FixtureOwner($path, $owner) {
  $null = Invoke-CapturedNative "icacls" { & $icacls $path /setowner "*$owner" /L /Q }
  if ([WindowsOwnerClaim]::Owner($path) -cne $owner) {
    Stop-NativeOperation "icacls" 0
  }
}

function Invoke-NativeRequest($helper, $arguments, $operation, $operand) {
  $hex = [BitConverter]::ToString([Text.Encoding]::Unicode.GetBytes($operand)).Replace('-', '')
  $frame = @(Invoke-CapturedNative "native-$operation" { "1 $operation $hex" | & $helper @arguments })
  if ($frame.Count -ne 3 -or $frame[0] -cne 'READY' -or $frame[2] -cne 'END 1') {
    Stop-NativeOperation "native-$operation" 0
  }
  try {
    return ConvertFrom-Json $frame[1]
  } catch {
    Stop-NativeOperation "native-$operation" 0
  }
}

function Get-PrincipalLabel($sid) {
  if ($sid -ceq $user) { return 'claimant' }
  if ($sid -ceq $administrator) { return 'administrators' }
  if ($sid -ceq $foreign) { return 'system' }
  return 'other'
}

function Get-ClaimFixtureObservation($descriptor) {
  $flags = $descriptor.ControlFlags
  $acl = $descriptor.DiscretionaryAcl
  $daclState = if (!($flags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclPresent)) {
    'absent'
  } elseif ($null -eq $acl) {
    'null'
  } elseif ($acl.Count -eq 0) {
    'empty'
  } else {
    'present'
  }
  $aces = @(for ($i = 0; $null -ne $acl -and $i -lt $acl.Count; $i++) {
    $ace = $acl[$i]
    $mask = $null
    $trustee = $null
    $trusteeLabel = 'none'
    if ($ace -is [Security.AccessControl.KnownAce]) {
      $mask = $ace.AccessMask
      $sid = $ace.SecurityIdentifier.Value
      $trusteeLabel = Get-PrincipalLabel $sid
      # Both fixtures share the inheritance source. Only the claimant is run-specific.
      $trustee = if ($trusteeLabel -ceq 'claimant') { $trusteeLabel } else { $sid }
    }
    [pscustomobject]@{
      type = [string]$ace.AceType
      flags = [int]$ace.AceFlags
      mask = $mask
      inherited = $ace.IsInherited
      trustee = $trustee
      trusteeLabel = $trusteeLabel
    }
  })
  return [pscustomobject]@{
    owner = Get-PrincipalLabel $descriptor.Owner.Value
    daclState = $daclState
    protected = [bool]($flags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected)
    autoInherited = [bool]($flags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclAutoInherited)
    aces = $aces
  }
}

function Read-Fixtures($paths) {
  $objects = [ordered]@{}
  foreach ($kind in $paths.Keys) {
    $reply = Invoke-NativeRequest $FactsHelper @('--executable-acl-facts') 'descriptor' $paths[$kind]
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new([Convert]::FromBase64String($reply.value), 0)
    $objects[$kind] = Get-ClaimFixtureObservation $descriptor
  }
  return $objects
}

function Compare-ClaimObservations($scenario, $old, $new) {
  $prefix = "Owner claim differs scenario=$scenario"
  if ($old.OwnerChanged -cne $new.OwnerChanged) {
    "$prefix object=batch field=ownerChanged index=0"
  }
  $outcomeCount = [Math]::Min($old.Outcomes.Count, $new.Outcomes.Count)
  if ($old.Outcomes.Count -ne $new.Outcomes.Count) {
    "$prefix object=batch field=outcomeCount index=$outcomeCount"
  }
  for ($i = 0; $i -lt $outcomeCount; $i++) {
    if ($old.Outcomes[$i] -cne $new.Outcomes[$i]) {
      "$prefix object=batch field=outcome index=$i"
    }
  }

  $objectIndex = 0
  foreach ($kind in $old.Objects.Keys) {
    $left = $old.Objects[$kind]
    $right = $new.Objects[$kind]
    foreach ($field in @('owner', 'daclState', 'protected', 'autoInherited')) {
      if ($left.$field -cne $right.$field) {
        "$prefix object=$kind field=$field index=$objectIndex"
      }
    }
    $aceCount = [Math]::Min($left.aces.Count, $right.aces.Count)
    if ($left.aces.Count -ne $right.aces.Count) {
      "$prefix object=$kind field=aceCount index=$aceCount"
    }
    for ($i = 0; $i -lt $aceCount; $i++) {
      $leftAce = $left.aces[$i]
      $rightAce = $right.aces[$i]
      foreach ($field in @('type', 'flags', 'mask', 'inherited')) {
        if ($leftAce.$field -cne $rightAce.$field) {
          "$prefix object=$kind field=$field index=$i"
        }
      }
      if ($leftAce.trustee -cne $rightAce.trustee) {
        "$prefix object=$kind field=trustee index=$i old=$($leftAce.trusteeLabel) new=$($rightAce.trusteeLabel)"
      }
    }
    $objectIndex++
  }
}

function Stop-ClaimAssertion([string]$message) {
  # Avoid the source path that PowerShell includes when it renders an uncaught throw.
  Write-Host $message
  throw 'Claim assertion failed'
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
      throw 'Unexpected package status'
    }
  }
  Write-Output 'Executable evidence differential passed for absent package (package-not-installed)'
}

function Invoke-Scenario($scenario, $implementation) {
  $base = Join-Path $root "$scenario-$implementation"
  $null = New-Item -ItemType Directory -Path $base
  $first = Join-Path $base 'first'
  $last = Join-Path $base 'last'
  $null = New-Item -ItemType File -Path $first, $last
  Set-FixtureOwner $first $administrator
  Set-FixtureOwner $last $administrator
  $observed = [ordered]@{ first = $first; last = $last }
  $targets = @($first, $last)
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
    $observed = [ordered]@{ file = $first; last = $last; directory = $directory; junction = $junction }
    $targets = @($first, $directory, $junction)
  }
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
  $objects = Read-Fixtures $observed
  return [pscustomobject]@{ Objects = $objects; Outcomes = $outcomes; OwnerChanged = $ownerChanged }
}

$operation = 'setup'
$scenario = 'none'
$implementation = 'none'
try {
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
  $managed = (Invoke-CapturedNative "baseline-source" { & git -C $repo show "${baseline}:src/shared/windows-owner-claim.ts" }) -join "`n"
  if ($managed -notmatch '(?s)WINDOWS_OWNER_CLAIM_SOURCE = `([^`]+)`;') {
    throw 'Baseline owner claim source is unavailable'
  }
  Add-Type -TypeDefinition $Matches[1]
  $oldSource = (Invoke-CapturedNative "baseline-batch" { & git -C $repo show "${baseline}:src/main/codex-executable-location.ts" }) -join "`n"
  $newSource = Get-Content -Raw -LiteralPath (Join-Path $repo 'src/main/codex-executable-location.ts')

  $oldBatch = Read-AdapterSection $oldSource '  "$claims = $null",' '  "$paths = @('

  $administrator = 'S-1-5-32-544'
  $foreign = 'S-1-5-18'
  $user = $identity.User.Value
  $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'

  $operation = 'new-item'
  $root = Join-Path $tempRoot ('ave-owner-claim-' + [guid]::NewGuid().ToString('N'))
  $null = New-Item -ItemType Directory -Path $root
  $resolvedRoot = Resolve-FixturePath $root
  if ($resolvedRoot -ine $root -or [IO.Path]::GetDirectoryName($resolvedRoot) -ine $tempRoot) {
    throw 'Fixture root must resolve to its original location directly under RUNNER_TEMP'
  }
  try {
    $operation = 'discovery-package-status'
    Compare-DiscoveryEvidence
    $operation = 'transcript-owner'
    Check-TranscriptOwnership
    $operation = 'scenario'
    foreach ($scenario in @('foreign', 'repeated', 'directory')) {
      $implementation = 'old'
      $old = Invoke-Scenario $scenario $implementation
      $implementation = 'new'
      $new = Invoke-Scenario $scenario $implementation
      $implementation = 'comparison'
      $differences = @(Compare-ClaimObservations $scenario $old $new)
      if ($differences.Count -ne 0) {
        Stop-ClaimAssertion ($differences -join "`n")
      }
      Write-Output "Owner claim differential passed for $scenario"
    }
  } finally {
    $previousOperation = $operation
    $operation = 'cleanup'
    # Unlink junctions before recursively removing their fixture roots.
    Get-ChildItem -LiteralPath $root -Directory | ForEach-Object {
      $junction = Join-Path $_.FullName 'junction'
      if (Test-Path -LiteralPath $junction) { [IO.Directory]::Delete($junction) }
    }
    $operation = 'remove-item'
    Remove-Item -LiteralPath $root -Recurse -Force
    $operation = $previousOperation
  }
} catch {
  $exitCode = 1
  if ($_.Exception.Data.Contains("operation")) {
    $operation = $_.Exception.Data["operation"]
    $exitCode = $_.Exception.Data["exitCode"]
    if ($null -eq $exitCode) { $exitCode = 'unavailable' }
  }
  Write-Host "Owner claim failed operation=$operation scenario=$scenario implementation=$implementation exit=$exitCode"
  foreach ($frame in ($_.ScriptStackTrace -split '\r?\n')) {
    if ($frame -cmatch '^at ([A-Za-z-]+|<ScriptBlock>), .*: line ([0-9]+)$') {
      Write-Host "at $($Matches[1]): line $($Matches[2])"
    }
  }
  exit 1
}
