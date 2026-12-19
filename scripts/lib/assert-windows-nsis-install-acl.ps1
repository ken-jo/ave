[CmdletBinding(DefaultParameterSetName = 'Installed')]
param(
  [Parameter(Mandatory, ParameterSetName = 'Installed')][string]$InstallDirectory,
  [Parameter(Mandatory, ParameterSetName = 'Installed')][string]$Uninstaller,
  [Parameter(Mandatory, ParameterSetName = 'Installed')][ValidateSet('x64', 'arm64')][string]$Architecture,
  [Parameter(Mandatory, ParameterSetName = 'Extraction')][string]$ExtractionDirectory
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
    } elseif ($path.StartsWith("$installRoot", [System.StringComparison]::OrdinalIgnoreCase)) {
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
  # Exclude only DELETE and FILE_DELETE_CHILD from the leaf mutation mask.
  # On ancestors those rights can permit path replacement.
  $leafMask = 0x500C0116
  $replaceMask = 0x100D0040
  $installingUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  foreach ($entry in $chain) {
    $path = $entry.Item.FullName
    if ($entry.Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
      throw "NSIS extraction path crosses a reparse point: $path"
    }
    $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($entry.Acl.GetSecurityDescriptorBinaryForm(), 0)
    if ($null -eq $descriptor.DiscretionaryAcl) {
      throw "NSIS extraction path has an unrestricted DACL: $path"
    }
    if ($descriptor.Owner.Value -notin $trustedSids) {
      throw "NSIS extraction path has an untrusted owner: $path"
    }
    # OWNER RIGHTS applies to the owner, whose SID was checked above.
    $exemptSids = $trustedSids + 'S-1-3-4'
    $mask = $leafMask
    if ($path -ne $directory.FullName) {
      $mask = $replaceMask
      # Tolerate the installing user's TokenUser SID only on ancestors for the
      # same-user %TEMP% parent rename limit. The leaf keeps its existing checks.
      $exemptSids += $installingUserSid
    }
    foreach ($ace in $descriptor.DiscretionaryAcl) {
      if ($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback) {
        throw "Unsupported NSIS extraction DACL entry: $path"
      }
      if ($ace.AceQualifier -eq 'AccessAllowed' -and
          -not ([int]$ace.AceFlags -band [int][System.Security.AccessControl.AceFlags]::InheritOnly) -and
          ($ace.AccessMask -band $mask) -and $ace.SecurityIdentifier.Value -notin $exemptSids) {
        throw "NSIS extraction path grants mutation or replacement rights to $($ace.SecurityIdentifier.Value): $path"
      }
    }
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
