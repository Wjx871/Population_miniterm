[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-zA-Z_][a-zA-Z0-9_.-]*$')]
    [string]$UserName,

    [switch]$PublicFallback
)

$ErrorActionPreference = 'Stop'
$privateAddress = '100.105.79.96'
$publicAddress = '20.247.49.90'
$fingerprint = 'SHA256:Ap0EyLD8gSqbjC6f/bBFvLrOSzG4L1+VMMnK5YvR978'
$key = Join-Path $env:USERPROFILE '.ssh\yixun_azure_ed25519'
$knownHosts = Join-Path $env:USERPROFILE '.ssh\known_hosts'
if (!(Test-Path -LiteralPath $key -PathType Leaf) -or !(Test-Path -LiteralPath $knownHosts -PathType Leaf)) {
    throw 'Missing approved SSH identity or known_hosts'
}

# Both routes must authenticate the same host using the existing public-IP record.
$ssh = (Get-Command ssh.exe -CommandType Application).Source
$keygen = (Get-Command ssh-keygen.exe -CommandType Application).Source
$records = @(& $keygen -F $publicAddress -f $knownHosts)
if ($LASTEXITCODE -ne 0) { throw 'Approved SSH host key not found' }
$ed25519 = @($records | Where-Object { $_ -cmatch '^\S+\s+ssh-ed25519\s+\S+(?:\s|$)' })
if ($ed25519.Count -ne 1) { throw 'Require exactly one approved Ed25519 host key' }
$stamp = @($ed25519 | & $keygen -lf - -E sha256)
if ($LASTEXITCODE -ne 0 -or $stamp.Count -ne 1 -or ($stamp[0] -split '\s+')[1] -cne $fingerprint) {
    throw 'SSH host fingerprint mismatch'
}

$address = if ($PublicFallback) { $publicAddress } else { $privateAddress }
[pscustomobject]@{
    Address = $address
    Target = "$UserName@$address"
    Ssh = $ssh
    Options = @('-F', 'none', '-i', $key,
        '-o', 'Port=22', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
        '-o', 'StrictHostKeyChecking=yes', '-o', 'HostKeyAlgorithms=ssh-ed25519',
        '-o', "HostKeyAlias=$publicAddress", '-o', 'UserKnownHostsFile=~/.ssh/known_hosts',
        '-o', 'GlobalKnownHostsFile=none', '-o', 'UpdateHostKeys=no',
        '-o', 'ConnectTimeout=10', '-o', 'ConnectionAttempts=1')
}
