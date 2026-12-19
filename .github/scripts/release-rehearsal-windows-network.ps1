[CmdletBinding(DefaultParameterSetName = 'Block')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Block')][string]$AppDirectory,
    [Parameter(Mandatory, ParameterSetName = 'Status')][switch]$Status,
    [Parameter(Mandatory, ParameterSetName = 'Restore')][switch]$Restore
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'The rehearsal firewall requires a disposable hosted runner'
}
$name = "Ave release rehearsal $env:GITHUB_RUN_ID"

function Write-NetworkStatus([string]$Phase) {
    $rules = @(Get-NetFirewallRule -PolicyStore ActiveStore -DisplayName $name -ErrorAction SilentlyContinue)
    $programs = @($rules | Get-NetFirewallApplicationFilter | ForEach-Object { $_.Program })
    $runner = @(Get-Process -Name Runner.Listener, Runner.Worker -ErrorAction SilentlyContinue |
        Select-Object ProcessName, Id)
    $profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore | Select-Object Name, Enabled)
    [ordered]@{
        phase = $Phase
        time = [DateTime]::UtcNow.ToString('o')
        profiles = $profiles
        programs = $programs
        runner = $runner
    } | ConvertTo-Json -Depth 4 -Compress
}

if ($Status) {
    Write-NetworkStatus 'status'
    return
}
if ($Restore) {
    try {
        Write-NetworkStatus 'before-restore'
    } finally {
        Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    }
    if (Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue) {
        throw 'Could not restore the runner firewall'
    }
    Write-NetworkStatus 'after-restore'
    return
}
if (Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { $_.Enabled -ne 'True' }) {
    throw 'The rehearsal requires active firewall profiles'
}
$directory = (Get-Item -LiteralPath $AppDirectory).FullName
if (-not (Test-Path -LiteralPath (Join-Path $directory 'Ave.exe') -PathType Leaf)) {
    throw 'The rehearsal firewall requires the packaged app executable'
}
# All non-loopback destinations, including link-local and IPv6.
$remote = @('0.0.0.0-126.255.255.255', '128.0.0.0-255.255.255.255', '::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
foreach ($exe in Get-ChildItem -LiteralPath $directory -Filter '*.exe' -File -Recurse) {
    $program = $exe.FullName
    $rule = New-NetFirewallRule -DisplayName $name -Direction Outbound -Action Block -Program $program -RemoteAddress $remote
    $active = Get-NetFirewallRule -PolicyStore ActiveStore -Name $rule.Name
    if ($active.Enabled -ne 'True' -or $active.Action -ne 'Block' -or $active.Direction -ne 'Outbound' -or
        ($active | Get-NetFirewallApplicationFilter).Program -ne $program) {
        throw "The rehearsal outbound block is missing for $program"
    }
}
Write-NetworkStatus 'block'
