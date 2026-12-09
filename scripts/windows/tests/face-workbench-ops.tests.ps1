[CmdletBinding()]
param()

# Tests use an injected lifecycle adapter and short-lived local Node fixtures.
# They do not invoke Tailscale, SSH, SCP, Azure, Docker, a browser, or a camera.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\face-workbench-common.ps1')
$script:TestPassed = 0
$script:TestFailed = 0
$script:TestSkipped = 0
$script:TestRoot = Join-Path ([IO.Path]::GetTempPath()) ('wb-ops-test-' + [guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($script:TestRoot)
$script:CaseFiles = [System.Collections.Generic.List[string]]::new()
$script:FixtureEvidence = 'exploratory/p2-d4-exploratory-2026-12-08T12-34-56-789Z-deadbeef.jsonl'
$script:FixtureId = 'd' * 64
$script:FixtureFormal = ('c' * 64) + '|exited|0|2026-12-07T13:11:43.804076949Z|0|no|' + $script:WbImage
$script:LegacyCommit = 'b924f2e3efaaf174d2ee1f87ccc46a8dc65498c0'
$script:FrozenCommit = '98d8ae3b5cf9244079a7b19ad2fcb082f3c8e07f'
$script:StrictRule = 'p2-d4-strict-same-frame-v1'
$script:PoseRule = 'p2-f-r03-pose-diagnostic-v1'

function Assert-Test {
    param([bool]$Ok, [string]$Message)
    if (!$Ok) { throw $Message }
}

function Expect-TestFailure {
    param([string]$Code, [scriptblock]$Body)
    try { & $Body } catch {
        Assert-Test ((Get-WbErrorCode $_) -ceq $Code) ("Expected $Code, got " + (Get-WbErrorCode $_))
        return
    }
    throw "Expected $Code, but succeeded"
}

function Test-Case {
    param([string]$Name, [scriptblock]$Body)
    try {
        & $Body
        $script:TestPassed++
        Write-Host "[PASS] $Name"
    } catch {
        $script:TestFailed++
        Write-Host "[FAIL] $Name : $($_.Exception.Message)"
        Write-Host $_.ScriptStackTrace
    }
}

function Get-TestSettings {
    param([string]$Name, [hashtable]$Config = @{})
    $state = Join-Path $script:TestRoot ($Name + '.json')
    $file = Join-Path $script:TestRoot ($Name + '.config.json')
    $script:CaseFiles.Add($state)
    $script:CaseFiles.Add($state + '.lock')
    $script:CaseFiles.Add($file)
    [IO.File]::WriteAllText($file, (ConvertTo-Json -InputObject $Config -Compress), $script:WbUtf8)
    return Get-WbSettings -StatePath $state -ConfigPath $file
}

function Get-TestLoopbackPort {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { return ([Net.IPEndPoint]$listener.LocalEndpoint).Port }
    finally { $listener.Stop() }
}

function Set-TestLegacyState {
    param($Settings, [string]$Status)
    $state = Get-WbState $Settings
    $state.status = $Status
    $state.frozenDiagCommit = $script:LegacyCommit
    $state.PSObject.Properties.Remove('diagnosticRuleVersion')
    # Write the old schema as a fixture without letting the new saver normalize it.
    [IO.File]::WriteAllText($Settings.StatePath, (ConvertTo-Json $state -Depth 7), $script:WbUtf8)
    return [IO.File]::ReadAllText($Settings.StatePath)
}

function Reset-Fake {
    $script:Fake = [ordered]@{
        events = [Collections.Generic.List[string]]::new()
        token = $null; id = $null; bridge = $false; tunnel = $false; localBusy = $false
        readyBusy = $false; receipt = $true; evidence = $script:FixtureEvidence
        resumeState = 'READY'; openedUrl = $null
        failAt = $null; errorCode = $null; launchDisconnect = $false
    }
}

$script:FakeAdapter = {
    param($Op, $Ctx)
    $eventName = $Op
    if ($Op -ceq 'Remote') { $eventName += ':' + $Ctx.Action }
    if ($Op -ceq 'Connect') { $eventName += ':' + $Ctx.PublicFallback }
    if ($Op -in @('Spawn', 'StopLocal')) { $eventName += ':' + $Ctx.Kind }
    $script:Fake.events.Add($eventName)
    if ($script:Fake.failAt -ceq $eventName) { Stop-WbWith $script:Fake.errorCode }
    switch ($Op) {
        'Node' { return 'C:\Program Files\nodejs\node.exe' }
        'Ports' { if ($script:Fake.bridge -or $script:Fake.tunnel -or $script:Fake.localBusy) { return 8766 } }
        'LocalPreflight' { return }
        'Connect' {
            Assert-Test (!$Ctx.Secret) 'A connection preflight received a secret'
            $ip = if ($Ctx.PublicFallback) { $script:WbPublic } else { $script:WbPrivate }
            return [pscustomobject]@{
                Ssh = 'C:\Windows\System32\OpenSSH\ssh.exe'
                Options = @('-F', 'none', '-o', 'StrictHostKeyChecking=yes', '-o', 'HostKeyAlias=20.247.49.90')
                Target = $Ctx.State.sshUser + '@' + $ip; Address = $ip
            }
        }
        'Export' {
            $hashes = [ordered]@{}
            foreach ($name in $script:WbSourceNames) { $hashes[$name] = 'b' * 64 }
            return [pscustomobject]@{ Hashes = [pscustomobject]$hashes }
        }
        'RemoveExport' { return }
        'Upload' {
            Assert-Test (!$Ctx.Secret) 'SCP received a secret'
            Assert-Test ($Ctx.State.remote.stagePath -cmatch '^p2-d4-stage/run-[0-9a-f]{32}/tools/p2_d4_diagnostics$') 'Invalid run-local stage'
        }
        'Remote' {
            if ($Ctx.Action -ne 'launch') { Assert-Test (!$Ctx.Secret) 'Remote read/stop received a secret' }
            switch ($Ctx.Action) {
                'preflight' { return $script:FixtureFormal }
                'launch' {
                    Assert-Test ($Ctx.Secret -cmatch '^[A-Za-z0-9_-]{43}$') 'No generated random URL-safe token'
                    Assert-Test ($Ctx.State.remote.launchPending) 'The recovery intent was not installed before launch'
                    Assert-Test (!(Get-WbRemoteScript launch $Ctx.State).Contains($Ctx.Secret)) 'Secret appeared in remote command text'
                    $script:Fake.token = $Ctx.Secret
                    $script:Fake.id = $script:FixtureId
                    if ($script:Fake.launchDisconnect) { Stop-WbWith 'SSH_UNREACHABLE' }
                    return $script:Fake.id
                }
                'observe' { return $script:Fake.id }
                'retire' {
                    Assert-Test ($null -eq $script:Fake.id -or $null -eq $Ctx.State.remote.containerId -or $Ctx.State.remote.containerId -ceq $script:Fake.id) 'Wrong remote container chosen'
                    Assert-Test (!$script:Fake.bridge -and !$script:Fake.tunnel) 'Remote teardown began before local shutdown'
                    $script:Fake.id = $null
                }
                'verify' {
                    Assert-Test (!$script:Fake.id) 'Remote container still running'
                    if ($Ctx.State.remote.stagePhase -ceq 'PENDING') { return 'STAGE_ABSENT' }
                }
            }
        }
        'Plan' {
            Assert-Test (!$Ctx.Secret) 'A staged command plan received a secret'
            return Get-WbProcessPlan $Ctx.Exe $Ctx.Arguments
        }
        'Spawn' {
            $Ctx.Plan.pid = if ($Ctx.Kind -ceq 'Bridge') { 12002 } else { 12001 }
            $Ctx.Plan.startUtcTicks = [DateTime]::UtcNow.Ticks
            $command = $Ctx.Arguments -join ' '
            if ($Ctx.Kind -ceq 'Bridge') {
                Assert-Test ($Ctx.Secret -ceq $script:Fake.token) 'Bridge does not have the same per-run token'
                Assert-Test (!$command.Contains($Ctx.Secret)) 'Secret appeared in Node argv'
                $loopbackArgs = "--mode exploratory --allow-camera --port $($Ctx.State.bridgePort) --upstream http://127.0.0.1:$($Ctx.State.tunnelPort)"
                Assert-Test ($command.Contains($loopbackArgs)) 'Bridge mode or loopback invariant changed'
                Assert-Test ($command.Contains('--diagnostic-rule-version ' + $script:PoseRule)) 'Bridge rule is not explicitly pinned'
                Assert-Test ($command.Contains($Ctx.State.controlPipe)) 'Missing private control pipe'
                $script:Fake.bridge = $true
            } else {
                Assert-Test (!$Ctx.Secret) 'SSH tunnel received a secret'
                Assert-Test ($command.Contains('-N -T -o ExitOnForwardFailure=yes')) 'SSH tunnel options are incomplete'
                Assert-Test ($command.Contains('ServerAliveInterval=15') -and $command.Contains('ServerAliveCountMax=3')) 'SSH tunnel keepalive values changed'
                Assert-Test ($command.Contains('-L 127.0.0.1:8879:127.0.0.1:8879')) 'SSH tunnel is not bound to loopback'
                Assert-Test ($command.Contains('StrictHostKeyChecking=yes') -and $command.Contains('HostKeyAlias=20.247.49.90')) 'SSH tunnel lost pinning'
                $script:Fake.tunnel = $true
            }
        }
        'Ready' {
            Assert-Test ($script:Fake.tunnel -and $script:Fake.bridge) 'Readiness ran before local services'
            if ($script:Fake.readyBusy) { Stop-WbWith 'READINESS_TIMEOUT' }
            return $script:Fake.evidence
        }
        'ObserveLocal' {
            Assert-Test ($script:Fake.tunnel -and $script:Fake.bridge) 'Local ownership missing'
            return [pscustomobject]@{ evidenceId = $script:Fake.evidence; browserResume = $script:Fake.resumeState }
        }
        'Open' { $script:Fake.openedUrl = $Ctx.Url }
        'StopLocal' {
            if ($Ctx.Kind -ceq 'Bridge') {
                $wasRunning = $script:Fake.bridge
                $script:Fake.bridge = $false
                return (!$wasRunning -or $script:Fake.receipt -or $Ctx.Rollback)
            }
            $script:Fake.tunnel = $false
            return $true
        }
    }
}

try {
    Test-Case 'BOM-free scripts parse and paths resolve from outside the Chinese repository' {
        $sources = @('face-workbench-common.ps1', 'start-face-workbench.ps1', 'stop-face-workbench.ps1', 'tests\face-workbench-ops.tests.ps1')
        foreach ($name in $sources) {
            $path = Join-Path (Join-Path $script:WbRepo 'scripts\windows') $name
            $bytes = [IO.File]::ReadAllBytes($path)
            Assert-Test (!($bytes[0] -eq 239 -and $bytes[1] -eq 187 -and $bytes[2] -eq 191)) 'Source has a UTF-8 BOM'
            Assert-Test ([Text.Encoding]::ASCII.GetString($bytes) -ceq $script:WbUtf8.GetString($bytes)) 'PS5.1 source has non-ASCII text'
            $tokens = $null; $issues = $null
            $null = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$issues)
            Assert-Test (!$issues) "$name has a parser error"
        }
        Push-Location $script:TestRoot
        try {
            $config = Get-TestSettings relative-config
            $settings = Get-WbSettings -StatePath '.\relative.json' -ConfigPath $config.ConfigPath
            Assert-Test ($settings.StatePath -ieq (Join-Path $script:TestRoot 'relative.json')) 'Relative state path resolution differs'
            $gitExe = (Get-Command git.exe -CommandType Application | Select-Object -First 1).Source
            $result = Invoke-WbCapture $gitExe @('-c', 'core.quotepath=false', 'rev-parse', '--show-toplevel')
            Assert-Test ($result.Code -eq 0) 'Git could not resolve the repository root'
            $gitRoot = $result.Text.Replace('/', '\')
            Assert-Test ([string]::Equals($script:WbRepo, $gitRoot, [StringComparison]::OrdinalIgnoreCase)) 'Repository root changed with cwd'
        } finally { Pop-Location }
    }

    Test-Case 'strict config, safe paths and runtime lock' {
        $s = Get-TestSettings config-ok @{ defaultSessionTtlMin = 5; defaultMaxTrials = 500; sshUser = 'azureuser' }
        Assert-Test ($s.Config.defaultSessionTtlMin -eq 5 -and $s.Config.defaultMaxTrials -eq 500) 'Valid config ignored'
        Expect-TestFailure 'WB_INVALID_CONFIG_FIELD' { Get-TestSettings config-secret @{ FACE_DIAG_TOKEN = 'forbidden' } }
        Expect-TestFailure 'WB_INVALID_CONFIG_VALUE' { Get-TestSettings config-port @{ bridgePort = 8879 } }
        Expect-TestFailure 'WB_INVALID_CONFIG_VALUE' { Get-TestSettings config-budget @{ defaultMaxTrials = 501 } }
        Expect-TestFailure 'WB_INVALID_CONFIG_VALUE' { Get-TestSettings config-rule-case @{ diagnosticRuleVersion = $script:PoseRule.ToUpperInvariant() } }
        Expect-TestFailure 'WB_INVALID_CONFIG_VALUE' { Get-TestSettings config-rule-number @{ diagnosticRuleVersion = 1 } }
        Expect-TestFailure 'WB_PATH_IN_REPOSITORY' { Get-WbSettings -StatePath (Join-Path $script:WbRepo 'should-not-write.json') -ConfigPath $s.ConfigPath }
        $lock = Open-WbLock $s
        try { Expect-TestFailure 'WB_RUNTIME_LOCK_BUSY' { Open-WbLock $s } }
        finally { $lock.Dispose() }
    }

    Test-Case 'real Git export matches Phase 1 commit, blob IDs, sizes and SHA-256 pins' {
        Assert-Test ($script:WbCommit -ceq $script:FrozenCommit -and
            $script:WbDiagnosticRuleStrict -ceq $script:StrictRule -and
            $script:WbDiagnosticRulePose -ceq $script:PoseRule -and
            $script:WbDiagnosticRuleVersion -ceq $script:PoseRule) 'Frozen diagnostic defaults changed'
        $expected = [ordered]@{
            '__init__.py' = @('4025ff20c79bb586e1f2c41d2cd42ab3d2490fce', 77, '3656ac260542ae029a6fcd6a40209aadf72b4cad3f5404ed2d3e6a12cd6411d5')
            'diagnostic_evaluator.py' = @('aa4991280f21e7fd3f1e7e8a6e67ac89f6b182e9', 21671, '66073cd82bffa181b2ec8b9f060a04cb41e23ae9064eadbf88c50520d9221bce')
            'diag_server.py' = @('2c4351c2844fb0dc0792e8e9a1756af061e11734', 28530, '3d6cde86463e0218c3e0fb9ba5c9c5cb2787e37cddf2c1047acee38e090cf56e')
            'identity_matcher.py' = @('6ca0bb239e6221b9be60984fc8b434e90c61263e', 7005, '039a3809709f99224143c63ba75bf357ffe7b8f306d81d99e8730ec3e5b339fa')
        }
        $settings = Get-TestSettings frozen-source
        $state = New-WbState $settings.Config
        $export = New-WbSourceExport $state
        try {
            Assert-Test ($export.Files.Count -eq $expected.Count -and
                $script:WbExpectedSourceHashes.Count -eq $expected.Count) 'Frozen source inventory changed'
            foreach ($path in $export.Files) {
                $name = [IO.Path]::GetFileName($path)
                $blob, $size, $hash = $expected[$name]
                $object = & git.exe -C $script:WbRepo hash-object --no-filters -- $path
                Assert-Test ($LASTEXITCODE -eq 0 -and $object -ceq $blob) "$name has the wrong Git blob ID"
                Assert-Test ((Get-Item -LiteralPath $path).Length -eq $size) "$name has the wrong byte count"
                Assert-Test ($export.Hashes.PSObject.Properties[$name].Value -ceq $hash -and
                    $script:WbExpectedSourceHashes[$name] -ceq $hash) "$name differs from the independent SHA-256 pin"
            }
        } finally { Remove-WbSourceExport $export }
    }

    Test-Case 'version conflicts in an otherwise valid config leave no state and make no SSH call' {
        foreach ($config in @(@{ frozenDiagCommit = $script:LegacyCommit }, @{ diagnosticRuleVersion = $script:StrictRule })) {
            Reset-Fake
            $name = 'old-config-' + @($config.Keys)[0]
            $settings = Get-TestSettings $name $config
            Expect-TestFailure 'WB_DIAGNOSTIC_VERSION_CONFLICT' { Invoke-WbStart $settings -Adapter $script:FakeAdapter }
            Assert-Test ($script:Fake.events.Count -eq 0 -and ![IO.File]::Exists($settings.StatePath)) 'Version conflict reached an adapter or wrote runtime state'
        }
    }

    Test-Case 'a bad fixed source pin fails the real export and recycles its temporary tree' {
        $settings = Get-TestSettings bad-source-pin
        $state = New-WbState $settings.Config
        $root = Join-Path ([IO.Path]::GetTempPath()) ('yixun-face-workbench-' + $state.runId)
        Assert-Test (![IO.Directory]::Exists($root)) 'Temp fixture would overwrite an existing directory'
        $original = $script:WbExpectedSourceHashes['diag_server.py']
        try {
            $script:WbExpectedSourceHashes['diag_server.py'] = '0' * 64
            Expect-TestFailure 'WB_SOURCE_HASH_MISMATCH' {
                $unexpected = New-WbSourceExport $state
                Remove-WbSourceExport $unexpected
            }
            Assert-Test (![IO.Directory]::Exists($root)) 'A pin mismatch left the export behind'
        } finally { $script:WbExpectedSourceHashes['diag_server.py'] = $original }
    }

    Test-Case 'an older partial stage authenticates against its saved source hashes, not the new pins' {
        $settings = Get-TestSettings old-partial-source @{ frozenDiagCommit = $script:LegacyCommit }
        $state = New-WbState $settings.Config
        $state.PSObject.Properties.Remove('diagnosticRuleVersion')
        $state.remote.stagePhase = 'PENDING'
        $historical = New-WbSourceExport $state -Recovery
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            $state.sourceHashes = $historical.Hashes
            Assert-Test ($state.sourceHashes.'diag_server.py' -cne $script:WbExpectedSourceHashes['diag_server.py']) 'Legacy source must differ from the current pin'
            $index = [array]::IndexOf($script:WbSourceNames, 'diag_server.py')
            $bytes = [IO.File]::ReadAllBytes($historical.Files[$index])
            $digest = [BitConverter]::ToString($sha.ComputeHash($bytes, 0, 128)).Replace('-', '').ToLowerInvariant()
            $proof = "STAGE_PARTIAL|${index}:128:$digest"
            Assert-WbPartialSourceProof $state $proof
            $state.sourceHashes.'diag_server.py' = $script:WbExpectedSourceHashes['diag_server.py']
            Expect-TestFailure 'WB_REMOTE_PARTIAL_STAGE_UNVERIFIED' { Assert-WbPartialSourceProof $state $proof }
        } finally { $sha.Dispose(); Remove-WbSourceExport $historical }
    }

    Test-Case 'historical STOPPED state can start a current run without altering the old run ID in advance' {
        Reset-Fake
        $settings = Get-TestSettings old-stopped
        Save-WbState $settings (New-WbState $settings.Config)
        $null = Set-TestLegacyState $settings 'STOPPED'
        $legacy = Get-WbState $settings
        Assert-Test ($legacy.status -ceq 'STOPPED' -and $null -eq $legacy.diagnosticRuleVersion) 'Old STOPPED state did not load'
        Invoke-WbStart $settings -NoBrowser -Adapter $script:FakeAdapter
        $state = Get-WbState $settings
        Assert-Test ($state.runId -cne $legacy.runId -and $state.status -ceq 'RUNNING' -and
            $state.frozenDiagCommit -ceq $script:FrozenCommit -and $state.diagnosticRuleVersion -ceq $script:PoseRule) 'A newly started run is not stamped with current pins'
        Invoke-WbStop $settings -Adapter $script:FakeAdapter
    }

    Test-Case 'historical RUNNING state cannot be reused and remains stoppable with an older config' {
        Reset-Fake
        $settings = Get-TestSettings old-running
        Invoke-WbStart $settings -NoBrowser -Adapter $script:FakeAdapter
        $currentJson = [IO.File]::ReadAllText($settings.StatePath)
        $script:Fake.events.Clear()
        $script:Fake.failAt = 'ObserveLocal'; $script:Fake.errorCode = 'DIAGNOSTIC_VERSION_CONFLICT'
        Expect-TestFailure 'WB_DIAGNOSTIC_VERSION_CONFLICT' { Invoke-WbStart $settings -Adapter $script:FakeAdapter }
        Assert-Test ($script:Fake.events -cnotcontains 'Open' -and
            [IO.File]::ReadAllText($settings.StatePath) -ceq $currentJson) 'A conflicting live Bridge altered the current run state'
        $script:Fake.failAt = $null
        $legacyJson = Set-TestLegacyState $settings 'RUNNING'
        $script:Fake.events.Clear()
        Expect-TestFailure 'WB_DIAGNOSTIC_VERSION_CONFLICT' { Invoke-WbStart $settings -Adapter $script:FakeAdapter }
        Assert-Test ($script:Fake.events.Count -eq 0 -and $script:Fake.bridge -and $script:Fake.tunnel -and
            $script:Fake.id -ceq $script:FixtureId -and [IO.File]::ReadAllText($settings.StatePath) -ceq $legacyJson) 'Version conflict opened or altered an older instance'
        $oldConfig = Get-TestSettings old-running-settings @{
            frozenDiagCommit = $script:LegacyCommit; diagnosticRuleVersion = $script:StrictRule
        }
        $oldConfig.StatePath = $settings.StatePath
        $oldConfig.LockPath = $settings.LockPath
        Invoke-WbStop $oldConfig -Adapter $script:FakeAdapter
        Assert-Test ((Get-WbState $oldConfig).status -ceq 'STOPPED' -and !$script:Fake.id -and
            !$script:Fake.bridge -and !$script:Fake.tunnel -and ($script:Fake.events -ccontains 'Remote:retire') -and
            ($script:Fake.events -ccontains 'Remote:verify')) 'Old config blocked safe shutdown and cleanup'
    }

    Test-Case 'historical RECOVERY_REQUIRED state can be retired and verified' {
        Reset-Fake
        $settings = Get-TestSettings old-recovery
        Invoke-WbStart $settings -NoBrowser -Adapter $script:FakeAdapter
        $null = Set-TestLegacyState $settings 'RECOVERY_REQUIRED'
        $script:Fake.events.Clear()
        Invoke-WbStop $settings -Adapter $script:FakeAdapter
        Assert-Test ((Get-WbState $settings).status -ceq 'STOPPED' -and !$script:Fake.id -and
            ($script:Fake.events -ccontains 'Remote:retire') -and ($script:Fake.events -ccontains 'Remote:verify')) 'Legacy recovery did not retire and verify its original run'
    }

    Test-Case 'private preflight requires the pinned tailnet peer online without using MagicDNS' {
        $online = '{"BackendState":"Running","Peer":{"node":{"Online":true,"TailscaleIPs":["100.105.79.96","fd7a:115c:a1e0::1"]}}}'
        Assert-Test (Test-WbTailscaleStatus $online) 'Pinned online peer not detected'
        Assert-Test (!(Test-WbTailscaleStatus ($online.Replace('100.105.79.96', '100.80.0.1')))) 'Wrong tailnet peer accepted'
        Assert-Test (!(Test-WbTailscaleStatus ($online.Replace('true', 'false')))) 'Offline peer accepted'
        Assert-Test (!(Test-WbTailscaleStatus ($online.Replace('Running', 'Stopped')))) 'Stopped daemon accepted'
    }

    Test-Case 'actual stop BAT from another cwd accepts Chinese paths and NoPause' {
        $ports = @()
        $reserved = @()
        try {
            for ($i = 0; $i -lt 2; $i++) {
                $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
                $listener.Start()
                $reserved += $listener
                $ports += ([Net.IPEndPoint]$listener.LocalEndpoint).Port
            }
        } finally { foreach ($listener in $reserved) { $listener.Stop() } }
        $name = ([char]0x6d4b).ToString() + [char]0x8bd5
        $s = Get-TestSettings $name @{ bridgePort = $ports[0]; tunnelPort = $ports[1] }
        Push-Location $script:TestRoot
        try {
            $output = & (Join-Path $script:WbRepo 'stop-face-workbench.bat') -NoPause -ConfigPath $s.ConfigPath -StatePath $s.StatePath
            Assert-Test ($LASTEXITCODE -eq 0 -and ($output -join ' ') -match 'STOPPED') 'BAT did not resolve the Chinese paths or return success'
        } finally { Pop-Location }
    }

    Test-Case 'junction ancestor is rejected without following it into the repository' {
        $junction = Join-Path $script:TestRoot 'junction'
        $null = New-Item -ItemType Junction -Path $junction -Target $script:WbRepo
        try {
            Expect-TestFailure 'WB_PATH_REPARSE_POINT' { Get-WbSettings -StatePath (Join-Path $junction 'should-not-write.json') }
        } finally { [IO.Directory]::Delete($junction, $false) }
    }

    Test-Case 'normal start, rotated evidence, busy repeat, graceful stop and idempotent stop' {
        Reset-Fake
        $s = Get-TestSettings normal
        Invoke-WbStart $s -NoBrowser -Adapter $script:FakeAdapter
        $run = Get-WbState $s
        Assert-Test ($run.status -ceq 'RUNNING' -and $run.remoteAddress -ceq '100.105.79.96' -and $run.remote.containerId -ceq $script:FixtureId) 'Start state differs'
        $json = [IO.File]::ReadAllText($s.StatePath)
        Assert-Test (!$json.Contains($script:Fake.token) -and !$json.Contains('FACE_DIAG_TOKEN')) 'Secret leaked into runtime state'
        $script:Fake.evidence = $script:FixtureEvidence.Replace('deadbeef', '0123abcd')
        $script:Fake.readyBusy = $true
        $script:Fake.resumeState = 'BUSY'
        $repeatOutput = Invoke-WbStart $s -Adapter $script:FakeAdapter 6>&1
        $repeated = Get-WbState $s
        Assert-Test ($repeated.runId -ceq $run.runId -and $repeated.evidenceId -cne $run.evidenceId -and $repeated.status -ceq 'RUNNING') 'Repeat altered live run or retained stale evidence'
        Assert-Test (@($script:Fake.events | Where-Object { $_ -ceq 'Spawn:Bridge' }).Count -eq 1) 'Repeat started a second bridge'
        Assert-Test ($script:Fake.events -cnotcontains 'Open') 'NoBrowser/repeat opened a browser'
        Assert-Test (($repeatOutput -join ' ') -match 'original page') 'Busy repeat did not explain how to continue'
        Assert-Test (@($script:Fake.events | Where-Object { $_ -ceq 'Ready' }).Count -eq 1) 'Busy repeat used mutating readiness'
        Invoke-WbStop $s -Adapter $script:FakeAdapter
        $stopped = Get-WbState $s
        Assert-Test ($stopped.status -ceq 'STOPPED' -and $stopped.remote.stagePath -ceq $run.remote.stagePath) 'Stop did not preserve source stage metadata'
        $events = $script:Fake.events.Count
        Invoke-WbStop $s -Adapter $script:FakeAdapter
        Assert-Test ($script:Fake.events.Count -eq ($events + 1) -and $script:Fake.events[-1] -ceq 'Ports') 'Idempotent stop made an SSH call'
    }

    Test-Case 'idle repeat reopens the guarded URL without starting anything; NoBrowser and unverified health skip it' {
        Reset-Fake
        $s = Get-TestSettings browser-resume
        Invoke-WbStart $s -NoBrowser -Adapter $script:FakeAdapter
        $run = Get-WbState $s
        $script:Fake.events.Clear()
        Invoke-WbStart $s -NoBrowser -Adapter $script:FakeAdapter
        Assert-Test ($script:Fake.events -cnotcontains 'Open') 'NoBrowser reopened a healthy live runtime'
        $script:Fake.events.Clear()
        $script:Fake.resumeState = 'UNAVAILABLE'
        $repeatOutput = Invoke-WbStart $s -Adapter $script:FakeAdapter 6>&1
        Assert-Test ($script:Fake.events -cnotcontains 'Open') 'Unverified health opened a browser'
        Assert-Test (($repeatOutput -join ' ') -match 'idle, healthy workbench could not be confirmed') 'Unverified repeat lacked a hint'
        $script:Fake.events.Clear()
        $script:Fake.resumeState = 'READY'
        Invoke-WbStart $s -Adapter $script:FakeAdapter
        Assert-Test ($script:Fake.openedUrl -ceq 'http://127.0.0.1:8766/#resume') 'Repeat opened an unguarded URL'
        Assert-Test (($script:Fake.events -join '|') -ceq 'Connect:False|Remote:observe|ObserveLocal|Open') 'Repeat did more than observe and open'
        $repeated = Get-WbState $s
        Assert-Test ($repeated.runId -ceq $run.runId -and $repeated.remote.containerId -ceq $run.remote.containerId) 'Repeat changed owned runtime'
    }

    Test-Case 'explicit public route retained for cleanup and no-state stop touches no process' {
        Reset-Fake
        $s = Get-TestSettings public
        Invoke-WbStop $s -Adapter $script:FakeAdapter
        Assert-Test ($script:Fake.events.Count -eq 1 -and $script:Fake.events[0] -ceq 'Ports') 'No-state stop touched an unknown process'
        Invoke-WbStart $s -PublicFallback -NoBrowser -Adapter $script:FakeAdapter
        Invoke-WbStop $s -Adapter $script:FakeAdapter
        Assert-Test (@($script:Fake.events | Where-Object { $_ -ceq 'Connect:True' }).Count -eq 2 -and
            $script:Fake.events -cnotcontains 'Connect:False') 'The original explicit public route was not reused'
    }

    Test-Case 'occupied local port or invalid host fingerprint causes no resource creation' {
        Reset-Fake
        $s = Get-TestSettings blocked
        $script:Fake.localBusy = $true
        Expect-TestFailure 'WB_LOCAL_PORT_BUSY' { Invoke-WbStart $s -NoBrowser -Adapter $script:FakeAdapter }
        Expect-TestFailure 'WB_LOCAL_PORT_BUSY' { Invoke-WbStop $s -Adapter $script:FakeAdapter }
        Assert-Test (!$script:Fake.id -and ![IO.File]::Exists($s.StatePath) -and $script:Fake.events -cnotcontains 'Connect:False') 'Local port collision made remote changes'
        $script:Fake.localBusy = $false
        $script:Fake.failAt = 'Connect:False'; $script:Fake.errorCode = 'HOST_KEY_UNVERIFIED'
        Expect-TestFailure 'WB_HOST_KEY_UNVERIFIED' { Invoke-WbStart $s -NoBrowser -Adapter $script:FakeAdapter }
        Assert-Test ($script:Fake.events -cnotcontains 'Connect:True' -and ![IO.File]::Exists($s.StatePath)) 'Host-key rejection tried a fallback'
    }

    Test-Case 'remote port, image, models and frozen source failures roll back' {
        foreach ($fault in @('REMOTE_PORT_BUSY', 'REMOTE_IMAGE_MISMATCH', 'REMOTE_MODELS_MISMATCH', 'REMOTE_SOURCE_MISMATCH', 'SOURCE_EXPORT_FAILED')) {
            Reset-Fake
            $s = Get-TestSettings $fault
            $script:Fake.failAt = switch ($fault) {
                'REMOTE_SOURCE_MISMATCH' { 'Remote:launch' }
                'SOURCE_EXPORT_FAILED' { 'Export' }
                default { 'Remote:preflight' }
            }
            $script:Fake.errorCode = $fault
            Expect-TestFailure ('WB_' + $fault) { Invoke-WbStart $s -NoBrowser -Adapter $script:FakeAdapter }
            Assert-Test ((Get-WbState $s).status -ceq 'STOPPED' -and !$script:Fake.bridge -and !$script:Fake.tunnel -and !$script:Fake.id) 'Rollback did not leave a stopped runtime'
            Assert-Test ($script:Fake.events -cnotcontains 'Open') 'Failed launch opened a browser'
        }
    }

    Test-Case 'readiness failure rolls back both owned processes and remote container' {
        Reset-Fake
        $s = Get-TestSettings readiness
        $script:Fake.readyBusy = $true
        Expect-TestFailure 'WB_READINESS_TIMEOUT' { Invoke-WbStart $s -NoBrowser -Adapter $script:FakeAdapter }
        Assert-Test ((Get-WbState $s).status -ceq 'STOPPED' -and !$script:Fake.id) 'Readiness rollback left an active run'
        Assert-Test ($script:Fake.events -ccontains 'Remote:retire' -and $script:Fake.events -ccontains 'Remote:verify') 'Readiness rollback did not verify cloud teardown'
    }

    Test-Case 'real loopback readiness rejects missing or outdated rules and HTTP 502 without retrying' {
        # Keep HTTP status handling, JSON validation and startup rollback real;
        # emulate only OS ownership checks and Azure/tunnel lifecycle.
        function Test-WbLocalOwnership { param($State) return $true }
        function Test-WbUnauthenticatedTunnel { param($Port) return $true }
        $adapter = {
            param($Op, $Ctx)
            if ($Op -ceq 'Ready') { return (Test-WbBridgeReady $Ctx.State) }
            if ($Op -ceq 'Wait') { Stop-WbWith 'TEST_READINESS_RETRIED' }
            & $script:FakeAdapter $Op $Ctx
        }
        $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
        $server = @'
const f = JSON.parse(process.argv[1]);
require("node:http").createServer((req, res) => {
  if (req.url === "/bridge/config") {
    res.writeHead(200, {"Content-Type": "application/json"}).end(JSON.stringify(f.config));
  } else if (req.url === "/bridge/diag/health") {
    res.writeHead(f.status, {"Content-Type": "application/json"}).end(JSON.stringify(f.health));
  } else {
    res.writeHead(200, {"Content-Type": "text/html"}).end("<!doctype html><script src=diag-app.mjs></script>");
  }
}).listen(Number(process.argv[2]), "127.0.0.1");
'@
        foreach ($variant in @('ready', 'missing-health', 'old-health', 'explicit-502', 'old-config')) {
            Reset-Fake
            $port = Get-TestLoopbackPort
            $settings = Get-TestSettings ("http-" + $variant) @{ bridgePort = $port }
            $health = @{
                status = 'UP'; mode = 'ISOLATED_MODELS'; diagnosticRuleVersion = $script:PoseRule
                upstreamBusy = $false; recoveryRequired = $false; remoteCompletionUnverified = $false
            }
            $config = @{
                mode = 'EXPLORATORY'; allowCamera = $true; diagnosticRuleVersion = $script:PoseRule
                spec = 'p2-d4-unmirrored-exploratory-workbench-v1'; evidenceId = $script:FixtureEvidence
                clientAssets = @{ mediaPipeVersion = '0.10.35'; faceLandmarker = 'float16/1'; guideConfigVersion = 'p2-d4-guide-candidate-v1' }
                serverModels = @{ modelVersion = 'r02-bundle-v1'; modelBundleVersion = 'r02-bundle-v1'; policyVersion = 'r02-policy-v1';
                    preprocessVersion = 'r02-bgr112-sface-minifas80-v1' }
                upstreamGate = @{ inFlight = 0; busy = $false; recoveryRequired = $false; remoteCompletionUnverified = $false }
                bridgeSecurityLocked = $false; shuttingDown = $false
            }
            $status = 200
            switch ($variant) {
                'missing-health' { $health.Remove('diagnosticRuleVersion') }
                'old-health' { $health.diagnosticRuleVersion = $script:StrictRule }
                'explicit-502' {
                    $status = 502
                    $health = @{ publicErrorCode = 'DIAGNOSTIC_RULE_VERSION_MISMATCH' }
                }
                'old-config' { $config.diagnosticRuleVersion = $script:StrictRule }
            }
            $data = ConvertTo-Json -InputObject @{ status = $status; config = $config; health = $health } -Depth 5 -Compress
            $arguments = @('-e', $server, $data, [string]$port)
            $plan = Get-WbProcessPlan $node $arguments
            try {
                Start-WbOwnedProcess $plan $arguments
                $listening = $false
                for ($i = 0; $i -lt 20 -and !$listening; $i++) {
                    $listening = [bool](Get-WbLocalHttp $port '/' 'text/html')
                    if (!$listening) { Start-Sleep -Milliseconds 50 }
                }
                Assert-Test $listening "Loopback fixture did not start ($variant)"
                if ($variant -ceq 'ready') {
                    Invoke-WbStart $settings -NoBrowser -Adapter $adapter
                    Assert-Test ((Get-WbState $settings).status -ceq 'RUNNING') 'Consistent health and config did not pass readiness'
                    Invoke-WbStop $settings -Adapter $script:FakeAdapter
                } else {
                    Expect-TestFailure 'WB_DIAGNOSTIC_VERSION_CONFLICT' { Invoke-WbStart $settings -Adapter $adapter }
                    Assert-Test ((Get-WbState $settings).status -ceq 'STOPPED' -and !$script:Fake.id -and
                        !$script:Fake.bridge -and !$script:Fake.tunnel -and ($script:Fake.events -ccontains 'Remote:retire') -and
                        ($script:Fake.events -ccontains 'Remote:verify') -and ($script:Fake.events -cnotcontains 'Open')) "Version conflict did not roll back ($variant)"
                }
            } finally { $null = Stop-WbLocalProcess ([pscustomobject]@{tunnel=$plan}) Tunnel }
        }
    }

    Test-Case 'unknown launch outcome and subsequent SSH disconnect recovery' {
        Reset-Fake
        $s = Get-TestSettings lost-launch
        $script:Fake.launchDisconnect = $true
        Expect-TestFailure 'WB_SSH_UNREACHABLE' { Invoke-WbStart $s -NoBrowser -Adapter $script:FakeAdapter }
        Assert-Test (!$script:Fake.id -and (Get-WbState $s).status -ceq 'STOPPED') 'Lost launch acknowledgement was not safely recovered'
        Reset-Fake
        $s = Get-TestSettings disconnected
        Invoke-WbStart $s -NoBrowser -Adapter $script:FakeAdapter
        $script:Fake.failAt = 'Remote:retire'; $script:Fake.errorCode = 'SSH_UNREACHABLE'
        Expect-TestFailure 'WB_RECOVERY_REQUIRED' { Invoke-WbStop $s -Adapter $script:FakeAdapter }
        Assert-Test (!$script:Fake.bridge -and !$script:Fake.tunnel -and $script:Fake.id -and
            (Get-WbState $s).status -ceq 'RECOVERY_REQUIRED') 'SSH loss did not leave actionable state'
        Expect-TestFailure 'WB_RECOVERY_REQUIRED' { Invoke-WbStart $s -NoBrowser -Adapter $script:FakeAdapter }
        $script:Fake.failAt = $null
        Invoke-WbStop $s -Adapter $script:FakeAdapter
        Assert-Test (!$script:Fake.id -and (Get-WbState $s).status -ceq 'STOPPED') 'Reconnected stop failed to finish prior run'
    }

    Test-Case 'inconclusive pipe or unknown ownership prevents a false stopped receipt' {
        Reset-Fake
        $s = Get-TestSettings unclear-stop
        Invoke-WbStart $s -NoBrowser -Adapter $script:FakeAdapter
        $script:Fake.receipt = $false
        Expect-TestFailure 'WB_RECOVERY_REQUIRED' { Invoke-WbStop $s -Adapter $script:FakeAdapter }
        Assert-Test ((Get-WbState $s).lastIssue -ceq 'WB_SHUTDOWN_RECEIPT_UNVERIFIED') 'Incomplete pipe ACK was treated as complete'
        Invoke-WbStop $s -Adapter $script:FakeAdapter
        Assert-Test ((Get-WbState $s).status -ceq 'STOPPED') 'Audit did not recognize already released resources'
        $receipt = [pscustomobject]@{status='SHUTDOWN_COMPLETE'; inFlightSettled=$true; templateCleared=$true; evidenceFlushed=$true; sessionClosed=$true; remoteCompletionUnverified=$false}
        Assert-Test (Test-WbShutdownReceipt $receipt) 'Well-formed control response rejected'
        $receipt.remoteCompletionUnverified = $true
        Assert-Test (!(Test-WbShutdownReceipt $receipt)) 'Unknown remote completion was considered settled'
        $receipt.remoteCompletionUnverified = 'false'
        Assert-Test (!(Test-WbShutdownReceipt $receipt)) 'String substituted for control boolean'
    }

    Test-Case 'state rejects unknown fields before writing' {
        $s = Get-TestSettings schema
        $fakeState = New-WbState $s.Config
        foreach ($badRule in @($script:PoseRule.ToUpperInvariant(), 'unknown-rule', 1)) {
            $fakeState.diagnosticRuleVersion = $badRule
            Expect-TestFailure 'WB_INVALID_STATE' { Save-WbState $s $fakeState }
        }
        $fakeState.diagnosticRuleVersion = $null
        Assert-WbState $fakeState
        $fakeState | Add-Member NoteProperty FaceDiagToken 'never-write'
        Expect-TestFailure 'WB_INVALID_STATE' { Save-WbState $s $fakeState }
        Assert-Test (![IO.File]::Exists($s.StatePath)) 'An invalid state file was written'
    }

    Test-Case 'native child identity verifies PID/start time and leaves a simulated reused PID untouched' {
        $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
        $arguments = @('-e', ('setTimeout(()=>{},15000);/*' + [guid]::NewGuid().ToString('N') + '*/'))
        $plan = Get-WbProcessPlan $node $arguments
        try {
            Start-WbOwnedProcess $plan $arguments
            $found = Find-WbOwnedProcess $plan
            Assert-Test (!!$found) 'Could not identify the native Windows child'
            $found.Dispose()
            $reused = [pscustomobject]@{exePath=$plan.exePath;commandSha256=$plan.commandSha256;pid=$plan.pid;startUtcTicks=$plan.startUtcTicks - 1000}
            Assert-Test (Stop-WbLocalProcess ([pscustomobject]@{tunnel=$reused}) Tunnel) 'Reused PID cleanup returned false'
            $found = Find-WbOwnedProcess $plan
            Assert-Test (!!$found) 'Child with a mismatched start time was killed'
            $found.Dispose()
        } finally { $null = Stop-WbLocalProcess ([pscustomobject]@{tunnel=$plan}) Tunnel }
        Assert-Test (!(Find-WbOwnedProcess $plan)) 'Owned native child still running'
    }

    Test-Case 'native subprocess receives LF stdin; token absent from its environment and command line' {
        $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
        $secret = Get-WbToken
        $expected = $script:WbUtf8.GetByteCount($secret + [char]10)
        $existing = $env:FACE_DIAG_TOKEN
        try {
            $env:FACE_DIAG_TOKEN = 'offline-test-parent-environment-marker'
            $probe = Invoke-WbCapture $node @('-e', 'const a=[];process.stdin.on("data",b=>a.push(b));process.stdin.on("end",()=>{const b=Buffer.concat(a);console.log(b.length,b.at(-1),process.env.FACE_DIAG_TOKEN===undefined);});') -InputLine $secret
            Assert-Test (!$probe.Code -and $probe.Text -ceq "$expected 10 true") 'stdin transfer was not exactly one LF line or exported the token'
            Assert-Test ($env:FACE_DIAG_TOKEN -ceq 'offline-test-parent-environment-marker') 'The parent environment was modified by the process launcher'
        } finally { $env:FACE_DIAG_TOKEN = $existing; $secret = $null }
    }

    Test-Case 'real loopback 401 probe sends no token headers' {
        $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
        $reserve = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $reserve.Start()
        try { $port = ([Net.IPEndPoint]$reserve.LocalEndpoint).Port } finally { $reserve.Stop() }
        $code = 'require("node:http").createServer((req,res)=>{res.statusCode=req.url==="/diag/v1/health"&&!req.headers["x-face-diag-token"]&&!req.headers.authorization?401:403;res.end();}).listen(' + $port + ',"127.0.0.1");'
        $arguments = @('-e', $code)
        $plan = Get-WbProcessPlan $node $arguments
        try {
            Start-WbOwnedProcess $plan $arguments
            $ok = $false
            for ($i = 0; $i -lt 20 -and !$ok; $i++) {
                $ok = Test-WbUnauthenticatedTunnel $port
                if (!$ok) { Start-Sleep -Milliseconds 50 }
            }
            Assert-Test $ok 'The local probe failed to confirm an unauthenticated HTTP 401'
        } finally { $null = Stop-WbLocalProcess ([pscustomobject]@{tunnel=$plan}) Tunnel }
    }

    Test-Case 'remote shell isolates the approved image and verifies names and hashes' {
        $s = Get-TestSettings shell
        $state = New-WbState $s.Config
        Save-WbState $s $state
        $body = Get-WbRemoteScript launch $state
        Assert-Test ($body.Contains('--rm --pull=never') -and $body.Contains('--label "yixun.workbench.run_id=$run"') -and
            $body.Contains('--log-driver=none') -and $body.Contains('--read-only --cap-drop=ALL') -and
            $body.Contains('--host 127.0.0.1') -and $body.Contains('flock -x -w 20 9') -and $body.Contains('docker container stop -t 10')) 'Container isolation or remote fencing is incomplete'
        Assert-Test (@($script:WbModelPins | Where-Object { $body.Contains($_) }).Count -eq 5) 'A model or manifest pin is missing'
        Assert-Test ($body.Contains('readonly diagnostic_rule=' + "'" + $script:PoseRule + "'") -and
            $body.Contains('case "$diagnostic_rule" in') -and $body.Contains('*) fail DIAGNOSTIC_VERSION_CONFLICT ;;') -and
            $body.Contains('--diagnostic-rule-version "$diagnostic_rule"')) 'Launch does not pin and validate the explicit diagnostic rule'
        $legacy = New-WbState $s.Config
        $legacy.PSObject.Properties.Remove('diagnosticRuleVersion')
        $oldBridgeArgs = @(Get-WbBridgeArguments $s $legacy)
        Assert-Test ($oldBridgeArgs -cnotcontains '--diagnostic-rule-version') 'A missing historical rule silently injected the new rule'
    }

    $gitExe = (Get-Command git.exe -CommandType Application | Select-Object -First 1).Source
    $bash = Join-Path (Split-Path (Split-Path $gitExe)) 'bin\bash.exe'
    if ([IO.File]::Exists($bash)) {
        Test-Case 'all six remote shell actions parse and check_existing enforces exact new and historical Cmd' {
            $settings = Get-TestSettings shell-rules
            $legacyCmd = '["python","-B","-m","tools.p2_d4_diagnostics.diag_server","--host","127.0.0.1","--port","8879"]'
            $phase2Cmd = $legacyCmd.Substring(0, $legacyCmd.Length - 1) + ',"--diagnostic-rule-version","' + $script:PoseRule + '"]'
            foreach ($isLegacy in @($false, $true)) {
                $state = New-WbState $settings.Config
                if ($isLegacy) {
                    $state.frozenDiagCommit = $script:LegacyCommit
                    $state.PSObject.Properties.Remove('diagnosticRuleVersion')
                }
                Save-WbState $settings $state
                foreach ($action in @('preflight', 'prepare', 'launch', 'observe', 'retire', 'verify')) {
                    $body = Get-WbRemoteScript $action $state
                    Assert-Test ($body -cnotmatch '[^\x00-\x7F]' -and !$body.Contains([string][char]13)) "$action script is not ASCII/LF (legacy=$isLegacy)"
                    $result = Invoke-WbCapture $bash @('-n') -InputLine $body
                    Assert-Test (!$result.Code) "$action rejected by bash -n (legacy=$isLegacy)"
                }
                $prefix = $body.Substring(0, $body.IndexOf('set -euo pipefail', [StringComparison]::Ordinal))
                $check = [regex]::Match($body, '(?ms)^check_existing\(\) \{.*?^\}$').Value
                Assert-Test (!!$check) 'The real check_existing function could not be exercised'
                # Execute the real shell function with controlled Docker inspect metadata.
                # This test must never call the actual Docker CLI or the cloud.
                $shell = @'
set -euo pipefail
launch_pending=1
fail() { printf 'WB_ERROR %s\n' "$1"; exit 1; }
cid_by_name() { printf '%064d' 0; }
docker() { printf '/%s|%s|%s|host|%s' "$name" "$run" "$image" "$inspect_cmd"; }
'@
                foreach ($cmd in @($legacyCmd, $phase2Cmd)) {
                    $mockInspect = "inspect_cmd='$cmd'"
                    $probe = @($prefix, $shell, $mockInspect, $check, 'check_existing') -join [char]10
                    $result = Invoke-WbCapture $bash @('-s') -InputLine $probe
                    $expectedMatch = $isLegacy -eq ($cmd -ceq $legacyCmd)
                    if ($expectedMatch) {
                        Assert-Test (!$result.Code) "Matching owned container Cmd was rejected (legacy=$isLegacy)"
                    } else {
                        Assert-Test ($result.Code -eq 1 -and $result.Text -ceq 'WB_ERROR REMOTE_CONTAINER_NOT_OWNED') "A container with a mismatched Cmd was accepted or not classified (legacy=$isLegacy)"
                    }
                }
            }
        }
    } else {
        $script:TestSkipped++
        Write-Host '[SKIP] Git for Windows bash.exe not found; generated shell syntax/command matrix not run'
    }
} finally {
    # Fixtures are known files, in a directory created exclusively for the tests.
    foreach ($fixture in $script:CaseFiles) {
        if ([IO.File]::Exists($fixture)) { [IO.File]::Delete($fixture) }
    }
    if (![IO.Directory]::GetFileSystemEntries($script:TestRoot).Length) { [IO.Directory]::Delete($script:TestRoot) }
}
Write-Host ("Offline Windows orchestration: {0} passed, {1} failed, {2} skipped (PowerShell {3})" -f $script:TestPassed, $script:TestFailed, $script:TestSkipped, $PSVersionTable.PSVersion)
if ($script:TestFailed) { exit 1 }
exit 0
