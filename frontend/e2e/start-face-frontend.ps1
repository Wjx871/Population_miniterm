param([ValidateRange(1024,65535)][int]$Port = 5190, [ValidateRange(1024,65535)][int]$BackendPort = 8081)
$ErrorActionPreference = 'Stop'
$env:VITE_DEV_PORT = "$Port"
$env:VITE_BACKEND_TARGET = "http://127.0.0.1:$BackendPort"
$env:VITE_FACE_SYNTHETIC = 'true'
Push-Location (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
try { npm.cmd run dev -- --host 127.0.0.1 } finally { Pop-Location }
