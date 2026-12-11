[CmdletBinding()]
param([switch]$LaunchBackend)

$ErrorActionPreference = 'Stop'
# Never inherit an enabled face configuration from start.local.env or the shell.
$env:FACE_AUTH_ENABLED = 'false'
$env:FACE_AUTH_SERVICE_AVAILABLE = 'false'
$env:FACE_INTERNAL_TOKEN = $null
$env:FACE_INFERENCE_BASE_URL = $null
$env:FACE_MODEL_BUNDLE_VERSION = $null
$env:FACE_PREPROCESS_VERSION = $null
$env:FACE_POLICY_VERSION = $null

$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
try {
    . (Join-Path $PSScriptRoot 'face-tunnel-common.ps1')
    $paths = Get-FacePaths $root
    $runtime = Use-FaceLock $paths {
        $loaded = Initialize-FaceRuntime $paths
        if ($LaunchBackend) {
            try { Clear-FaceRuntimeFile $paths }
            catch { Write-Host '[face-tunnel] Could not fully clear the protected runtime file; use stop-face-tunnel.ps1 after stopping the backend.' }
        }
        $loaded
    }
    if ($LaunchBackend) {
        foreach ($name in $runtime.Keys) { [Environment]::SetEnvironmentVariable($name, $runtime[$name], 'Process') }
    }
    Write-Host "[face-tunnel] Face inference ready at $script:FaceBaseUrl."
} catch {
    $env:FACE_AUTH_ENABLED = 'false'
    $env:FACE_AUTH_SERVICE_AVAILABLE = 'false'
    $env:FACE_INTERNAL_TOKEN = $null
    $reason = switch ($_.Exception.Message) {
        'CREDENTIALS_MISSING' { 'Add your authorized key and approved known_hosts to tmp\ssh-yixun-face.' }
        'KNOWN_HOSTS_FORMAT' { 'known_hosts must contain one approved IPv4 and Ed25519 host key.' }
        'DATABASE_NOT_LOCAL' { 'Face auth requires a dedicated local MySQL JDBC URL without Spring configuration overrides.' }
        'SSH_UNAVAILABLE' { 'Enable the Windows OpenSSH Client optional feature.' }
        'SSH_TOKEN_FAILED' { 'SSH token retrieval failed; check authorization and access to the pinned IP.' }
        'SSH_TOKEN_FORMAT' { 'The SSH account returned an invalid internal token.' }
        'PORT_OCCUPIED' { 'Port 18870 is occupied by a process this project does not own.' }
        'PINNED_HOST_CHANGED' { 'The active tunnel uses a different approved IP; stop it before changing servers.' }
        'TUNNEL_NOT_LISTENING' { 'The SSH tunnel did not listen at 127.0.0.1:18870; see logs\yixun-face-tunnel.log.' }
        'SSH_TUNNEL_FAILED' { 'The SSH tunnel could not start or exited; see logs\yixun-face-tunnel.log.' }
        'SERVICE_NOT_READY' { 'Loopback health or readiness did not return 200 UP and 200 READY.' }
        'CLIENT_BUSY' { 'Another start or stop operation is still running.' }
        'PROCESS_UNVERIFIABLE' { 'The recorded PID could not be safely identified.' }
        'PID_FORMAT' { 'The protected tunnel PID record is malformed; inspect it before retrying.' }
        'UNSAFE_PATH' { 'A tunnel path has an unexpected file type or is a reparse point; use the original project paths.' }
        'PRIVATE_FILE_ACL' { 'A tunnel file does not have the required current-user-only permissions.' }
        'PRIVATE_FILE_FORMAT' { 'A protected tunnel file exceeds the maximum size; inspect it without sharing its contents.' }
        'RUNTIME_FILE_FORMAT' { 'The protected runtime file did not match the current tunnel settings; stop and retry the tunnel.' }
        'LOCAL_KEYS_FORMAT' { 'The local face key file is malformed; restore the original keys without regenerating them.' }
        'LOCAL_KEYS_CONFLICT' { 'The configured face keys do not match tmp\face-auth-local-keys.env. Restore the original matching configuration.' }
        'EXPLICIT_KEYS_FORMAT' { 'The configured face key version or material is invalid. Restore the original settings.' }
        'EXPLICIT_KEYS_INCOMPLETE' { 'The face key settings are incomplete. Restore the original version, template key and rate-limit key together.' }
        'LOCAL_KEYS_MISSING' { 'Restore the original face keys for this database. Set FACE_AUTH_LOCAL_DB_FRESH=true once only for a confirmed new, isolated database.' }
        default { 'Windows could not prepare the tunnel; check local files, permissions, and OpenSSH.' }
    }
    Write-Host "[face-tunnel] $reason"
    Write-Host '[face-tunnel] FACE_AUTH_ENABLED=false FACE_AUTH_SERVICE_AVAILABLE=false; password login remains available.'
}
if (!$LaunchBackend) { exit 0 }

# Keep secrets in the child environment. Maven's command line contains only public arguments.
Set-Location -LiteralPath $root
& (Join-Path $root 'mvnw.cmd') 'spring-boot:run' '-Dspring-boot.run.jvmArguments=-Djdk.httpclient.disableRetryConnect=true'
exit $LASTEXITCODE
