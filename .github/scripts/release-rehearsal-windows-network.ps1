param([switch]$Restore)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'The rehearsal firewall requires a disposable hosted runner'
}
$name = "Ave release rehearsal $env:GITHUB_RUN_ID"
if ($Restore) {
    Remove-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
    if (Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue) {
        throw 'Could not restore the runner firewall'
    }
    exit
}
if (Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { $_.Enabled -ne 'True' }) {
    throw 'The rehearsal requires active firewall profiles'
}
# All non-loopback destinations, including link-local and IPv6.
$remote = @('0.0.0.0-126.255.255.255', '128.0.0.0-255.255.255.255', '::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
New-NetFirewallRule -DisplayName $name -Direction Outbound -Action Block -RemoteAddress $remote | Out-Null
if (-not (Get-NetFirewallRule -PolicyStore ActiveStore -DisplayName $name -ErrorAction Stop)) {
    throw 'The rehearsal outbound block is missing from the active policy'
}
