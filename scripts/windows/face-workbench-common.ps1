# Windows PowerShell 5.1/PowerShell 7. Keep this source ASCII (UTF-8 without BOM).
$script:WbRepo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$script:WbPackage = 'services/face-auth/tools/p2_d4_diagnostics'
$script:WbSourceNames = @('__init__.py', 'diagnostic_evaluator.py', 'diag_server.py', 'identity_matcher.py')
$script:WbCommit = '98d8ae3b5cf9244079a7b19ad2fcb082f3c8e07f'
$script:WbDiagnosticRuleStrict = 'p2-d4-strict-same-frame-v1'
$script:WbDiagnosticRulePose = 'p2-f-r03-pose-diagnostic-v1'
$script:WbDiagnosticRuleVersion = $script:WbDiagnosticRulePose
$script:WbExpectedSourceHashes = [ordered]@{
    '__init__.py' = '3656ac260542ae029a6fcd6a40209aadf72b4cad3f5404ed2d3e6a12cd6411d5'
    'diagnostic_evaluator.py' = '66073cd82bffa181b2ec8b9f060a04cb41e23ae9064eadbf88c50520d9221bce'
    'diag_server.py' = '3d6cde86463e0218c3e0fb9ba5c9c5cb2787e37cddf2c1047acee38e090cf56e'
    'identity_matcher.py' = '039a3809709f99224143c63ba75bf357ffe7b8f306d81d99e8730ec3e5b339fa'
}
$script:WbPrivate = '100.105.79.96'
$script:WbPublic = '20.247.49.90'
$script:WbRemoteName = 'yixun-face-auth-p2-d4-diag'
$script:WbImage = 'sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d'
$script:WbModelPins = @(
    'face_detection_yunet_2023mar.onnx 232589 8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'
    'face_recognition_sface_2021dec.onnx 38696353 0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79'
    'minifasnet_v1se.onnx 1742705 6be38f400148acbdcab7dd8f0bea0896f109421104b1c8cb50b4afd4d01397e5'
    'minifasnet_v2.onnx 1743537 be6bcfaf3761382444f15cde7a8291692be51d63a24f85c0d02ee27857bde7fe'
    'manifest.json 1708 02c5d967ad778bff03448a83fe688c8bfaed19527ef1a31dbfb9c93ac94335d5'
)
$script:WbModelHashes = [ordered]@{}
foreach ($pin in $script:WbModelPins) {
    $model, $bytes, $digest = $pin.Split(' ')
    $script:WbModelHashes[$model] = $digest
}
$script:WbUtf8 = New-Object Text.UTF8Encoding($false, $true)

function Stop-WbWith {
    param([string]$Code)
    throw [InvalidOperationException]::new("WB_$Code")
}

function Get-WbErrorCode {
    param($Record)
    if ($Record.Exception.Message -cmatch '^WB_[A-Z][A-Z_0-9]{1,72}$') { return $Record.Exception.Message }
    return 'WB_UNEXPECTED_ERROR'
}

function Write-WbFailure {
    param($Record)
    $code = Get-WbErrorCode $Record
    Write-Host "[FAIL] face-workbench: $code" -ForegroundColor Red
    switch ($code) {
        'WB_HOST_KEY_UNVERIFIED' { Write-Host 'Inspect the approved identity and pinned Ed25519 known_hosts record. Do not accept a new key.' }
        { $_ -in @('WB_SSH_UNREACHABLE', 'WB_TAILSCALE_OFFLINE', 'WB_TAILSCALE_EXE_NOT_FOUND') } {
            Write-Host 'Check the selected SSH route, Tailscale, and whether the VM is already off (normal 03:00 stop).'
            Write-Host 'Diagnostics: tailscale status; tailscale ping --c=5 --until-direct=false 100.105.79.96; tailscale netcheck; Find-NetRoute -RemoteIPAddress 100.105.79.96.'
            Write-Host 'An authorized public route requires an explicit -PublicFallback. Do not change routing or firewall settings.'
        }
        'WB_RECOVERY_REQUIRED' { Write-Host 'Run stop-face-workbench again with the same state path and an authorized route. Preserve the state and do not stop unrelated processes.' }
        'WB_DIAGNOSTIC_VERSION_CONFLICT' {
            Write-Host "Expected frozen commit $script:WbCommit and diagnostic rule $script:WbDiagnosticRuleVersion."
            Write-Host 'If an existing workbench is running, run stop-face-workbench.bat with the same configuration and state paths before starting again.'
            Write-Host 'Remove the old frozenDiagCommit and diagnosticRuleVersion overrides from config.json, or set them to the expected values. Do not edit runtime-state.json.'
        }
        'WB_SOURCE_HASH_MISMATCH' {
            Write-Host "The four diagnostic sources must match the SHA-256 pins for $script:WbCommit ($script:WbDiagnosticRuleVersion)."
            Write-Host 'Verify the frozen commit and repository objects before retrying. Do not use working-tree files or change the pins.'
        }
    }
}

function Get-WbLocalPath {
    param([string]$Path, [switch]$OutsideRepo)
    if ([string]::IsNullOrWhiteSpace($Path)) { Stop-WbWith 'INVALID_PATH' }
    try {
        $pathFull = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path))
    } catch { Stop-WbWith 'INVALID_PATH' }
    if ($pathFull -cnotmatch '^[a-zA-Z]:\\[^:*?"<>|]*$') { Stop-WbWith 'INVALID_PATH' }
    foreach ($segment in $pathFull.Substring(3).Split('\')) {
        if ($segment.EndsWith(' ') -or $segment.EndsWith('.') -or $segment -match '^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)') {
            Stop-WbWith 'INVALID_PATH'
        }
    }
    if ($OutsideRepo -and ($pathFull.Equals($script:WbRepo, [StringComparison]::OrdinalIgnoreCase) -or
        $pathFull.StartsWith(($script:WbRepo + '\'), [StringComparison]::OrdinalIgnoreCase))) {
        Stop-WbWith 'PATH_IN_REPOSITORY'
    }
    $part = $pathFull
    while ($part) {
        try {
            $attributes = [IO.File]::GetAttributes($part)
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) { Stop-WbWith 'PATH_REPARSE_POINT' }
        } catch [IO.FileNotFoundException] {
        } catch [IO.DirectoryNotFoundException] {}
        $part = [IO.Path]::GetDirectoryName($part)
    }
    return $pathFull
}

function Assert-WbFields {
    param($Value, [string[]]$Allowed, [switch]$Complete, [string]$Code = 'INVALID_STATE')
    if ($null -eq $Value -or ($Value -isnot [pscustomobject] -and $Value -isnot [System.Collections.IDictionary])) {
        Stop-WbWith $Code
    }
    $fields = if ($Value -is [System.Collections.IDictionary]) { @($Value.Keys) } else { @($Value.PSObject.Properties.Name) }
    foreach ($field in $fields) { if ($Allowed -cnotcontains $field) { Stop-WbWith $Code } }
    if ($Complete -and $fields.Count -ne $Allowed.Count) { Stop-WbWith $Code }
}

function Test-WbInt {
    param($Value, [long]$Min, [long]$Max)
    return (($Value -is [int] -or $Value -is [long]) -and $Value -ge $Min -and $Value -le $Max)
}

function Test-WbDiagnosticRule {
    param($Value)
    return ($Value -is [string] -and $Value -cin @($script:WbDiagnosticRuleStrict, $script:WbDiagnosticRulePose))
}

function Read-WbJson {
    param([string]$Path, [string]$Code)
    try {
        if ([IO.FileInfo]::new($Path).Length -gt 32768) { Stop-WbWith $Code }
        $body = [IO.File]::ReadAllText($Path, $script:WbUtf8)
        if ($body -cnotmatch '^\s*\{') { Stop-WbWith $Code }
        return (ConvertFrom-Json -InputObject $body -ErrorAction Stop)
    } catch { Stop-WbWith $Code }
}

function Get-WbSettings {
    param([string]$ConfigPath, [string]$StatePath)
    if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { Stop-WbWith 'LOCALAPPDATA_REQUIRED' }
    $root = Get-WbLocalPath (Join-Path $env:LOCALAPPDATA 'yixun\face-workbench') -OutsideRepo
    $explicitConfig = -not [string]::IsNullOrWhiteSpace($ConfigPath)
    $explicitState = -not [string]::IsNullOrWhiteSpace($StatePath)
    if (!$explicitConfig) { $ConfigPath = Join-Path $root 'config.json' }
    if (!$explicitState) { $StatePath = Join-Path $root 'runtime-state.json' }
    $configFile = Get-WbLocalPath $ConfigPath -OutsideRepo
    $stateFile = Get-WbLocalPath $StatePath -OutsideRepo
    $lockFile = Get-WbLocalPath $(if ($stateFile -ieq (Join-Path $root 'runtime-state.json')) {
        Join-Path $root 'runtime.lock'
    } else { $stateFile + '.lock' }) -OutsideRepo
    if ($configFile -in @($stateFile, $lockFile) -or $stateFile -ieq $lockFile -or
        [IO.Directory]::Exists($configFile) -or [IO.Directory]::Exists($stateFile) -or [IO.Directory]::Exists($lockFile)) {
        Stop-WbWith 'INVALID_RUNTIME_PATHS'
    }
    $config = [ordered]@{
        sshUser = 'azureuser'; bridgePort = 8766; tunnelPort = 8879; remoteDiagPort = 8879
        defaultSessionTtlMin = 240; defaultMaxTrials = 200; frozenDiagCommit = $script:WbCommit
        diagnosticRuleVersion = $script:WbDiagnosticRuleVersion
        tailscaleExe = $null; evidenceDir = $null
    }
    if ([IO.File]::Exists($configFile)) {
        $loaded = Read-WbJson $configFile 'INVALID_CONFIG'
        Assert-WbFields $loaded @($config.Keys) -Code 'INVALID_CONFIG_FIELD'
        foreach ($property in $loaded.PSObject.Properties) { $config[$property.Name] = $property.Value }
    } elseif ($explicitConfig) { Stop-WbWith 'CONFIG_NOT_FOUND' }
    if ($config.sshUser -isnot [string] -or $config.sshUser -cnotmatch '^[a-zA-Z_][a-zA-Z0-9_.-]{0,31}$' -or
        $config.frozenDiagCommit -isnot [string] -or $config.frozenDiagCommit -cnotmatch '^[a-f0-9]{40}$' -or
        !(Test-WbDiagnosticRule $config.diagnosticRuleVersion) -or
        !(Test-WbInt $config.bridgePort 1024 65535) -or !(Test-WbInt $config.tunnelPort 1024 65535) -or
        !(Test-WbInt $config.remoteDiagPort 1024 65535) -or $config.remoteDiagPort -eq 8870 -or
        $config.bridgePort -eq $config.tunnelPort -or
        !(Test-WbInt $config.defaultSessionTtlMin 5 720) -or !(Test-WbInt $config.defaultMaxTrials 1 500)) {
        Stop-WbWith 'INVALID_CONFIG_VALUE'
    }
    if ($null -ne $config.tailscaleExe) {
        if ($config.tailscaleExe -isnot [string]) { Stop-WbWith 'INVALID_CONFIG_VALUE' }
        $config.tailscaleExe = Get-WbLocalPath $config.tailscaleExe
        if ([IO.Path]::GetFileName($config.tailscaleExe) -ine 'tailscale.exe' -or ![IO.File]::Exists($config.tailscaleExe)) {
            Stop-WbWith 'TAILSCALE_EXE_NOT_FOUND'
        }
    }
    if ($null -ne $config.evidenceDir) {
        if ($config.evidenceDir -isnot [string]) { Stop-WbWith 'INVALID_CONFIG_VALUE' }
        $config.evidenceDir = Get-WbLocalPath $config.evidenceDir -OutsideRepo
        if ($config.evidenceDir -in @($configFile, $stateFile, $lockFile) -or [IO.File]::Exists($config.evidenceDir)) {
            Stop-WbWith 'INVALID_EVIDENCE_PATH'
        }
    } else {
        $null = Get-WbLocalPath (Join-Path $env:LOCALAPPDATA 'yixun\p2-d4-evidence\exploratory') -OutsideRepo
    }
    return [pscustomobject]@{ Config = [pscustomobject]$config; ConfigPath = $configFile; StatePath = $stateFile; LockPath = $lockFile }
}

function Open-WbLock {
    param($Settings)
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Settings.LockPath))
    $path = Get-WbLocalPath $Settings.LockPath -OutsideRepo
    try {
        # Retain the empty lock file: FileShare.None is the lock, so no stale lock deletion.
        return [IO.File]::Open($path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    } catch [IO.IOException] { Stop-WbWith 'RUNTIME_LOCK_BUSY' }
}

function Save-WbState {
    param($Settings, $State)
    $State.updatedAtUtc = [DateTime]::UtcNow.ToString('o')
    Assert-WbState $State
    $destination = Get-WbLocalPath $Settings.StatePath -OutsideRepo
    $temp = $destination + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    $stream = $null
    try {
        $stream = [IO.File]::Open($temp, [IO.FileMode]::CreateNew)
        try {
            $buffer = $script:WbUtf8.GetBytes((ConvertTo-Json -InputObject $State -Depth 7) + [char]10)
            $stream.Write($buffer, 0, $buffer.Length)
            $stream.Flush($true)
        } finally { $stream.Dispose() }
        if ([IO.File]::Exists($destination)) {
            [IO.File]::Replace($temp, $destination, [System.Management.Automation.Language.NullString]::Value)
        } else { [IO.File]::Move($temp, $destination) }
    } finally {
        if ($stream -and [IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
    }
}

function Get-WbState {
    param($Settings)
    $path = Get-WbLocalPath $Settings.StatePath -OutsideRepo
    if (![IO.File]::Exists($path)) { return $null }
    $s = Read-WbJson $path 'INVALID_STATE'
    Assert-WbState $s
    return $s
}

function Test-WbEvidenceId {
    param($Value)
    return ($Value -is [string] -and $Value -cmatch '^(?:exploratory/)?p2-d4-exploratory-[0-9T\-]+Z-[a-f0-9]{8}\.jsonl$')
}

function Assert-WbState {
    param($s)
    $fields = @('schemaVersion', 'status', 'runId', 'startedAtUtc', 'updatedAtUtc', 'route',
        'sshUser', 'bridgePort', 'tunnelPort', 'remoteDiagPort', 'frozenDiagCommit', 'sourceHashes',
        'repoRoot', 'remoteAddress', 'publicFallback', 'remoteHostName', 'expectedImageId', 'modelHashes',
        'controlPipe', 'evidenceId', 'remote', 'bridge', 'tunnel', 'lastIssue')
    $stateFields = if ($s -is [System.Collections.IDictionary]) { @($s.Keys) } else { @($s.PSObject.Properties.Name) }
    if ($stateFields -ccontains 'diagnosticRuleVersion') {
        $fields += 'diagnosticRuleVersion'
        if ($null -ne $s.diagnosticRuleVersion -and !(Test-WbDiagnosticRule $s.diagnosticRuleVersion)) {
            Stop-WbWith 'INVALID_STATE'
        }
    }
    Assert-WbFields $s $fields -Complete
    if ($s.schemaVersion -ne 1 -or $s.status -cnotin @('STARTING', 'RUNNING', 'STOPPING', 'RECOVERY_REQUIRED', 'STOPPED') -or
        $s.runId -cnotmatch '^[a-f0-9]{32}$' -or $s.route -cnotin @('TAILSCALE', 'PUBLIC_FALLBACK') -or
        $s.repoRoot -ine $script:WbRepo -or $s.remoteHostName -cne 'yixun-face-auth' -or $s.expectedImageId -cne $script:WbImage -or
        $s.publicFallback -isnot [bool] -or $s.publicFallback -ne ($s.route -ceq 'PUBLIC_FALLBACK') -or
        $s.remoteAddress -cne $(if ($s.publicFallback) { $script:WbPublic } else { $script:WbPrivate }) -or
        $s.controlPipe -cne ('yixun-face-bridge-' + $s.runId) -or
        ($null -ne $s.evidenceId -and !(Test-WbEvidenceId $s.evidenceId)) -or
        ($s.status -ceq 'RUNNING' -and (!$s.evidenceId -or !$s.bridge.pid -or !$s.tunnel.pid -or !$s.remote.containerId)) -or
        $s.sshUser -cnotmatch '^[a-zA-Z_][a-zA-Z0-9_.-]{0,31}$' -or
        $s.frozenDiagCommit -cnotmatch '^[a-f0-9]{40}$' -or
        !(Test-WbInt $s.bridgePort 1024 65535) -or !(Test-WbInt $s.tunnelPort 1024 65535) -or
        !(Test-WbInt $s.remoteDiagPort 1024 65535) -or $s.remoteDiagPort -eq 8870 -or $s.bridgePort -eq $s.tunnelPort -or
        ($null -ne $s.lastIssue -and $s.lastIssue -cnotmatch '^WB_[A-Z][A-Z_0-9]{1,72}$')) { Stop-WbWith 'INVALID_STATE' }
    foreach ($stamp in @($s.startedAtUtc, $s.updatedAtUtc)) {
        try { $null = [DateTimeOffset]::Parse($stamp) } catch { Stop-WbWith 'INVALID_STATE' }
    }
    Assert-WbFields $s.modelHashes @($script:WbModelHashes.Keys) -Complete
    foreach ($modelName in $script:WbModelHashes.Keys) {
        if ($s.modelHashes.PSObject.Properties[$modelName].Value -cne $script:WbModelHashes[$modelName]) { Stop-WbWith 'INVALID_STATE' }
    }
    Assert-WbFields $s.remote @('containerName', 'containerId', 'stagePath', 'stagePhase', 'launchPending', 'formalSnapshot') -Complete
    if ($s.remote.containerName -cne $script:WbRemoteName -or $s.remote.stagePath -cne (Get-WbRemoteStage $s) -or
        $s.remote.stagePhase -cnotin @('NONE', 'PENDING', 'UPLOADED') -or $s.remote.launchPending -isnot [bool] -or
        ($null -ne $s.remote.containerId -and $s.remote.containerId -cnotmatch '^[a-f0-9]{64}$') -or
        ($null -ne $s.remote.formalSnapshot -and !(Test-WbFormal $s.remote.formalSnapshot))) {
        Stop-WbWith 'INVALID_STATE'
    }
    if ($null -ne $s.sourceHashes) {
        Assert-WbFields $s.sourceHashes $script:WbSourceNames -Complete
        foreach ($p in $s.sourceHashes.PSObject.Properties) {
            if ($p.Value -cnotmatch '^[a-f0-9]{64}$') { Stop-WbWith 'INVALID_STATE' }
        }
    }
    if ($s.remote.stagePhase -cne 'NONE' -and (!$s.sourceHashes -or !$s.remote.formalSnapshot) -or
        $s.remote.launchPending -and $s.remote.stagePhase -cne 'UPLOADED' -or
        !$s.remote.launchPending -and ($s.remote.containerId -or $s.bridge -or $s.tunnel)) { Stop-WbWith 'INVALID_STATE' }
    foreach ($proc in @($s.bridge, $s.tunnel)) {
        if ($null -eq $proc) { continue }
        Assert-WbFields $proc @('exePath', 'commandSha256', 'pid', 'startUtcTicks') -Complete
        if ($proc.exePath -cnotmatch '^[a-zA-Z]:\\[^:*?"<>|]+\.exe$' -or $proc.commandSha256 -cnotmatch '^[a-f0-9]{64}$' -or
            ($null -ne $proc.pid -and (!(Test-WbInt $proc.pid 1 ([int]::MaxValue)) -or
                !(Test-WbInt $proc.startUtcTicks 1 ([long]::MaxValue)))) -or
            ($null -eq $proc.pid -and $null -ne $proc.startUtcTicks)) { Stop-WbWith 'INVALID_STATE' }
    }
}

function Get-WbRemoteStage {
    param($State)
    return ('p2-d4-stage/run-' + $State.runId + '/tools/p2_d4_diagnostics')
}

function Test-WbFormal {
    param([string]$Value)
    return ($Value -ceq 'ABSENT' -or $Value -cmatch '^[a-f0-9]{64}\|[a-z]+\|\d+\|[0-9TZ.:\-]+\|\d+\|[a-z]+\|sha256:[a-f0-9]{64}$')
}

function New-WbState {
    param($Config, [switch]$PublicFallback)
    $s = [pscustomobject]@{
        schemaVersion = 1; status = 'STARTING'; runId = [guid]::NewGuid().ToString('N')
        startedAtUtc = [DateTime]::UtcNow.ToString('o'); updatedAtUtc = $null
        route = $(if ($PublicFallback) { 'PUBLIC_FALLBACK' } else { 'TAILSCALE' })
        remoteAddress = $(if ($PublicFallback) { $script:WbPublic } else { $script:WbPrivate })
        publicFallback = [bool]$PublicFallback; remoteHostName = 'yixun-face-auth'; repoRoot = $script:WbRepo
        expectedImageId = $script:WbImage; modelHashes = [pscustomobject]$script:WbModelHashes
        sshUser = $Config.sshUser; bridgePort = $Config.bridgePort; tunnelPort = $Config.tunnelPort
        remoteDiagPort = $Config.remoteDiagPort; frozenDiagCommit = $Config.frozenDiagCommit; sourceHashes = $null
        diagnosticRuleVersion = $Config.diagnosticRuleVersion
        remote = [pscustomobject]@{
            containerName = $script:WbRemoteName; containerId = $null; stagePath = $null
            stagePhase = 'NONE'; launchPending = $false; formalSnapshot = $null
        }
        bridge = $null; tunnel = $null; lastIssue = $null; evidenceId = $null; controlPipe = $null
    }
    $s.controlPipe = 'yixun-face-bridge-' + $s.runId
    $s.remote.stagePath = Get-WbRemoteStage $s
    return $s
}

function Get-WbToken {
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $bytes = New-Object byte[] 32
    try {
        $rng.GetBytes($bytes)
        return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    } finally { [Array]::Clear($bytes, 0, $bytes.Length); $rng.Dispose() }
}

function ConvertTo-WbWindowsArg {
    param([AllowEmptyString()][string]$Value)
    if ($Value -and $Value -notmatch '[\s"]') { return $Value }
    # Windows CRT quoting: double backslashes before quotes and a closing quote.
    return '"' + (($Value -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}

function New-WbProcessInfo {
    param([string]$Exe, [string[]]$Arguments, [switch]$Detached)
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $Exe
    $info.Arguments = (@($Arguments | ForEach-Object { ConvertTo-WbWindowsArg $_ }) -join ' ')
    $info.WorkingDirectory = $script:WbRepo
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    $info.EnvironmentVariables.Remove('FACE_DIAG_TOKEN')
    if ([IO.Path]::GetFileName($Exe) -ieq 'node.exe') {
        $info.EnvironmentVariables.Remove('NODE_OPTIONS')
        $info.EnvironmentVariables.Remove('NODE_PATH')
    }
    if (!$Detached) {
        $info.RedirectStandardInput = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $info.StandardOutputEncoding = $script:WbUtf8
        $info.StandardErrorEncoding = $script:WbUtf8
        if ($info.PSObject.Properties['StandardInputEncoding']) { $info.StandardInputEncoding = $script:WbUtf8 }
    }
    return $info
}

function Invoke-WbCapture {
    param([string]$Exe, [string[]]$Arguments, [AllowNull()][string]$InputLine = $null, [int]$TimeoutSec = 35)
    $info = New-WbProcessInfo $Exe $Arguments
    if (!$info.PSObject.Properties['StandardInputEncoding'] -and [Console]::InputEncoding.GetPreamble().Length) {
        # .NET Framework chooses Console.InputEncoding and writes its preamble at
        # Process.Start, even if the caller subsequently writes raw stdin bytes.
        $originalInputEncoding = [Console]::InputEncoding
        [Console]::InputEncoding = $script:WbUtf8
        try { $proc = [Diagnostics.Process]::Start($info) }
        finally { [Console]::InputEncoding = $originalInputEncoding }
    } else { $proc = [Diagnostics.Process]::Start($info) }
    try {
        $stdout = $proc.StandardOutput.ReadToEndAsync()
        $stderr = $proc.StandardError.ReadToEndAsync()
        if (![string]::IsNullOrEmpty($InputLine)) {
            # Write directly, with LF and no BOM; do not copy any secret to argv.
            $inputBytes = $script:WbUtf8.GetBytes($InputLine + [char]10)
            try { $proc.StandardInput.BaseStream.Write($inputBytes, 0, $inputBytes.Length) }
            finally { [Array]::Clear($inputBytes, 0, $inputBytes.Length) }
        }
        $proc.StandardInput.Close()
        if (!$proc.WaitForExit($TimeoutSec * 1000)) {
            $proc.Kill()
            Stop-WbWith 'COMMAND_TIMEOUT'
        }
        if (!$stdout.Wait(5000) -or !$stderr.Wait(5000)) { Stop-WbWith 'COMMAND_TIMEOUT' }
        return [pscustomobject]@{ Code = $proc.ExitCode; Text = $stdout.Result.Trim() }
    } finally {
        if (!$proc.HasExited) { $proc.Kill() }
        $proc.Dispose()
    }
}

function Get-WbCommandHash {
    param([string]$Command)
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($algorithm.ComputeHash($script:WbUtf8.GetBytes($Command))).Replace('-', '').ToLowerInvariant()) }
    finally { $algorithm.Dispose() }
}

function Get-WbProcessPlan {
    param([string]$Exe, [string[]]$Arguments)
    $info = New-WbProcessInfo $Exe $Arguments -Detached
    $command = '"' + $Exe + '"' + $(if ($info.Arguments) { ' ' + $info.Arguments } else { '' })
    return [pscustomobject]@{ exePath = $Exe; commandSha256 = (Get-WbCommandHash $command); pid = $null; startUtcTicks = $null }
}

function Get-WbCimProcess {
    param([string]$Filter)
    return Get-CimInstance Win32_Process -Filter $Filter -ErrorAction Stop
}

function Find-WbOwnedProcess {
    param($Identity)
    if (!$Identity) { return $null }
    # For a pending spawn, search only this executable and the exact run-specific command hash.
    $filter = if ($Identity.pid) { 'ProcessId=' + $Identity.pid } else {
        "Name='" + [IO.Path]::GetFileName($Identity.exePath).Replace("'", "''") + "'"
    }
    $candidates = @(Get-WbCimProcess $filter | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath -ieq $Identity.exePath -and $_.CommandLine -and
            (Get-WbCommandHash $_.CommandLine) -ceq $Identity.commandSha256
    })
    if ($candidates.Count -gt 1) { Stop-WbWith 'PROCESS_OWNERSHIP_AMBIGUOUS' }
    if (!$candidates.Count) { return $null }
    try { $proc = [Diagnostics.Process]::GetProcessById([int]$candidates[0].ProcessId) }
    catch [ArgumentException] { return $null }
    try {
        # Holding a process handle prevents PID reuse between verification and termination.
        $null = $proc.Handle
        if ($proc.HasExited) { $proc.Dispose(); return $null }
        $ticks = $proc.StartTime.ToUniversalTime().Ticks
        if ($Identity.startUtcTicks -and $Identity.startUtcTicks -ne $ticks) { $proc.Dispose(); return $null }
        $cimTicks = $candidates[0].CreationDate.ToUniversalTime().Ticks
        if ([math]::Abs($ticks - $cimTicks) -ge 10) { $proc.Dispose(); return $null }
        return $proc
    } catch { $proc.Dispose(); throw }
}

function Start-WbOwnedProcess {
    param($Plan, [string[]]$Arguments, [AllowNull()][string]$Secret = $null)
    $info = New-WbProcessInfo $Plan.exePath $Arguments -Detached
    if ($Secret) { $info.EnvironmentVariables['FACE_DIAG_TOKEN'] = $Secret }
    try { $proc = [Diagnostics.Process]::Start($info) }
    finally { $info.EnvironmentVariables.Remove('FACE_DIAG_TOKEN') }
    try {
        if ($proc.HasExited) { Stop-WbWith 'CHILD_EXITED' }
        $Plan.pid = $proc.Id
        $Plan.startUtcTicks = $proc.StartTime.ToUniversalTime().Ticks
        $owned = Find-WbOwnedProcess $Plan
        if (!$owned) { Stop-WbWith 'PROCESS_OWNERSHIP_UNVERIFIED' }
        $owned.Dispose()
    } finally { $proc.Dispose() }
}

function New-WbSourceExport {
    param($State, [switch]$Recovery)
    $git = (Get-Command git.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $exportId = if ($Recovery) { [guid]::NewGuid().ToString('N') } else { $State.runId }
    $root = Get-WbLocalPath (Join-Path ([IO.Path]::GetTempPath()) ('yixun-face-workbench-' + $exportId)) -OutsideRepo
    if ([IO.Directory]::Exists($root) -or [IO.File]::Exists($root)) { Stop-WbWith 'SOURCE_TEMP_EXISTS' }
    $null = [IO.Directory]::CreateDirectory($root)
    $zip = Join-Path $root 'diagnostics.zip'
    $expanded = Join-Path $root 'src'
    $gitPaths = @($script:WbSourceNames | ForEach-Object { $script:WbPackage + '/' + $_ })
    $sources = @($gitPaths | ForEach-Object { Join-Path $expanded ($_.Replace('/', '\')) })
    $item = [pscustomobject]@{ Files = $sources; Zip = $zip; Root = $root; Hashes = $null }
    try {
        $result = Invoke-WbCapture $git (@('-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=zip',
            '--output', $zip, ($State.frozenDiagCommit + '^{commit}'), '--') + $gitPaths)
        if ($result.Code) { Stop-WbWith 'SOURCE_EXPORT_FAILED' }
        Expand-Archive -LiteralPath $zip -DestinationPath $expanded -ErrorAction Stop
        $hashes = [ordered]@{}
        for ($i = 0; $i -lt $gitPaths.Count; $i++) {
            $blob = Invoke-WbCapture $git @('rev-parse', '--verify', ($State.frozenDiagCommit + ':' + $gitPaths[$i]))
            $bytes = Invoke-WbCapture $git @('hash-object', '--no-filters', '--', $sources[$i])
            if ($blob.Code -or $bytes.Code -or $blob.Text -cnotmatch '^[a-f0-9]{40}$' -or $blob.Text -cne $bytes.Text) {
                Stop-WbWith 'SOURCE_BYTES_MISMATCH'
            }
            $name = $script:WbSourceNames[$i]
            $digest = (Get-FileHash -LiteralPath $sources[$i] -Algorithm SHA256).Hash.ToLowerInvariant()
            # Recovery uses the saved commit and source hashes, not the new launch pins.
            if (!$Recovery -and $digest -cne $script:WbExpectedSourceHashes[$name]) {
                Stop-WbWith 'SOURCE_HASH_MISMATCH'
            }
            $hashes[$name] = $digest
        }
        $item.Hashes = [pscustomobject]$hashes
        return $item
    } catch { Remove-WbSourceExport $item; throw }
}

function Remove-WbSourceExport {
    param($Export)
    if (!$Export) { return }
    $root = Get-WbLocalPath $Export.Root -OutsideRepo
    if ($root -cnotmatch '\\yixun-face-workbench-[a-f0-9]{32}$' -or ![IO.Directory]::Exists($root)) {
        Stop-WbWith 'SOURCE_TEMP_PATH_MISMATCH'
    }
    # Recycle only this run's generated directory after verifying its entire inventory.
    $expected = @{}
    foreach ($entry in @($Export.Zip) + @($Export.Files)) {
        $part = Get-WbLocalPath $entry -OutsideRepo
        while ($part.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
            $expected[$part] = $true
            $part = [IO.Path]::GetDirectoryName($part)
        }
        if ($part -ine $root) { Stop-WbWith 'SOURCE_TEMP_PATH_MISMATCH' }
    }
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push($root)
    while ($pending.Count) {
        foreach ($entry in [IO.Directory]::GetFileSystemEntries($pending.Pop())) {
            $null = Get-WbLocalPath $entry -OutsideRepo
            if (!$expected.ContainsKey($entry)) { Stop-WbWith 'SOURCE_TEMP_UNEXPECTED_ENTRY' }
            if ([IO.Directory]::Exists($entry)) { $pending.Push($entry) }
        }
    }
    $null = Add-Type -AssemblyName Microsoft.VisualBasic
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($root,
        [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
        [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin,
        [Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException)
}

function Assert-WbPartialSourceProof {
    param($State, [string]$Proof)
    if ($State.remote.launchPending -or $State.remote.stagePhase -cne 'PENDING' -or
        $Proof -cnotmatch '^STAGE_PARTIAL(?:\|[0-3]:[0-9]{1,7}:[a-f0-9]{64}){0,4}$') {
        Stop-WbWith 'REMOTE_PARTIAL_STAGE_UNVERIFIED'
    }
    $entries = @($Proof.Split('|') | Select-Object -Skip 1)
    if (!$entries.Count) { return }
    $export = $null
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        # Reconstruct from the saved Git commit; ignore the mutable worktree and
        # any original temporary export left behind when the process was interrupted.
        try { $export = New-WbSourceExport $State -Recovery }
        catch { Stop-WbWith 'RECOVERY_FROZEN_SOURCE_UNAVAILABLE' }
        $previous = -1
        foreach ($entry in $entries) {
            $index, $size, $digest = $entry.Split(':')
            $index = [int]$index
            $size = [int]$size
            $name = $script:WbSourceNames[$index]
            if ($index -le $previous -or $State.sourceHashes.PSObject.Properties[$name].Value -cne
                $export.Hashes.PSObject.Properties[$name].Value) { Stop-WbWith 'REMOTE_PARTIAL_STAGE_UNVERIFIED' }
            $previous = $index
            $bytes = [IO.File]::ReadAllBytes($export.Files[$index])
            if ($size -gt $bytes.Length -or $size -gt 1MB) { Stop-WbWith 'REMOTE_PARTIAL_STAGE_UNVERIFIED' }
            $prefixHash = [BitConverter]::ToString($sha.ComputeHash($bytes, 0, $size)).Replace('-', '').ToLowerInvariant()
            if ($digest -cne $prefixHash) { Stop-WbWith 'REMOTE_PARTIAL_STAGE_UNVERIFIED' }
        }
    } finally {
        $sha.Dispose()
        if ($export) { Remove-WbSourceExport $export }
    }
}

function Get-WbConnection {
    param($State, [switch]$PublicFallback)
    $helper = Join-Path $script:WbRepo 'scripts\windows\get-walker-azure-ssh.ps1'
    try { $connection = & $helper -UserName $State.sshUser -PublicFallback:$PublicFallback }
    catch { Stop-WbWith 'HOST_KEY_UNVERIFIED' }
    $address = if ($PublicFallback) { $script:WbPublic } else { $script:WbPrivate }
    if ($connection.Address -cne $address -or $connection.Target -cne ($State.sshUser + '@' + $address)) {
        Stop-WbWith 'SSH_ROUTE_MISMATCH'
    }
    $connection | Add-Member NoteProperty Scp (Join-Path ([IO.Path]::GetDirectoryName($connection.Ssh)) 'scp.exe')
    if (![IO.File]::Exists($connection.Scp)) { Stop-WbWith 'SCP_REQUIRED' }
    return $connection
}

function Get-WbRemoteScript {
    param([string]$Action, $State)
    if ($Action -cnotin @('preflight', 'prepare', 'launch', 'observe', 'retire', 'verify')) { Stop-WbWith 'INVALID_REMOTE_ACTION' }
    Assert-WbState $State
    $sourcePins = if ($State.sourceHashes) {
        ($script:WbSourceNames | ForEach-Object { $State.sourceHashes.PSObject.Properties[$_].Value + ' *' + $_ }) -join [char]10
    } else { '' }
    $header = @"
action='$Action'
run='$($State.runId)'
name='$script:WbRemoteName'
image='$script:WbImage'
port='$($State.remoteDiagPort)'
readonly diagnostic_rule='$($State.diagnosticRuleVersion)'
readonly diagnostic_rule_strict='$script:WbDiagnosticRuleStrict'
readonly diagnostic_rule_pose='$script:WbDiagnosticRulePose'
saved_cid='$($State.remote.containerId)'
saved_formal='$($State.remote.formalSnapshot)'
stage_phase='$($State.remote.stagePhase)'
launch_pending='$([int]$State.remote.launchPending)'
source_pins='$sourcePins'
model_pins='$($script:WbModelPins -join [char]10)'
"@
    $body = @'
set -euo pipefail
fail() { printf 'WB_ERROR %s\n' "$1"; exit 1; }
test "$(hostname)" = yixun-face-auth || fail REMOTE_HOST_MISMATCH
base="$HOME/p2-d4-stage"
root="$base/run-$run"
stage="$root/tools/p2_d4_diagnostics"
models=/opt/yixun/face-auth/models
formal_name=yixun-face-auth-p2-c
sources=(__init__.py diagnostic_evaluator.py diag_server.py identity_matcher.py)
lock_base() {
  test -d "$base" && test ! -L "$base" || fail REMOTE_STAGE_PARENT_UNVERIFIED
  # Lock the directory inode, preserving the four-file source stage. The lock
  # spans Docker launch and blocks teardown checks until that command settles.
  exec 9<"$base"
  flock -x -w 20 9 || fail REMOTE_STAGE_BUSY
}
cid_by_name() {
  docker container ls -aq --no-trunc --filter "name=^/$1$"
}
formal() {
  local id
  id=$(cid_by_name "$formal_name") || return 1
  if test -z "$id"; then printf ABSENT; return; fi
  [[ "$id" =~ ^[a-f0-9]{64}$ ]] || return 1
  docker container inspect --format '{{.Id}}|{{.State.Status}}|{{.State.Pid}}|{{.State.StartedAt}}|{{.RestartCount}}|{{.HostConfig.RestartPolicy.Name}}|{{.Image}}' "$id"
}
formal_unchanged() {
  local now
  now=$(formal) && test "$now" = "$saved_formal" || fail FORMAL_CONTAINER_CHANGED
}
verify_models() (
  test -d "$models" && test ! -L "$models" && cd -- "$models" || exit 1
  shopt -s dotglob nullglob
  entries=(*)
  test "${#entries[@]}" -eq 5 || exit 1
  while read -r file size digest; do
    test -f "$file" && test ! -L "$file" || exit 1
    test "$(stat -c %s -- "$file")" = "$size" || exit 1
    seen=$(sha256sum --binary -- "$file") || exit 1
    test "$seen" = "$digest *$file" || exit 1
  done <<< "$model_pins"
  python3 -I -B -c 'import json; d=json.load(open("manifest.json", encoding="utf-8")); raise SystemExit(0 if [d.get(k) for k in ("modelBundleVersion","policyVersion","preprocessVersion")] == ["r02-bundle-v1","r02-policy-v1","r02-bgr112-sface-minifas80-v1"] else 1)'
)
verify_stage() (
  test -d "$base" && test ! -L "$base" && test -d "$root" && test ! -L "$root" && test -d "$root/tools" && test ! -L "$root/tools" &&
    test -d "$stage" && test ! -L "$stage" || exit 1
  shopt -s dotglob nullglob
  root_entries=("$root"/*)
  tools_entries=("$root/tools"/*)
  test "${#root_entries[@]}" -eq 1 && test "${root_entries[0]}" = "$root/tools" &&
    test "${#tools_entries[@]}" -eq 1 && test "${tools_entries[0]}" = "$stage" && cd -- "$stage" || exit 1
  entries=(*)
  test "${#entries[@]}" -eq "${#sources[@]}" || exit 1
  for file in "${sources[@]}"; do test -f "$file" && test ! -L "$file" || exit 1; done
  seen=$(sha256sum --binary -- "${sources[@]}") || exit 1
  test "$seen" = "$source_pins"
)
owned_stage_entry() {
  local meta
  test ! -L "$1" || return 1
  meta=$(stat -c '%u:%a' -- "$1") || return 1
  [[ "$meta" =~ ^([0-9]+):([0-7]+)$ ]] && test "${BASH_REMATCH[1]}" = "$EUID" &&
    (( (8#${BASH_REMATCH[2]} & 0022) == 0 ))
}
pending_stage_proof() (
  local dir next file index meta size seen proof=STAGE_PARTIAL
  shopt -s dotglob nullglob
  # prepare can stop between mkdirs. Treat an absent child as incomplete only
  # when the parent contains no other entries and ownership is verified.
  dir="$root"
  for next in "$root/tools" "$stage"; do
    test -d "$dir" && owned_stage_entry "$dir" || fail REMOTE_PARTIAL_STAGE_UNVERIFIED
    entries=("$dir"/*)
    if test "${#entries[@]}" -eq 0; then printf 'WB_OK %s\n' "$proof"; exit 0; fi
    test "${#entries[@]}" -eq 1 && test "${entries[0]}" = "$next" || fail REMOTE_PARTIAL_STAGE_UNVERIFIED
    dir="$next"
  done
  test -d "$stage" && owned_stage_entry "$stage" && cd -- "$stage" || fail REMOTE_PARTIAL_STAGE_UNVERIFIED
  entries=(*)
  for file in "${entries[@]}"; do
    case "$file" in
      __init__.py|diagnostic_evaluator.py|diag_server.py|identity_matcher.py) ;;
      *) fail REMOTE_PARTIAL_STAGE_UNVERIFIED ;;
    esac
    test -f "$file" && owned_stage_entry "$file" || fail REMOTE_PARTIAL_STAGE_UNVERIFIED
  done
  for index in "${!sources[@]}"; do
    file="${sources[$index]}"
    if ! test -e "$file" && ! test -L "$file"; then continue; fi
    meta=$(stat -c '%h:%s' -- "$file") || fail REMOTE_PARTIAL_STAGE_UNVERIFIED
    [[ "$meta" =~ ^1:([0-9]{1,7})$ ]] || fail REMOTE_PARTIAL_STAGE_UNVERIFIED
    size="${BASH_REMATCH[1]}"
    test "$size" -le 1048576 || fail REMOTE_PARTIAL_STAGE_UNVERIFIED
    seen=$(sha256sum --binary -- "$file") || fail REMOTE_PARTIAL_STAGE_UNVERIFIED
    [[ "$seen" =~ ^([a-f0-9]{64})\ \* ]] || fail REMOTE_PARTIAL_STAGE_UNVERIFIED
    proof+="|$index:$size:${BASH_REMATCH[1]}"
  done
  if verify_stage; then printf 'WB_OK STAGE_FROZEN\n'; exit 0; fi
  # Local recovery authenticates the bounded proof against the saved source pins.
  # This branch never changes the remote filesystem or later reuses this path.
  printf 'WB_OK %s\n' "$proof"
)
audit_container() {
  local diff line dir
  diff=$(docker container diff "$cid") || fail REMOTE_DIFF_UNVERIFIED
  while IFS= read -r line; do
    test -z "$line" && continue
    [[ "$line" =~ ^[AC]\ (/srv|/srv/face-auth|/srv/face-auth/tools|/srv/face-auth/tools/p2_d4_diagnostics)$ ]] ||
      fail REMOTE_DIFF_UNEXPECTED
    dir="${BASH_REMATCH[1]}"
    docker container exec "$cid" python -B -c 'import pathlib,sys; p=pathlib.Path(sys.argv[1]); raise SystemExit(0 if p.is_dir() and not p.is_symlink() else 1)' "$dir" ||
      fail REMOTE_DIFF_UNVERIFIED
  done <<< "$diff"
  docker container exec "$cid" python -B -c 'import pathlib; raise SystemExit(1 if any(pathlib.Path("/tmp").iterdir()) else 0)' ||
    fail REMOTE_TMP_NOT_EMPTY
}
port_free() {
  local busy
  busy=$(ss -H -ltn "sport = :$port") && test -z "$busy"
}
port_loopback() {
  local listening
  listening=$(ss -H -ltn "sport = :$port" | awk '{print $4}') && test "$listening" = "127.0.0.1:$port"
}
check_existing() {
  local inspected expected_cmd
  cid=$(cid_by_name "$name") || fail REMOTE_DOCKER_UNAVAILABLE
  test -n "$cid" || return 0
  [[ "$cid" =~ ^[a-f0-9]{64}$ ]] && test "$launch_pending" = 1 &&
    { test -z "$saved_cid" || test "$saved_cid" = "$cid"; } || fail REMOTE_CONTAINER_NOT_OWNED
  inspected=$(docker container inspect --format '{{.Name}}|{{index .Config.Labels "yixun.workbench.run_id"}}|{{.Image}}|{{.HostConfig.NetworkMode}}|{{json .Config.Cmd}}' "$cid") ||
    fail REMOTE_CONTAINER_UNVERIFIED
  expected_cmd="[\"python\",\"-B\",\"-m\",\"tools.p2_d4_diagnostics.diag_server\",\"--host\",\"127.0.0.1\",\"--port\",\"$port\""
  if test -n "$diagnostic_rule"; then
    expected_cmd="$expected_cmd,\"--diagnostic-rule-version\",\"$diagnostic_rule\""
  fi
  test "$inspected" = "/$name|$run|$image|host|$expected_cmd]" || fail REMOTE_CONTAINER_NOT_OWNED
}
check_image() {
  test "$(docker image inspect --format '{{.Id}}' "$image")" = "$image" || fail REMOTE_IMAGE_MISMATCH
}

case "$action" in
preflight)
  preexisting=$(cid_by_name "$name") || fail REMOTE_DOCKER_UNAVAILABLE
  test -z "$preexisting" || fail REMOTE_CONTAINER_ALREADY_EXISTS
  port_free || fail REMOTE_PORT_BUSY
  check_image
  verify_models || fail REMOTE_MODELS_MISMATCH
  frozen=$(formal) || fail FORMAL_CONTAINER_UNVERIFIED
  printf 'WB_OK %s\n' "$frozen"
  ;;
prepare)
  if ! test -e "$base" && ! test -L "$base"; then mkdir -m 0755 -- "$base" || test -d "$base" || fail REMOTE_STAGE_CREATE_FAILED; fi
  lock_base
  formal_unchanged
  verify_models || fail REMOTE_MODELS_MISMATCH
  port_free || fail REMOTE_PORT_BUSY
  mkdir -m 0755 -- "$root" && mkdir -m 0755 -- "$root/tools" && mkdir -m 0755 -- "$stage" ||
    fail REMOTE_STAGE_CREATE_FAILED
  printf 'WB_OK\n'
  ;;
launch)
  test "$stage_phase" = UPLOADED && test "$launch_pending" = 1 || fail REMOTE_LAUNCH_INTENT_UNVERIFIED
  case "$diagnostic_rule" in
    "$diagnostic_rule_strict"|"$diagnostic_rule_pose") ;;
    *) fail DIAGNOSTIC_VERSION_CONFLICT ;;
  esac
  IFS= read -r FACE_DIAG_TOKEN || fail TEMPORARY_TOKEN_REQUIRED
  [[ "$FACE_DIAG_TOKEN" =~ ^[A-Za-z0-9_-]{43}$ ]] || fail TEMPORARY_TOKEN_REQUIRED
  trap 'unset FACE_DIAG_TOKEN' EXIT
  trap '' HUP
  lock_base
  formal_unchanged
  verify_stage || fail REMOTE_SOURCE_MISMATCH
  verify_models || fail REMOTE_MODELS_MISMATCH
  port_free || fail REMOTE_PORT_BUSY
  check_image
  chmod 0555 -- "$stage" && (cd -- "$stage" && chmod 0444 -- "${sources[@]}") || fail REMOTE_STAGE_PERMISSIONS
  export FACE_DIAG_TOKEN
  cid=$(docker run -d --rm --pull=never --name "$name" --label "yixun.workbench.run_id=$run" --network host \
    --read-only --cap-drop=ALL --security-opt=no-new-privileges:true --user=10001:10001 \
    --cpus=2 --memory=1536m --memory-swap=1536m --pids-limit=128 \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=32m --log-driver=none \
    -v "$stage:/srv/face-auth/tools/p2_d4_diagnostics:ro" -v "$models:/models:ro" \
    -e FACE_DIAG_TOKEN -e FACE_DIAG_ALLOW_ISOLATED_MODELS=1 \
    -e FACE_DIAG_MODEL_DIR=/models -e FACE_DIAG_MANIFEST_PATH=/models/manifest.json \
    "$image" python -B -m tools.p2_d4_diagnostics.diag_server --host 127.0.0.1 --port "$port" \
    --diagnostic-rule-version "$diagnostic_rule") ||
    fail REMOTE_CONTAINER_START_FAILED
  unset FACE_DIAG_TOKEN
  [[ "$cid" =~ ^[a-f0-9]{64}$ ]] || fail REMOTE_CONTAINER_UNVERIFIED
  printf 'WB_OK %s\n' "$cid"
  ;;
observe)
  lock_base
  formal_unchanged
  check_existing
  test -n "$cid" && test "$(docker container inspect --format '{{.State.Running}}' "$cid")" = true ||
    fail REMOTE_CONTAINER_NOT_RUNNING
  port_loopback || fail REMOTE_PORT_NOT_READY
  verify_stage || fail REMOTE_SOURCE_MISMATCH
  verify_models || fail REMOTE_MODELS_MISMATCH
  printf 'WB_OK %s\n' "$cid"
  ;;
retire)
  if test "$launch_pending" = 1; then
    lock_base
    check_existing
    if test -n "$cid"; then
      audit_container
      docker container stop -t 10 "$cid" >/dev/null || fail REMOTE_CONTAINER_STOP_FAILED
    fi
  fi
  printf 'WB_OK\n'
  ;;
verify)
  if test "$launch_pending" = 1 || test -e "$base" || test -L "$base"; then lock_base; fi
  formal_unchanged
  verify_models || fail REMOTE_MODELS_MISMATCH
  remaining=$(cid_by_name "$name") || fail REMOTE_DOCKER_UNAVAILABLE
  if test -n "$remaining"; then
    test "$launch_pending" = 1 || fail REMOTE_CONTAINER_NOT_OWNED
    fail REMOTE_CONTAINER_STILL_PRESENT
  fi
  port_free || fail REMOTE_PORT_BUSY
  if test "$stage_phase" = PENDING && test "$launch_pending" = 0; then
    if ! test -e "$root" && ! test -L "$root"; then printf 'WB_OK STAGE_ABSENT\n'; exit 0; fi
    pending_stage_proof
    exit 0
  fi
  if test "$stage_phase" = UPLOADED || test -e "$root" || test -L "$root"; then
    verify_stage || fail REMOTE_SOURCE_MISMATCH
  fi
  printf 'WB_OK\n'
  ;;
esac
'@
    return (($header + [char]10 + $body) -replace [string][char]13, '')
}

function ConvertTo-WbBashQuote {
    param([string]$Value)
    $quote = [string][char]39
    return $quote + $Value.Replace($quote, ($quote + '"' + $quote + '"' + $quote)) + $quote
}

function Invoke-WbRemote {
    param($Connection, [string]$Action, $State, [AllowNull()][string]$Secret = $null)
    $command = 'bash -c ' + (ConvertTo-WbBashQuote (Get-WbRemoteScript $Action $State))
    try {
        $result = Invoke-WbCapture $Connection.Ssh (@($Connection.Options) + @('-T', $Connection.Target, $command)) -InputLine $Secret
    } catch { Stop-WbWith 'SSH_UNREACHABLE' }
    if ($result.Code -eq 255) { Stop-WbWith 'SSH_UNREACHABLE' }
    if ($result.Code -and $result.Text -cmatch '^WB_ERROR ([A-Z][A-Z_0-9]{1,60})$') { Stop-WbWith $Matches[1] }
    if ($result.Code -or $result.Text -cnotmatch '^WB_OK(?: ([A-Za-z0-9_.:|\-]+))?$') { Stop-WbWith 'REMOTE_RESULT_UNVERIFIED' }
    return [string]$Matches[1]
}

function Send-WbSourceExport {
    param($Connection, $State, $Export)
    $destination = $Connection.Target + ':' + $State.remote.stagePath + '/'
    $result = Invoke-WbCapture $Connection.Scp (@($Connection.Options) + @('-q') + @($Export.Files) + @($destination)) -TimeoutSec 35
    if ($result.Code) { Stop-WbWith 'SOURCE_TRANSFER_FAILED' }
}

function Get-WbListeningPorts {
    param($State)
    $ports = @($State.bridgePort, $State.tunnelPort)
    return @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalPort -in $ports })
}

function Write-WbPortOwners {
    param([array]$Listeners)
    foreach ($socket in $Listeners) {
        if ($socket.OwningProcess -cnotmatch '^\d{1,10}$' -or $socket.LocalPort -cnotmatch '^\d{1,5}$') { continue }
        $process = Get-Process -Id $socket.OwningProcess -ErrorAction SilentlyContinue
        $name = if ($process -and $process.ProcessName -cmatch '^[A-Za-z0-9_.-]{1,70}$') { $process.ProcessName } else { 'unknown' }
        Write-Host "[WARN] Local port $($socket.LocalPort) is listening (PID $($socket.OwningProcess), $name)."
    }
}

function Get-WbBridgeArguments {
    param($Settings, $State)
    $argsForNode = @(
        (Join-Path $script:WbRepo 'frontend\tools\p2-d4-diagnostics\diag-bridge-server.mjs')
        '--mode', 'exploratory', '--allow-camera', '--port', [string]$State.bridgePort
        '--upstream', ('http://127.0.0.1:' + $State.tunnelPort)
        '--session-ttl-min', [string]$Settings.Config.defaultSessionTtlMin
        '--max-trials', [string]$Settings.Config.defaultMaxTrials
        '--control-pipe', $State.controlPipe
    )
    if ($Settings.Config.evidenceDir) { $argsForNode += @('--evidence-dir', $Settings.Config.evidenceDir) }
    if ($State.diagnosticRuleVersion) { $argsForNode += @('--diagnostic-rule-version', $State.diagnosticRuleVersion) }
    return $argsForNode
}

function Get-WbTunnelArguments {
    param($Connection, $State)
    return @($Connection.Options) + @('-N', '-T', '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
        '-o', ('SetEnv=YIXUN_WORKBENCH_RUN_ID=' + $State.runId),
        '-L', ('127.0.0.1:{0}:127.0.0.1:{1}' -f $State.tunnelPort, $State.remoteDiagPort), $Connection.Target)
}

function Get-WbLocalHttp {
    param([int]$Port, [string]$Route, [string]$MediaType, [switch]$WithStatus)
    $request = [Net.HttpWebRequest]::Create("http://127.0.0.1:$Port$Route")
    $request.Proxy = $null
    $request.AllowAutoRedirect = $false
    $request.Timeout = 2000
    $request.ReadWriteTimeout = 2000
    $request.KeepAlive = $false
    $response = $null
    $reader = $null
    try {
        try { $response = $request.GetResponse() }
        catch [Net.WebException] { $response = $_.Exception.Response }
        if (!$response -or ($response.ContentType -split ';')[0] -ine $MediaType) { return $null }
        $statusCode = [int]$response.StatusCode
        if ($statusCode -ne 200 -and !($WithStatus -and $statusCode -eq 502)) { return $null }
        $reader = [IO.StreamReader]::new($response.GetResponseStream(), $script:WbUtf8)
        $buffer = New-Object char[] 32769
        $length = $reader.ReadBlock($buffer, 0, $buffer.Length)
        if ($length -ge $buffer.Length) { return $null }
        $body = [string]::new($buffer, 0, $length)
        if ($WithStatus) { return [pscustomobject]@{ StatusCode = $statusCode; Body = $body } }
        return $body
    } catch { return $null }
    finally {
        if ($reader) { $reader.Dispose() }
        if ($response) { $response.Dispose() }
    }
}

function Test-WbUnauthenticatedTunnel {
    param([int]$Port)
    $request = [Net.HttpWebRequest]::Create("http://127.0.0.1:$Port/diag/v1/health")
    $request.Proxy = $null
    $request.AllowAutoRedirect = $false
    $request.Timeout = 2000
    $request.ReadWriteTimeout = 2000
    $request.KeepAlive = $false
    try {
        $response = $request.GetResponse()
        $response.Dispose()
        return $false
    } catch [Net.WebException] {
        $response = $_.Exception.Response
        if (!$response) { return $false }
        try { return ([int]$response.StatusCode -eq 401) }
        finally { $response.Dispose() }
    }
}

function Test-WbLocalOwnership {
    param($State)
    $bridge = Find-WbOwnedProcess $State.bridge
    if (!$bridge) { return $false }
    $tunnel = $null
    try {
        $tunnel = Find-WbOwnedProcess $State.tunnel
        if (!$tunnel) { return $false }
        $ports = @(Get-WbListeningPorts $State)
        $bridgeListen = @($ports | Where-Object { $_.LocalPort -eq $State.bridgePort })
        $tunnelListen = @($ports | Where-Object { $_.LocalPort -eq $State.tunnelPort })
        return ($bridgeListen.Count -eq 1 -and $tunnelListen.Count -eq 1 -and
            $bridgeListen[0].LocalAddress -ceq '127.0.0.1' -and $bridgeListen[0].OwningProcess -eq $bridge.Id -and
            $tunnelListen[0].LocalAddress -ceq '127.0.0.1' -and $tunnelListen[0].OwningProcess -eq $tunnel.Id)
    } finally {
        if ($tunnel) { $tunnel.Dispose() }
        $bridge.Dispose()
    }
}

function Get-WbBridgeConfig {
    param($State, [switch]$ForResume)
    $route = if ($ForResume) { '/bridge/config?view=browser-resume' } else { '/bridge/config' }
    $rawConfig = Get-WbLocalHttp $State.bridgePort $route 'application/json'
    if (!$rawConfig) { return $null }
    try { $bridgeConfig = ConvertFrom-Json $rawConfig -ErrorAction Stop }
    catch { return $null }
    $expectedRule = $State.diagnosticRuleVersion
    if ($bridgeConfig.mode -ceq 'EXPLORATORY' -and
        ($bridgeConfig.publicErrorCode -ceq 'DIAGNOSTIC_RULE_VERSION_MISMATCH' -or
            $bridgeConfig.diagnosticRuleVersion -isnot [string] -or $bridgeConfig.diagnosticRuleVersion -cne $expectedRule)) {
        Stop-WbWith 'DIAGNOSTIC_VERSION_CONFLICT'
    }
    if ($bridgeConfig.mode -ceq 'EXPLORATORY' -and $bridgeConfig.allowCamera -is [bool] -and $bridgeConfig.allowCamera -and
        $bridgeConfig.spec -ceq 'p2-d4-unmirrored-exploratory-workbench-v1' -and
        $bridgeConfig.clientAssets.mediaPipeVersion -ceq '0.10.35' -and
        $bridgeConfig.clientAssets.faceLandmarker -ceq 'float16/1' -and
        $bridgeConfig.clientAssets.guideConfigVersion -ceq 'p2-d4-guide-candidate-v1' -and
        $bridgeConfig.serverModels.modelVersion -ceq 'r02-bundle-v1' -and
        $bridgeConfig.serverModels.modelBundleVersion -ceq 'r02-bundle-v1' -and
        $bridgeConfig.serverModels.policyVersion -ceq 'r02-policy-v1' -and
        $bridgeConfig.serverModels.preprocessVersion -ceq 'r02-bgr112-sface-minifas80-v1' -and
        (Test-WbEvidenceId $bridgeConfig.evidenceId)) { return $bridgeConfig }
    return $null
}

function Test-WbBridgeReady {
    param($State)
    if (!(Test-WbLocalOwnership $State) -or !(Test-WbUnauthenticatedTunnel $State.tunnelPort)) { return $null }
    $healthResponse = Get-WbLocalHttp $State.bridgePort '/bridge/diag/health' 'application/json' -WithStatus
    if (!$healthResponse) { return $null }
    try { $health = ConvertFrom-Json $healthResponse.Body -ErrorAction Stop }
    catch { return $null }
    if ($healthResponse.StatusCode -eq 502 -and $health.publicErrorCode -ceq 'DIAGNOSTIC_RULE_VERSION_MISMATCH') {
        Stop-WbWith 'DIAGNOSTIC_VERSION_CONFLICT'
    }
    if ($healthResponse.StatusCode -ne 200 -or $health.status -cne 'UP' -or $health.mode -cne 'ISOLATED_MODELS') {
        return $null
    }
    $expectedRule = $State.diagnosticRuleVersion
    if ($health.diagnosticRuleVersion -isnot [string] -or $health.diagnosticRuleVersion -cne $expectedRule) {
        Stop-WbWith 'DIAGNOSTIC_VERSION_CONFLICT'
    }
    $bridgeConfig = Get-WbBridgeConfig $State
    $html = Get-WbLocalHttp $State.bridgePort '/' 'text/html'
    if (!$bridgeConfig -or !$html) { return $null }
    if ($health.upstreamBusy -is [bool] -and !$health.upstreamBusy -and
            $health.recoveryRequired -is [bool] -and !$health.recoveryRequired -and
            $health.remoteCompletionUnverified -is [bool] -and !$health.remoteCompletionUnverified -and
            (Test-WbInt $bridgeConfig.upstreamGate.inFlight 0 0) -and
            $bridgeConfig.upstreamGate.busy -is [bool] -and !$bridgeConfig.upstreamGate.busy -and
            $bridgeConfig.upstreamGate.recoveryRequired -is [bool] -and !$bridgeConfig.upstreamGate.recoveryRequired -and
            $bridgeConfig.upstreamGate.remoteCompletionUnverified -is [bool] -and !$bridgeConfig.upstreamGate.remoteCompletionUnverified -and
            $bridgeConfig.bridgeSecurityLocked -is [bool] -and !$bridgeConfig.bridgeSecurityLocked -and
            $bridgeConfig.shuttingDown -is [bool] -and !$bridgeConfig.shuttingDown -and
            $html -match '(?i)<!doctype html>' -and $html -match 'diag-app\.mjs') { return $bridgeConfig.evidenceId }
    return $null
}

function Read-WbShutdownReceipt {
    param($State, [int]$OwnedPid)
    if (!('Yixun.WorkbenchPipeOwner' -as [type])) {
        Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
namespace Yixun {
    public static class WorkbenchPipeOwner {
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
    }
}
'@
    }
    $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $State.controlPipe,
        [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::Asynchronous)
    try {
        $pipe.Connect(2500)
        [uint32]$serverPid = 0
        if (![Yixun.WorkbenchPipeOwner]::GetNamedPipeServerProcessId($pipe.SafePipeHandle, [ref]$serverPid) -or $serverPid -ne $OwnedPid) {
            return $null
        }
        $bytes = $script:WbUtf8.GetBytes('{"action":"SHUTDOWN"}' + [char]10)
        $pipe.Write($bytes, 0, $bytes.Length)
        $pipe.Flush()
        $buffer = New-Object byte[] 2048
        $length = 0
        $clock = [Diagnostics.Stopwatch]::StartNew()
        while ($length -lt $buffer.Length) {
            $remainingMs = 22000 - [int]$clock.ElapsedMilliseconds
            if ($remainingMs -le 0) { return $null }
            $read = $pipe.ReadAsync($buffer, $length, $buffer.Length - $length)
            if (!$read.Wait($remainingMs) -or !$read.Result) { return $null }
            $length += $read.Result
            $lineEnd = [Array]::IndexOf($buffer, [byte]10, 0, $length)
            if ($lineEnd -ge 0) {
                if ($lineEnd -ne $length - 1) { return $null }
                return (ConvertFrom-Json ($script:WbUtf8.GetString($buffer, 0, $lineEnd)) -ErrorAction Stop)
            }
        }
    } catch { return $null }
    finally { $pipe.Dispose() }
}

function Test-WbShutdownReceipt {
    param($Receipt)
    return ($Receipt -and $Receipt.status -ceq 'SHUTDOWN_COMPLETE' -and
        $Receipt.inFlightSettled -is [bool] -and $Receipt.inFlightSettled -and
        $Receipt.templateCleared -is [bool] -and $Receipt.templateCleared -and
        $Receipt.evidenceFlushed -is [bool] -and $Receipt.evidenceFlushed -and
        $Receipt.sessionClosed -is [bool] -and $Receipt.sessionClosed -and
        $Receipt.remoteCompletionUnverified -is [bool] -and !$Receipt.remoteCompletionUnverified)
}

function Stop-WbLocalProcess {
    param($State, [ValidateSet('Bridge', 'Tunnel')][string]$Kind, [switch]$Rollback)
    $owned = Find-WbOwnedProcess $State.$Kind
    if (!$owned) { return $true }
    $graceful = $true
    try {
        if ($Kind -eq 'Bridge') {
            $receipt = Read-WbShutdownReceipt $State $owned.Id
            $graceful = (Test-WbShutdownReceipt $receipt) -and $owned.WaitForExit(4000)
        }
        if (!$owned.HasExited) { $owned.Kill() }
        if (!$owned.WaitForExit(4000)) { Stop-WbWith 'LOCAL_CHILD_STOP_TIMEOUT' }
        # A startup rollback has not advertised a browser-ready session.
        return ($graceful -or $Rollback)
    } finally { $owned.Dispose() }
}

function Get-WbTailscale {
    param($Config)
    if ($Config.tailscaleExe) { return $Config.tailscaleExe }
    $pathEntry = Get-Command tailscale.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pathEntry) { return $pathEntry.Source }
    $candidate = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
    if ([IO.File]::Exists($candidate)) { return $candidate }
    Stop-WbWith 'TAILSCALE_EXE_NOT_FOUND'
}

function Test-WbTailscaleStatus {
    param([string]$Json)
    try { $status = ConvertFrom-Json $Json -ErrorAction Stop }
    catch { return $false }
    if ($status.BackendState -cne 'Running' -or !$status.Peer) { return $false }
    $peers = @($status.Peer.PSObject.Properties | ForEach-Object { $_.Value } |
        Where-Object { $_.TailscaleIPs -ccontains $script:WbPrivate })
    return ($peers.Count -eq 1 -and $peers[0].Online -is [bool] -and $peers[0].Online)
}

function Invoke-WbLocalPreflight {
    param($Settings, [string]$Node, [switch]$PublicFallback)
    $toolRoot = Join-Path $script:WbRepo 'frontend\tools'
    $checkFiles = @(
        'p2-d2-guide-assets\fetch_and_verify_assets.mjs', 'p2-d2-guide-assets\manifest.lock.json', 'p2-d2-guide-assets\harness\render.mjs'
        'p2-d3-adaptive-capture\worker-mediapipe.mjs', 'p2-d3-adaptive-capture\render-yaw.mjs'
        'p2-d4-diagnostics\diag-bridge-server.mjs', 'p2-d4-diagnostics\diag-app.mjs', 'p2-d4-diagnostics\diag-evidence.mjs'
        'p2-d4-diagnostics\diag-ui.mjs', 'p2-d4-diagnostics\diag-stats.mjs', 'p2-d4-diagnostics\diag-direction.mjs'
        'p2-d4-diagnostics\diag.css', 'p2-d4-diagnostics\index.html', 'p2-d4-diagnostics\pad-capture-machine.mjs'
        '..\src\modules\face-capture\candidate-config.js', '..\src\modules\face-capture\pose-adapter.js'
        '..\src\modules\face-capture\camera-frames.js', '..\src\modules\face-capture\capture-machine.js'
        '..\src\modules\face-capture\jpeg-budget.js', '..\src\modules\face-capture\index.js'
    )
    foreach ($entry in $checkFiles) {
        $path = Get-WbLocalPath (Join-Path $toolRoot $entry)
        if (![IO.File]::Exists($path)) { Stop-WbWith 'CLIENT_ASSET_FILE_MISSING' }
    }
    $assetTool = Join-Path $toolRoot $checkFiles[0]
    $assets = Invoke-WbCapture $Node @($assetTool, '--verify-only')
    if ($assets.Code) { Stop-WbWith 'CLIENT_ASSETS_UNVERIFIED' }
    $evidence = if ($Settings.Config.evidenceDir) { $Settings.Config.evidenceDir } else {
        Join-Path $env:LOCALAPPDATA 'yixun\p2-d4-evidence\exploratory'
    }
    try {
        $null = [IO.Directory]::CreateDirectory((Get-WbLocalPath $evidence -OutsideRepo))
        $path = Join-Path $evidence ('.write-probe-' + [guid]::NewGuid().ToString('N'))
        $probe = [IO.FileStream]::new($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096,
            [IO.FileOptions]::DeleteOnClose)
        $probe.Dispose()
    } catch { Stop-WbWith 'EVIDENCE_DIRECTORY_NOT_WRITABLE' }
    if (!$PublicFallback) {
        $tailscale = Get-WbTailscale $Settings.Config
        $status = Invoke-WbCapture $tailscale @('status', '--json') -TimeoutSec 10
        if ($status.Code -or !(Test-WbTailscaleStatus $status.Text)) { Stop-WbWith 'TAILSCALE_OFFLINE' }
    }
}

# Adapter is injectable in the offline test harness only. Neither entry script exposes
# an adapter option or reads an environment variable that changes the runtime transport.
function Invoke-WbProduction {
    param([string]$Operation, $Context)
    $state = $Context.State
    switch ($Operation) {
        'Connect' { Get-WbConnection $state -PublicFallback:$Context.PublicFallback }
        'Node' { (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
        'LocalPreflight' { Invoke-WbLocalPreflight $Context.Settings $Context.Node -PublicFallback:$Context.PublicFallback }
        'Ports' { Get-WbListeningPorts $state }
        'Export' { New-WbSourceExport $state }
        'RemoveExport' { Remove-WbSourceExport $Context.Export }
        'Upload' { Send-WbSourceExport $Context.Connection $state $Context.Export }
        'Remote' { Invoke-WbRemote $Context.Connection $Context.Action $state -Secret $Context.Secret }
        'Plan' { Get-WbProcessPlan $Context.Exe $Context.Arguments }
        'Spawn' { Start-WbOwnedProcess $Context.Plan $Context.Arguments -Secret $Context.Secret }
        'Ready' { Test-WbBridgeReady $state }
        'ObserveLocal' {
            if (!(Test-WbLocalOwnership $state)) { Stop-WbWith 'RUNNING_STATE_UNVERIFIED' }
            Get-WbBridgeConfig $state -ForResume
        }
        'StopLocal' { Stop-WbLocalProcess $state $Context.Kind -Rollback:$Context.Rollback }
        'Wait' { Start-Sleep -Milliseconds 600 }
        'Open' { Start-Process -FilePath $Context.Url -ErrorAction Stop }
        default { Stop-WbWith 'INVALID_OPERATION' }
    }
}

function Set-WbRecovery {
    param($Settings, $State, [string]$Reason)
    $State.status = 'RECOVERY_REQUIRED'
    $State.lastIssue = $Reason
    Save-WbState $Settings $State
}

function Invoke-WbRetire {
    param($Settings, $State, [scriptblock]$Adapter, [switch]$PublicFallback, [switch]$Rollback)
    $issue = $null
    $remoteIssue = $null
    $stageDisposition = $null
    foreach ($kind in @('Bridge', 'Tunnel')) {
        try {
            if (!(& $Adapter StopLocal @{ State = $State; Kind = $kind; Rollback = [bool]$Rollback })) {
                if (!$issue) { $issue = 'WB_SHUTDOWN_RECEIPT_UNVERIFIED' }
            }
        } catch { if (!$issue) { $issue = Get-WbErrorCode $_ } }
    }
    try {
        if ($State.remote.formalSnapshot) {
            $conn = & $Adapter Connect @{ State = $State; PublicFallback = [bool]$PublicFallback }
            if ($State.remote.launchPending) {
                $null = & $Adapter Remote @{ State = $State; Connection = $conn; Action = 'retire'; Secret = $null }
            }
            $proof = & $Adapter Remote @{ State = $State; Connection = $conn; Action = 'verify'; Secret = $null }
            if (!$proof -and $State.remote.stagePhase -ceq 'PENDING') { Stop-WbWith 'REMOTE_RESULT_UNVERIFIED' }
            if ($proof) {
                if ($State.remote.stagePhase -cne 'PENDING' -or $State.remote.launchPending) { Stop-WbWith 'REMOTE_RESULT_UNVERIFIED' }
                switch -CaseSensitive ($proof) {
                    'STAGE_ABSENT' { $stageDisposition = 'No source stage was created for this run.' }
                    'STAGE_FROZEN' { $stageDisposition = 'The complete frozen source stage was verified and retained.' }
                    { $_.StartsWith('STAGE_PARTIAL', [StringComparison]::Ordinal) } {
                        Assert-WbPartialSourceProof $State $proof
                        $stageDisposition = 'The incomplete source stage was verified and retained; a new run uses a new stage.'
                    }
                    default { Stop-WbWith 'REMOTE_RESULT_UNVERIFIED' }
                }
            }
        }
    } catch {
        $remoteIssue = Get-WbErrorCode $_
        if (!$issue) { $issue = $remoteIssue }
    }
    try {
        $listeners = @(& $Adapter Ports @{ State = $State })
        if ($listeners.Count -and
            (!$Rollback -or $State.bridge -or $State.tunnel -or $State.remote.launchPending)) {
            Write-WbPortOwners $listeners
            if (!$issue) { $issue = 'WB_LOCAL_PORT_STILL_LISTENING' }
        }
    } catch { if (!$issue) { $issue = Get-WbErrorCode $_ } }
    if ($issue) {
        Set-WbRecovery $Settings $State $issue
        Write-Host "[WARN] face-workbench recovery pending: $issue"
        if ($remoteIssue) {
            if ($remoteIssue -cne $issue) { Write-Host "[WARN] Remote verification also failed: $remoteIssue" }
            if ($State.remote.stagePhase -cne 'NONE') {
                Write-Host ('Inspect $HOME/' + (Get-WbRemoteStage $State) + ' on the recorded SSH route, including its run directory, with read-only commands.')
                Write-Host 'Check the exact diagnostic container name, recorded run ID label and port. Preserve unknown entries, containers, and prior evidence for the operator.'
                if ($remoteIssue -ceq 'WB_RECOVERY_FROZEN_SOURCE_UNAVAILABLE') {
                    Write-Host ('Restore read access to the saved Git commit ' + $State.frozenDiagCommit + ' and retry stop with the same state file.')
                } else {
                    Write-Host 'Have the authorized operator resolve the ownership or availability issue, then retry stop with the same state file.'
                }
            }
        }
        return $false
    }
    $State.status = 'STOPPED'
    $State.lastIssue = $null
    Save-WbState $Settings $State
    if ($stageDisposition) { Write-Host "[face-workbench] $stageDisposition" }
    return $true
}

function Write-WbReady {
    param($State, [switch]$NoBrowser, [scriptblock]$Adapter)
    $url = 'http://127.0.0.1:' + $State.bridgePort + '/'
    Write-Host "[PASS] face-workbench READY $url  ($($State.route), EXPLORATORY, $($State.diagnosticRuleVersion))"
    Write-Host "Sanitized evidence: $($State.evidenceId)"
    Write-Host 'Use the camera only within the separately approved session and transmission route.'
    if (!$NoBrowser) {
        try { & $Adapter Open @{ Url = $url } }
        catch { Write-Host '[face-workbench] Browser launch unavailable. Open the loopback URL above.' }
    }
}

function Invoke-WbStart {
    param($Settings, [switch]$PublicFallback, [switch]$NoBrowser, [scriptblock]$Adapter = { param($Op, $Ctx) Invoke-WbProduction $Op $Ctx })
    if ($Settings.Config.frozenDiagCommit -cne $script:WbCommit -or
        $Settings.Config.diagnosticRuleVersion -cne $script:WbDiagnosticRuleVersion) {
        Stop-WbWith 'DIAGNOSTIC_VERSION_CONFLICT'
    }
    $lock = Open-WbLock $Settings
    try {
        $state = Get-WbState $Settings
        $route = if ($PublicFallback) { 'PUBLIC_FALLBACK' } else { 'TAILSCALE' }
        if ($state -and $state.status -ceq 'RUNNING') {
            if ($state.frozenDiagCommit -cne $script:WbCommit -or
                $state.diagnosticRuleVersion -cne $script:WbDiagnosticRuleVersion) {
                Stop-WbWith 'DIAGNOSTIC_VERSION_CONFLICT'
            }
            if ($state.route -cne $route) { Stop-WbWith 'RUNNING_ROUTE_MISMATCH' }
            try {
                $conn = & $Adapter Connect @{ State = $state; PublicFallback = [bool]$PublicFallback }
                $id = & $Adapter Remote @{ State = $state; Connection = $conn; Action = 'observe'; Secret = $null }
                $local = & $Adapter ObserveLocal @{ State = $state }
                if ($id -cne $state.remote.containerId) { Stop-WbWith 'RUNNING_STATE_UNVERIFIED' }
                if ((Test-WbEvidenceId $local.evidenceId) -and $local.evidenceId -cne $state.evidenceId) {
                    $state.evidenceId = $local.evidenceId
                    Save-WbState $Settings $state
                }
            } catch {
                $issue = Get-WbErrorCode $_
                if ($issue -ceq 'WB_DIAGNOSTIC_VERSION_CONFLICT') { throw }
                Set-WbRecovery $Settings $state $issue
                Stop-WbWith 'RECOVERY_REQUIRED'
            }
            $url = 'http://127.0.0.1:' + $state.bridgePort + '/#resume'
            Write-Host "[PASS] face-workbench ALREADY_RUNNING $url"
            if ($NoBrowser) { return }
            switch -CaseSensitive ($local.browserResume) {
                'READY' {
                    try { & $Adapter Open @{ Url = $url } }
                    catch { Write-Host '[face-workbench] Browser launch unavailable. Open the resume URL above.' }
                }
                'BUSY' { Write-Host '[face-workbench] Browser not opened: a trial or request is still in progress. Continue in the original page and retry when it finishes.' }
                default { Write-Host '[face-workbench] Browser not opened: an idle, healthy workbench could not be confirmed. Check the existing workbench and retry.' }
            }
            return
        }
        if ($state -and $state.status -ne 'STOPPED') { Stop-WbWith 'RECOVERY_REQUIRED' }
        $state = New-WbState $Settings.Config -PublicFallback:$PublicFallback
        $listeners = @(& $Adapter Ports @{ State = $state })
        if ($listeners.Count) {
            Write-WbPortOwners $listeners
            Stop-WbWith 'LOCAL_PORT_BUSY'
        }
        $node = & $Adapter Node @{ State = $state }
        & $Adapter LocalPreflight @{ Settings = $Settings; Node = $node; PublicFallback = [bool]$PublicFallback }
        $conn = & $Adapter Connect @{ State = $state; PublicFallback = [bool]$PublicFallback }
        Save-WbState $Settings $state
        $export = $null
        $secret = $null
        try {
            $export = & $Adapter Export @{ State = $state }
            $state.sourceHashes = $export.Hashes
            $formal = & $Adapter Remote @{ State = $state; Connection = $conn; Action = 'preflight'; Secret = $null }
            if (!(Test-WbFormal $formal)) { Stop-WbWith 'FORMAL_CONTAINER_UNVERIFIED' }
            $state.remote.formalSnapshot = $formal
            $state.remote.stagePhase = 'PENDING'
            Save-WbState $Settings $state
            $null = & $Adapter Remote @{ State = $state; Connection = $conn; Action = 'prepare'; Secret = $null }
            & $Adapter Upload @{ State = $state; Connection = $conn; Export = $export }
            $state.remote.stagePhase = 'UPLOADED'
            Save-WbState $Settings $state
            & $Adapter RemoveExport @{ Export = $export }
            $export = $null
            $secret = Get-WbToken
            $state.remote.launchPending = $true
            Save-WbState $Settings $state
            $id = & $Adapter Remote @{ State = $state; Connection = $conn; Action = 'launch'; Secret = $secret }
            if ($id -cnotmatch '^[a-f0-9]{64}$') { Stop-WbWith 'REMOTE_CONTAINER_UNVERIFIED' }
            $state.remote.containerId = $id
            $tunnelArgs = @(Get-WbTunnelArguments $conn $state)
            $state.tunnel = & $Adapter Plan @{ Exe = $conn.Ssh; Arguments = $tunnelArgs }
            Save-WbState $Settings $state
            & $Adapter Spawn @{ State = $state; Plan = $state.tunnel; Arguments = $tunnelArgs; Secret = $null; Kind = 'Tunnel' }
            Save-WbState $Settings $state
            $bridgeArgs = @(Get-WbBridgeArguments $Settings $state)
            $state.bridge = & $Adapter Plan @{ Exe = $node; Arguments = $bridgeArgs }
            Save-WbState $Settings $state
            & $Adapter Spawn @{ State = $state; Plan = $state.bridge; Arguments = $bridgeArgs; Secret = $secret; Kind = 'Bridge' }
            $secret = $null
            Save-WbState $Settings $state
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $ready = $false
            do {
                $evidenceId = & $Adapter Ready @{ State = $state }
                if ($evidenceId) {
                    if (!(Test-WbEvidenceId $evidenceId)) { Stop-WbWith 'READINESS_EVIDENCE_ID_INVALID' }
                    $observed = & $Adapter Remote @{ State = $state; Connection = $conn; Action = 'observe'; Secret = $null }
                    if ($observed -cne $state.remote.containerId) { Stop-WbWith 'REMOTE_CONTAINER_UNVERIFIED' }
                    $ready = $true
                    break
                }
                & $Adapter Wait @{}
            } while ($clock.Elapsed.TotalSeconds -lt 35)
            if (!$ready) { Stop-WbWith 'READINESS_TIMEOUT' }
            $state.evidenceId = $evidenceId
            $state.status = 'RUNNING'
            Save-WbState $Settings $state
        } catch {
            $startFailure = Get-WbErrorCode $_
            $secret = $null
            Set-WbRecovery $Settings $state $startFailure
            if (!(Invoke-WbRetire $Settings $state $Adapter -PublicFallback:$PublicFallback -Rollback)) {
                Write-Host "[face-workbench] startup failed: $startFailure"
                Stop-WbWith 'RECOVERY_REQUIRED'
            }
            throw
        } finally {
            if ($export) { & $Adapter RemoveExport @{ Export = $export } }
        }
        Write-WbReady $state -NoBrowser:$NoBrowser -Adapter $Adapter
    } finally { $lock.Dispose() }
}

function Invoke-WbStop {
    param($Settings, [switch]$PublicFallback, [scriptblock]$Adapter = { param($Op, $Ctx) Invoke-WbProduction $Op $Ctx })
    $lock = Open-WbLock $Settings
    try {
        $state = Get-WbState $Settings
        if (!$state -or $state.status -eq 'STOPPED') {
            $portState = if ($state) { $state } else { New-WbState $Settings.Config }
            $listeners = @(& $Adapter Ports @{ State = $portState })
            if ($listeners.Count) {
                Write-WbPortOwners $listeners
                Stop-WbWith 'LOCAL_PORT_BUSY'
            }
            Write-Host '[PASS] face-workbench STOPPED (no active owned runtime; local ports free)'
            return
        }
        $state.status = 'STOPPING'
        $state.lastIssue = 'WB_STOP_IN_PROGRESS'
        Save-WbState $Settings $state
        if (!(Invoke-WbRetire $Settings $state $Adapter -PublicFallback:($PublicFallback -or $state.publicFallback))) {
            Stop-WbWith 'RECOVERY_REQUIRED'
        }
        Write-Host '[PASS] face-workbench STOPPED (owned runtime gone; source history preserved)'
    } finally { $lock.Dispose() }
}
