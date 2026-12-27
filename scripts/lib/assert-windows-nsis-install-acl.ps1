[CmdletBinding(DefaultParameterSetName = 'Installed')]
param(
  [Parameter(Mandatory, ParameterSetName = 'Installed')][string]$InstallDirectory,
  [Parameter(Mandatory, ParameterSetName = 'Installed')][string]$Uninstaller,
  [Parameter(Mandatory, ParameterSetName = 'Installed')][ValidateSet('x64', 'arm64')][string]$Architecture,
  [Parameter(Mandatory, ParameterSetName = 'Extraction')][string]$ExtractionDirectory,
  [Parameter(Mandatory, ParameterSetName = 'Extraction')][AllowEmptyString()][string]$ExpectedInstallingUserSid,
  [Parameter(ParameterSetName = 'Extraction')][ValidateSet('elevated', 'filtered')][string]$ExpectedRoute,
  [Parameter(Mandatory, ParameterSetName = 'FunctionsOnly')][switch]$FunctionsOnly
)

$ErrorActionPreference = 'Stop'
$trustedSids = @(
  'S-1-5-18',
  'S-1-5-32-544',
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
)
# File/directory mutation, delete, write DACL/owner, generic all and generic write.
$writeMask = 0x500D0156
function Assert-MutationProtectedPath([System.IO.FileSystemInfo]$item) {
  $path = $item.FullName
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    throw "Protected path is a reparse point: $path"
  }
  $acl = Get-Acl -LiteralPath $path
  $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  [pscustomobject]@{
    path = $path
    relativePath = if ($path.Equals($installRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
      '.'
    } elseif ($path.StartsWith("$installRoot\", [System.StringComparison]::OrdinalIgnoreCase)) {
      $path.Substring($installRoot.Length + 1)
    } else {
      $item.Name
    }
    attributes = $item.Attributes.ToString()
    ownerSid = $descriptor.Owner.Value
    sddl = $acl.Sddl
  } | ConvertTo-Json -Compress | Write-Output

  if ($descriptor.Owner.Value -notin $trustedSids -or $null -eq $descriptor.DiscretionaryAcl) {
    throw "Protected path has an untrusted owner or unrestricted DACL: $path"
  }
  foreach ($ace in $descriptor.DiscretionaryAcl) {
    if ($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback) {
      throw "Unsupported protected DACL entry: $path"
    }
    if ($ace.AceQualifier -eq 'AccessAllowed' -and
        -not ([int]$ace.AceFlags -band [int][System.Security.AccessControl.AceFlags]::InheritOnly) -and
        ($ace.AccessMask -band $writeMask) -and $ace.SecurityIdentifier.Value -notin $trustedSids) {
      throw "Protected path grants mutation rights to $($ace.SecurityIdentifier.Value): $path"
    }
  }
}
# Exclude only DELETE and FILE_DELETE_CHILD from the leaf mutation mask.
# On ancestors those rights can permit path replacement.
$extractionLeafMask = 0x500C0116
$extractionReplaceMask = 0x100D0040

function Get-CurrentTokenState {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $type = [Security.Principal.WindowsIdentity]
  $enum = $type.Assembly.GetType('System.Security.Principal.TokenInformationClass')
  $getTokenInfo = $type.GetMethod('GetTokenInformation', [Reflection.BindingFlags]'NonPublic,Static')
  if ($null -eq $enum -or $null -eq $getTokenInfo) {
    throw 'NSIS extraction route token mismatch: token elevation check unavailable'
  }
  $elevBuf = $getTokenInfo.Invoke($null, @($identity.AccessToken, [Enum]::ToObject($enum, 20)))
  $typeBuf = $getTokenInfo.Invoke($null, @($identity.AccessToken, [Enum]::ToObject($enum, 18)))
  try {
    $tokenIsElevated = [Runtime.InteropServices.Marshal]::ReadInt32($elevBuf.DangerousGetHandle()) -ne 0
    $elevationType = [Runtime.InteropServices.Marshal]::ReadInt32($typeBuf.DangerousGetHandle())
  } finally {
    if ($null -ne $elevBuf) { $elevBuf.Dispose() }
    if ($null -ne $typeBuf) { $typeBuf.Dispose() }
  }
  # Fail closed to elevated if TokenIsElevated is set, TokenElevationType is Full (2),
  # or the token has active Administrators / SYSTEM membership.
  $isElevated = $tokenIsElevated -or ($elevationType -eq 2) -or $isAdmin -or $identity.IsSystem
  return [pscustomobject]@{
    UserSid = $identity.User.Value
    IsElevated = [bool]$isElevated
    ElevationType = $elevationType
  }
}

function Assert-ExtractionEntryDescriptor(
  [string]$Path,
  [System.Security.AccessControl.RawSecurityDescriptor]$Descriptor,
  [bool]$IsLeaf,
  [string]$InstallingUserSid,
  [string]$ExpectedInstallingUserSid,
  [bool]$TokenIsElevated = $true,
  [string]$ExpectedRoute = ''
) {
  if (-not $InstallingUserSid) {
    throw "NSIS extraction probing user SID mismatch: missing probing TokenUser SID"
  }
  if (-not $ExpectedInstallingUserSid -or $InstallingUserSid -ne $ExpectedInstallingUserSid) {
    throw "NSIS extraction probing user SID mismatch: expected $ExpectedInstallingUserSid, got $InstallingUserSid"
  }
  # Decide the filtered route ONLY from the probe process's own token:
  # non-elevated token whose TokenUser equals ExpectedInstallingUserSid.
  $tokenRoute = if ($TokenIsElevated) { 'elevated' } else { 'filtered' }
  if ($ExpectedRoute -and $ExpectedRoute -ne $tokenRoute) {
    throw "NSIS extraction route token mismatch: expected $ExpectedRoute, got $tokenRoute"
  }
  if ($null -eq $Descriptor.DiscretionaryAcl) {
    throw "NSIS extraction path has an unrestricted DACL: $Path"
  }
  $isFilteredLeaf = $IsLeaf -and (-not $TokenIsElevated)
  $allowedOwners = @($trustedSids)
  # OWNER RIGHTS applies to the owner, whose SID is checked below.
  $exemptSids = $trustedSids + 'S-1-3-4'
  $mask = $extractionLeafMask
  if (-not $IsLeaf) {
    $mask = $extractionReplaceMask
    # Tolerate the installing user's TokenUser SID only on ancestors (both owner
    # and ACEs) for the "installing user's %TEMP% ancestor rename" accepted limit:
    # an owner can rewrite its own DACL, so it holds no more than the full access
    # it already has. The elevated leaf stays SY, BA or TrustedInstaller only.
    $allowedOwners += $InstallingUserSid
    $exemptSids += $InstallingUserSid
  } elseif ($isFilteredLeaf) {
    # Same-user extraction directory on the non-elevated route, closed by pin
    # plus held handle: the non-elevated uninstaller already runs as this user,
    # so tolerating only SY, BA or this exact TokenUser SID crosses no privilege
    # boundary. Every leaf ACE trustee must be SY, BA or this exact SID.
    $allowedOwners += $InstallingUserSid
  }
  if ($null -eq $Descriptor.Owner -or $Descriptor.Owner.Value -notin $allowedOwners) {
    throw "NSIS extraction path has an untrusted owner: $Path"
  }
  $filteredLeafTrustees = @('S-1-5-18', 'S-1-5-32-544', $InstallingUserSid)
  foreach ($ace in $Descriptor.DiscretionaryAcl) {
    if ($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback) {
      throw "Unsupported NSIS extraction DACL entry: $Path"
    }
    if ($isFilteredLeaf) {
      if ($ace.SecurityIdentifier.Value -notin $filteredLeafTrustees) {
        throw "NSIS extraction path grants leaf ACE to untrusted trustee $($ace.SecurityIdentifier.Value): $Path"
      }
      continue
    }
    if ($ace.AceQualifier -eq 'AccessAllowed' -and
        -not ([int]$ace.AceFlags -band [int][System.Security.AccessControl.AceFlags]::InheritOnly) -and
        ($ace.AccessMask -band $mask) -and $ace.SecurityIdentifier.Value -notin $exemptSids) {
      throw "NSIS extraction path grants mutation or replacement rights to $($ace.SecurityIdentifier.Value): $Path"
    }
  }
}

if ($PSCmdlet.ParameterSetName -eq 'FunctionsOnly') { return }

if ($PSCmdlet.ParameterSetName -eq 'Extraction') {
  $directory = Get-Item -LiteralPath $ExtractionDirectory -Force
  if (-not $directory.PSIsContainer) { throw 'NSIS extraction path is not a directory' }
  $chain = @(
    for ($item = $directory; $null -ne $item; $item = $item.Parent) {
      $acl = Get-Acl -LiteralPath $item.FullName
      [pscustomobject]@{ Item = $item; Acl = $acl }
      [pscustomobject]@{ path = $item.FullName; sddl = $acl.Sddl } |
        ConvertTo-Json -Compress | Write-Host
    }
  )
  $tokenState = Get-CurrentTokenState
  foreach ($entry in $chain) {
    $path = $entry.Item.FullName
    if ($entry.Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
      throw "NSIS extraction path crosses a reparse point: $path"
    }
    $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($entry.Acl.GetSecurityDescriptorBinaryForm(), 0)
    Assert-ExtractionEntryDescriptor -Path $path -Descriptor $descriptor -IsLeaf ($path -eq $directory.FullName) `
      -InstallingUserSid $tokenState.UserSid -ExpectedInstallingUserSid $ExpectedInstallingUserSid `
      -TokenIsElevated $tokenState.IsElevated -ExpectedRoute $ExpectedRoute
  }
  Write-Output '[windows-installer-smoke] protected NSIS extraction ACLs verified'
  exit 0
}

$installRoot = (Get-Item -LiteralPath $InstallDirectory -Force).FullName.TrimEnd('\', '/')
$requiredPaths = @(
  (Join-Path $InstallDirectory 'Ave.exe'),
  $Uninstaller,
  (Join-Path $InstallDirectory '.ave-nsis-per-machine-v1'),
  (Join-Path $InstallDirectory 'resources'),
  (Join-Path $InstallDirectory 'resources/app.asar'),
  (Join-Path $InstallDirectory 'resources/mxc'),
  (Join-Path $InstallDirectory "resources/mxc/$Architecture"),
  (Join-Path $InstallDirectory "resources/mxc/$Architecture/wxc-exec.exe")
)

# Check each directory before enumerating it so traversal cannot follow an
# installed junction. Every executable and every ancestor is checked in place.
$pending = [System.Collections.Generic.Stack[System.IO.FileSystemInfo]]::new()
$checkedPaths = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$pending.Push((Get-Item -LiteralPath $InstallDirectory -Force))
while ($pending.Count -gt 0) {
  $item = $pending.Pop()
  Assert-MutationProtectedPath $item
  [void]$checkedPaths.Add($item.FullName)
  if ($item.PSIsContainer) {
    foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Force) {
      if ($child.PSIsContainer -or $child.Extension -in '.exe', '.dll', '.node') {
        $pending.Push($child)
      }
    }
  }
}

foreach ($path in $requiredPaths) {
  $item = Get-Item -LiteralPath $path -Force
  if (-not $checkedPaths.Contains($item.FullName)) {
    Assert-MutationProtectedPath $item
  }
}
Write-Output '[windows-installer-smoke] protected install ACLs verified'
