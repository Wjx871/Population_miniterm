[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
try {
    . (Join-Path $PSScriptRoot 'face-tunnel-common.ps1')
    $paths = Get-FacePaths (Join-Path $PSScriptRoot '..\..')
    Use-FaceLock $paths {
        if (!(Test-Path -LiteralPath $paths.Tmp)) { return }
        Assert-FacePlainPath $paths.Tmp -Directory
        $owned = Get-FaceStateProcess $paths
        if ($owned) {
            $proc = $owned.Process
            try {
                if (!$proc.HasExited) { $proc.Kill() }
                if (!$proc.WaitForExit(3000)) { throw 'PROCESS_STOP_TIMEOUT' }
                Write-Host '[face-tunnel] Stopped the project SSH tunnel.'
            } finally { $proc.Dispose() }
        }
        # Clear runtime secrets before recycling the generated file. Keep the persistent keys and SSH credentials.
        Clear-FaceRuntimeFile $paths
        if (Test-Path -LiteralPath $paths.State) { Move-FacePrivateFileToRecycleBin $paths.State }
    }
    exit 0
} catch {
    Write-Host '[face-tunnel] Safe stop did not complete. Inspect the tunnel PID and protected runtime files.'
    exit 1
}
