param(
  [ValidateSet('M01','M02','M03','M04','M05','M06','M07','M08','M09','M10','M11','M12','M13','M14')]
  [string]$Scenario = 'M04',
  [ValidateRange(1024,65535)][int]$Port = 8081,
  [switch]$EightFrames,
  [string]$FaultRoute,
  [string]$FaultCode
)
$ErrorActionPreference = 'Stop'
$taskRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$env:FACE_MOCK_SHELL_ENABLED = 'true'
$env:FACE_MOCK_DEDICATED_ISOLATION = 'true'
$taskBytes = New-Object byte[] 48
$taskRng = [Security.Cryptography.RandomNumberGenerator]::Create()
try { $taskRng.GetBytes($taskBytes) } finally { $taskRng.Dispose() }
$env:FACE_MOCK_JWT_SECRET = [Convert]::ToBase64String($taskBytes)
$taskArguments = "--server.port=$Port --face.auth.mock-shell.scenario=$Scenario --spring.sql.init.schema-locations=file:src/test/resources/schema.sql"
if ($EightFrames) { $taskArguments += ' --face.auth.mock-shell.target-frames=8 --face.auth.mock-shell.capture-interval-ms=750 --face.auth.mock-shell.max-frames=8' }
if ($FaultRoute -or $FaultCode) {
  if ($FaultRoute -notmatch '^(STATUS|REAUTH|ENROLL|UPDATE|REVOKE|LOGIN_CHALLENGE|LOGIN)$' -or $FaultCode -notmatch '^[A-Z_]+$') { throw 'Use a documented route and error code.' }
  $taskArguments += " --face.auth.mock-shell.errors.$FaultRoute=$FaultCode"
}
Push-Location $taskRoot
try {
  & (Join-Path $taskRoot 'mvnw.cmd') test-compile spring-boot:run '-Dspring-boot.run.profiles=face-mock' '-Dspring-boot.run.useTestClasspath=true' "-Dspring-boot.run.arguments=$taskArguments"
} finally { Pop-Location; Remove-Item Env:FACE_MOCK_JWT_SECRET -ErrorAction SilentlyContinue }
