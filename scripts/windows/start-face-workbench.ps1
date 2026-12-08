[CmdletBinding()]
param(
    [switch]$PublicFallback,
    [switch]$NoBrowser,
    [string]$ConfigPath,
    [string]$StatePath,
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'face-workbench-common.ps1')
try {
    $settings = Get-WbSettings -ConfigPath $ConfigPath -StatePath $StatePath
    Invoke-WbStart -Settings $settings -PublicFallback:$PublicFallback -NoBrowser:$NoBrowser
    exit 0
} catch {
    Write-WbFailure $_
    exit 1
}
