# Offline tests. No SSH, HTTP, Maven, database, or service is started.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\face-tunnel-common.ps1')
$root = Join-Path ([IO.Path]::GetTempPath()) ('Yixun face tunnel tests ' + [guid]::NewGuid().ToString('N'))
$paths = Get-FacePaths $root
$null = [IO.Directory]::CreateDirectory($paths.Tmp)
$script:passed = 0

function Assert-Case([bool]$Condition, [string]$Message) {
    if (!$Condition) { throw $Message }
}
function Expect-Failure([string]$Reason, [scriptblock]$Action) {
    try { $null = & $Action }
    catch {
        Assert-Case ($_.Exception.Message -ceq $Reason) ("Expected $Reason; actual stage differs.")
        return
    }
    throw "Expected $Reason but the operation succeeded."
}
function Test-Case([string]$Name, [scriptblock]$Action) {
    & $Action
    $script:passed++
    Write-Host "[PASS] $Name"
}

$oldDb = $env:DB_URL
$oldSpring = $env:SPRING_DATASOURCE_URL
$keyEnv = @('FACE_TEMPLATE_KEY_VERSION', 'FACE_TEMPLATE_MASTER_KEY', 'FACE_RATE_LIMIT_KEY',
    'FACE_TEMPLATE_PREVIOUS_KEYS', 'FACE_AUTH_LOCAL_DB_FRESH')
$oldKeyEnv = @{}
foreach ($name in $keyEnv) {
    $oldKeyEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
function Clear-FaceTestKeyEnv {
    foreach ($name in $keyEnv) { [Environment]::SetEnvironmentVariable($name, [NullString]::Value, 'Process') }
}
Clear-FaceTestKeyEnv
try {
    $env:DB_URL = 'jdbc:mysql://localhost:3306/population_miniterm?useUnicode=true&serverTimezone=Asia/Shanghai'
    $env:SPRING_DATASOURCE_URL = $null

    Test-Case 'a loopback database without original keys needs explicit fresh-schema confirmation' {
        function Get-FaceRemoteToken { throw 'UNEXPECTED_SSH_CALL' }
        foreach ($marker in @($null, 'yes')) {
            $env:FACE_AUTH_LOCAL_DB_FRESH = $marker
            Expect-Failure 'LOCAL_KEYS_MISSING' { Initialize-FaceRuntime $paths }
            Assert-Case (!(Test-Path -LiteralPath $paths.Keys)) 'A key file was created for an unconfirmed database.'
        }
        Assert-Case ((Read-FacePrivateFile $paths.Runtime) -ceq (ConvertTo-FaceEnvText $script:FaceDisabled)) 'Password-only state lost.'

        $env:FACE_AUTH_LOCAL_DB_FRESH = 'true'
        $env:SPRING_DATASOURCE_URL = 'jdbc:mysql://192.0.2.1/shared'
        Expect-Failure 'DATABASE_NOT_LOCAL' { Initialize-FaceRuntime $paths }
        Assert-Case (!(Test-Path -LiteralPath $paths.Keys)) 'A key file was created for a nonlocal database.'
        $env:SPRING_DATASOURCE_URL = $null
        $env:FACE_AUTH_LOCAL_DB_FRESH = $null
    }

    Test-Case 'original complete Java-compatible keys and previous keys remain as supplied without creating a file' {
        $env:FACE_TEMPLATE_KEY_VERSION = 'Old.2026:12-R2'
        $env:FACE_TEMPLATE_MASTER_KEY = 'aB' * 32
        $env:FACE_RATE_LIMIT_KEY = ('A' * 42) + 'E'
        $env:FACE_TEMPLATE_PREVIOUS_KEYS = 'Old.2026:11=' + ('12' * 32)
        $previous = $env:FACE_TEMPLATE_PREVIOUS_KEYS
        $keys = Get-FaceLocalKeys $paths
        Assert-Case ($keys.Count -eq 3 -and $keys.FACE_TEMPLATE_KEY_VERSION -ceq $env:FACE_TEMPLATE_KEY_VERSION -and
            $keys.FACE_TEMPLATE_MASTER_KEY -ceq $env:FACE_TEMPLATE_MASTER_KEY -and
            $keys.FACE_RATE_LIMIT_KEY -ceq $env:FACE_RATE_LIMIT_KEY) 'Original settings were changed.'
        Assert-Case ($env:FACE_TEMPLATE_PREVIOUS_KEYS -ceq $previous) 'Previous keys were changed.'
        Assert-Case (!(Test-Path -LiteralPath $paths.Keys)) 'Explicit keys were duplicated in a local key file.'
        Clear-FaceTestKeyEnv
    }

    Test-Case 'invalid, partial or previous-only explicit settings fail closed even when fresh was requested' {
        $env:FACE_AUTH_LOCAL_DB_FRESH = 'true'
        $env:FACE_TEMPLATE_PREVIOUS_KEYS = 'v1=' + ('12' * 32)
        Expect-Failure 'EXPLICIT_KEYS_INCOMPLETE' { Initialize-FaceRuntime $paths }
        Assert-Case ($env:FACE_TEMPLATE_PREVIOUS_KEYS -ceq ('v1=' + ('12' * 32))) 'Previous keys were changed.'
        $env:FACE_TEMPLATE_KEY_VERSION = 'v2-current'
        Expect-Failure 'EXPLICIT_KEYS_INCOMPLETE' { Initialize-FaceRuntime $paths }
        $env:FACE_TEMPLATE_MASTER_KEY = 'aB' * 32
        $env:FACE_RATE_LIMIT_KEY = 'ab' * 32
        Expect-Failure 'EXPLICIT_KEYS_FORMAT' { Initialize-FaceRuntime $paths }
        $env:FACE_RATE_LIMIT_KEY = ('A' * 42) + 'E='
        $env:FACE_TEMPLATE_KEY_VERSION = 'bad version'
        Expect-Failure 'EXPLICIT_KEYS_FORMAT' { Initialize-FaceRuntime $paths }
        Assert-Case (!(Test-Path -LiteralPath $paths.Keys)) 'Invalid settings triggered key generation.'
        Assert-Case ((Read-FacePrivateFile $paths.Runtime) -ceq (ConvertTo-FaceEnvText $script:FaceDisabled)) 'Disabled state lost.'
        Clear-FaceTestKeyEnv
    }

    Test-Case 'first generation is private and subsequent starts preserve both independent 32-byte keys' {
        $env:FACE_AUTH_LOCAL_DB_FRESH = 'true'
        $first = Use-FaceLock $paths { Get-FaceLocalKeys $paths }
        $keyFileHash = (Get-FileHash -LiteralPath $paths.Keys).Hash
        $env:FACE_AUTH_LOCAL_DB_FRESH = $null
        $second = Use-FaceLock $paths { Get-FaceLocalKeys $paths }
        Assert-FacePrivateFile $paths.Keys
        Assert-Case ($first.FACE_TEMPLATE_KEY_VERSION -ceq 'v1') 'Wrong key version.'
        Assert-Case ([Convert]::FromBase64String($first.FACE_TEMPLATE_MASTER_KEY).Length -eq 32) 'Wrong template key length.'
        Assert-Case ([Convert]::FromBase64String($first.FACE_RATE_LIMIT_KEY).Length -eq 32) 'Wrong rate key length.'
        Assert-Case ($first.FACE_TEMPLATE_MASTER_KEY -cne $first.FACE_RATE_LIMIT_KEY) 'Keys are not independent.'
        Assert-Case ((ConvertTo-FaceEnvText $first) -ceq (ConvertTo-FaceEnvText $second)) 'Kept keys changed.'
        Assert-Case ((Get-FileHash -LiteralPath $paths.Keys).Hash -ceq $keyFileHash) 'The key file was rewritten.'
        $plainFile = Join-Path $paths.Tmp 'non-private-fixture'
        [IO.File]::WriteAllText($plainFile, 'fixture')
        Expect-Failure 'PRIVATE_FILE_ACL' { Read-FacePrivateFile $plainFile }
    }

    Test-Case 'persisted keys agree by decoded bytes, fill absent values and reject conflicts without rewriting' {
        $fixture = Get-FacePaths (Join-Path $root 'original-key-recovery-fixture')
        $null = [IO.Directory]::CreateDirectory($fixture.Tmp)
        $version = 'restored_2026:R2'
        $storedMaster = ('A' * 42) + 'B='
        $storedRate = ('E' * 42) + 'E='
        $data = "FACE_TEMPLATE_MASTER_KEY=$storedMaster`r`nFACE_RATE_LIMIT_KEY=$storedRate`r`nFACE_TEMPLATE_KEY_VERSION=$version`r`n"
        Write-FacePrivateFile $fixture.Keys $data -CreateOnly
        $before = (Get-FileHash -LiteralPath $fixture.Keys).Hash
        $env:FACE_TEMPLATE_MASTER_KEY = '0' * 64
        $keys = Get-FaceLocalKeys $fixture
        Assert-Case ($keys.FACE_TEMPLATE_KEY_VERSION -ceq $version -and $keys.FACE_RATE_LIMIT_KEY -ceq $storedRate -and
            $keys.FACE_TEMPLATE_MASTER_KEY -ceq $env:FACE_TEMPLATE_MASTER_KEY) 'Agreeing partial configuration was changed or rejected.'

        $env:FACE_TEMPLATE_KEY_VERSION = $version
        $env:FACE_RATE_LIMIT_KEY = $storedRate.TrimEnd('=')
        $keys = Get-FaceLocalKeys $fixture
        Assert-Case ($keys.FACE_RATE_LIMIT_KEY -ceq $env:FACE_RATE_LIMIT_KEY) 'The original unpadded setting was changed.'

        $env:FACE_TEMPLATE_KEY_VERSION = 'RESTORED_2026:R2'
        Expect-Failure 'LOCAL_KEYS_CONFLICT' { Initialize-FaceRuntime $fixture }
        $env:FACE_TEMPLATE_KEY_VERSION = $version
        $env:FACE_TEMPLATE_MASTER_KEY = 'a1' * 32
        Expect-Failure 'LOCAL_KEYS_CONFLICT' { Initialize-FaceRuntime $fixture }
        $env:FACE_TEMPLATE_MASTER_KEY = 'not-a-key'
        Expect-Failure 'EXPLICIT_KEYS_FORMAT' { Initialize-FaceRuntime $fixture }
        Assert-Case ((Read-FacePrivateFile $fixture.Runtime) -ceq (ConvertTo-FaceEnvText $script:FaceDisabled)) 'Disabled state lost.'
        Assert-Case ((Get-FileHash -LiteralPath $fixture.Keys).Hash -ceq $before) 'Conflict changed the original key file.'
        Clear-FaceTestKeyEnv

        $malformed = $data.Replace('FACE_RATE_LIMIT_KEY', 'FACE_TEMPLATE_MASTER_KEY')
        Write-FacePrivateFile $fixture.Keys $malformed
        $env:FACE_AUTH_LOCAL_DB_FRESH = 'true'
        Expect-Failure 'LOCAL_KEYS_FORMAT' { Initialize-FaceRuntime $fixture }
        Assert-Case ((Read-FacePrivateFile $fixture.Keys) -ceq $malformed) 'Malformed original key file was replaced.'
        $env:FACE_AUTH_LOCAL_DB_FRESH = $null
    }

    Test-Case 'missing SSH authorization publishes only the protected disabled state' {
        function Get-FaceRemoteToken { throw 'UNEXPECTED_SSH_CALL' }
        Expect-Failure 'CREDENTIALS_MISSING' { Initialize-FaceRuntime $paths }
        $runtime = Read-FacePrivateFile $paths.Runtime
        Assert-Case ($runtime -ceq (ConvertTo-FaceEnvText $script:FaceDisabled)) 'Disabled state was not published.'
    }

    $null = [IO.Directory]::CreateDirectory($paths.Creds)
    [IO.File]::WriteAllText($paths.Identity, 'synthetic fixture; do not run SSH')
    $blob = [byte[]]::new(51)
    $header = [byte[]]@(0,0,0,11) + [Text.Encoding]::ASCII.GetBytes('ssh-ed25519') + [byte[]]@(0,0,0,32)
    [Array]::Copy($header, $blob, $header.Length)
    $pub = [Convert]::ToBase64String($blob)
    $pin = "100.105.79.96 ssh-ed25519 $pub"

    Test-Case 'known_hosts must contain one approved bare IPv4 and a correctly encoded Ed25519 key' {
        [IO.File]::WriteAllText($paths.KnownHosts, "# approved fixture`n$pin`n")
        Assert-Case ((Get-FacePinnedHost $paths) -ceq '100.105.79.96') 'Approved private target was not accepted.'
        [IO.File]::WriteAllText($paths.KnownHosts, $pin.Replace('100.105.79.96', '20.247.49.90'))
        Assert-Case ((Get-FacePinnedHost $paths) -ceq '20.247.49.90') 'Explicit approved public target was not accepted.'
        foreach ($bad in @("$pin`n$pin", $pin.Replace('100.105.79.96', '192.0.2.10'),
                $pin.Replace('100.105.79.96', '100.105.79.96,20.247.49.90'),
                $pin.Replace('100.105.79.96', '[100.105.79.96]:22'), $pin.Replace('ssh-ed25519', 'ssh-rsa'),
                ("100.105.79.96 ssh-ed25519 " + ('A' * 68)))) {
            [IO.File]::WriteAllText($paths.KnownHosts, $bad)
            Expect-Failure 'KNOWN_HOSTS_FORMAT' { Get-FacePinnedHost $paths }
        }
        [IO.File]::WriteAllText($paths.KnownHosts, $pin)
    }

    Test-Case 'unowned port occupation disables face without attempting SSH' {
        function Get-FacePortListeners { [pscustomobject]@{ LocalAddress = '127.0.0.1'; OwningProcess = 99999 } }
        function Get-FaceRemoteToken { throw 'UNEXPECTED_SSH_CALL' }
        Expect-Failure 'PORT_OCCUPIED' { Initialize-FaceRuntime $paths }
        Assert-Case ((Read-FacePrivateFile $paths.Runtime) -ceq (ConvertTo-FaceEnvText $script:FaceDisabled)) 'Disabled state lost.'
    }

    Test-Case 'remote and ambiguous datasource overrides degrade face without changing DB configuration' {
        $local = $env:DB_URL
        foreach ($override in @('jdbc:mysql://192.0.2.1:3306/shared',
                'jdbc:mysql://localhost,192.0.2.1/shared', 'jdbc:mysql://localhost/shared?socketFactory=bad')) {
            $env:SPRING_DATASOURCE_URL = $override
            Expect-Failure 'DATABASE_NOT_LOCAL' { Initialize-FaceRuntime $paths }
            Assert-Case ($env:DB_URL -ceq $local -and $env:SPRING_DATASOURCE_URL -ceq $override) 'Database configuration changed.'
        }
        $env:SPRING_DATASOURCE_URL = $null
        Assert-Case (Test-FaceLocalDatabase) 'Baseline local URL was rejected.'
    }

    Test-Case 'ownership needs the Windows executable and exact canonical identity and forwarding argument values' {
        $cmdLine = { param($Exe, $Items) (@($Exe) + $Items | ForEach-Object { ConvertTo-FaceWindowsArg $_ }) -join ' ' }
        $items = @(Get-FaceSshArgs $paths '100.105.79.96' -Tunnel)
        $command = & $cmdLine $paths.Ssh $items
        Assert-Case ((Get-FaceOwnedHost $paths $paths.Ssh $command) -ceq '100.105.79.96') 'Exact Windows command with spaces was rejected.'
        Assert-Case (!(Get-FaceOwnedHost $paths (Join-Path $root 'ssh.exe') $command)) 'Foreign executable was accepted.'
        foreach ($badItems in @(,@($items + 'extra') + ,@($items | ForEach-Object {
            if ($_ -ceq $paths.Identity) { $_ + '.wrong' } else { $_ }
        }) + ,@($items | ForEach-Object {
            if ($_ -ceq $script:FaceForward) { '127.0.0.1:18870:127.0.0.1:8871' } else { $_ }
        }))) {
            Assert-Case (!(Get-FaceOwnedHost $paths $paths.Ssh (& $cmdLine $paths.Ssh $badItems))) 'An unrelated argument list was accepted.'
        }
        $current = [Diagnostics.Process]::GetCurrentProcess()
        try {
            $ticks = $current.StartTime.ToUniversalTime().Ticks
            Write-FacePrivateFile $paths.State "$($current.Id)`n$ticks`n"
            Assert-Case (!(Get-FaceStateProcess $paths)) 'A live PowerShell PID was accepted as owned SSH.'
            Write-FacePrivateFile $paths.State "$($current.Id)`n$($ticks - 10)`n"
            Assert-Case (!(Get-FaceStateProcess $paths)) 'A reused PID with a different start time was accepted.'
        } finally { $current.Dispose() }
    }

    Test-Case 'ready tunnel publishes only the expected runtime values; failed readiness preserves live ownership state' {
        $expectedToken = 'a' * 64
        function Get-FaceStateProcess { [pscustomobject]@{ Process = [Diagnostics.Process]::GetCurrentProcess(); HostIp = '100.105.79.96' } }
        function Test-FaceOwnPort { return $true }
        function Get-FaceRemoteToken { return $expectedToken }
        function Test-FaceReadiness { param($Process, $Token) return $Token -ceq $expectedToken }
        $stateBefore = Read-FacePrivateFile $paths.State
        $runtime = Initialize-FaceRuntime $paths
        Assert-Case ($runtime.Count -eq 10 -and $runtime.FACE_AUTH_ENABLED -ceq 'true' -and
            $runtime.FACE_AUTH_SERVICE_AVAILABLE -ceq 'true' -and $runtime.FACE_INTERNAL_TOKEN -ceq $expectedToken -and
            $runtime.FACE_INFERENCE_BASE_URL -ceq 'http://127.0.0.1:18870') 'The ready runtime was not correct.'
        $disk = Read-FacePrivateFile $paths.Runtime
        Assert-Case ($disk -cnotmatch '(?:FACE_TEMPLATE_MASTER_KEY|FACE_RATE_LIMIT_KEY)=') 'Key material was written to the runtime file.'
        function Test-FaceReadiness { return $false }
        Expect-Failure 'SERVICE_NOT_READY' { Initialize-FaceRuntime $paths }
        Assert-Case ((Read-FacePrivateFile $paths.Runtime) -ceq (ConvertTo-FaceEnvText $script:FaceDisabled)) 'Stale face readiness remained enabled.'
        Assert-Case ((Read-FacePrivateFile $paths.State) -ceq $stateBefore) 'A failed probe discarded tunnel ownership state.'
    }

    Test-Case 'HTTP probes send the token only to the owned loopback and require exact 200 status' {
        Add-Type -AssemblyName System.Net.Http
        $fixtureToken = 'c' * 64
        $client = [pscustomobject]@{ Requests = 0; ExpectedToken = $fixtureToken; ReplyCode = 200; ReplyBody = '{"status":"UP"}' }
        $client | Add-Member -MemberType ScriptMethod -Name SendAsync -Value {
            param($request)
            $this.Requests++
            if ($request.RequestUri.AbsoluteUri -cne 'http://127.0.0.1:18870/internal/v1/health' -or
                @($request.Headers.GetValues('X-Face-Internal-Token'))[0] -cne $this.ExpectedToken) {
                throw 'Unexpected URI or token header.'
            }
            $response = [Net.Http.HttpResponseMessage]::new([Net.HttpStatusCode]$this.ReplyCode)
            $response.Content = [Net.Http.StringContent]::new($this.ReplyBody)
            $pending = [Threading.Tasks.TaskCompletionSource[Net.Http.HttpResponseMessage]]::new()
            $pending.SetResult($response)
            return $pending.Task
        }
        function Test-FaceOwnPort { return $true }
        Assert-Case (Test-FaceHttpStatus $client $null health UP $fixtureToken) 'Expected UP was rejected.'
        $client.ReplyBody = '{"status":"NOT_READY"}'
        Assert-Case (!(Test-FaceHttpStatus $client $null health UP $fixtureToken)) 'Unexpected status was accepted.'
        $client.ReplyCode = 302
        $client.ReplyBody = '{"status":"UP"}'
        Assert-Case (!(Test-FaceHttpStatus $client $null health UP $fixtureToken)) 'Non-200 was accepted.'
        function Test-FaceOwnPort { return $false }
        Assert-Case (!(Test-FaceHttpStatus $client $null health UP $fixtureToken) -and $client.Requests -eq 3) 'Unowned listener was contacted.'
    }

    Test-Case 'runtime cleanup removes the handoff and leaves the persisted keys and pinned credentials' {
        Write-FacePrivateFile $paths.Runtime (ConvertTo-FaceEnvText $script:FaceDisabled)
        Clear-FaceRuntimeFile $paths
        Assert-Case (!(Test-Path -LiteralPath $paths.Runtime)) 'Runtime handoff was not removed.'
        Assert-Case ((Test-Path -LiteralPath $paths.Keys) -and (Test-Path -LiteralPath $paths.Identity) -and
            (Test-Path -LiteralPath $paths.KnownHosts)) 'Persistent credentials were removed.'
    }

    Write-Host "[face-tunnel-tests] $script:passed passed"
} finally {
    $env:DB_URL = $oldDb
    $env:SPRING_DATASOURCE_URL = $oldSpring
    Clear-FaceTestKeyEnv
    foreach ($name in $keyEnv) {
        if ($null -ne $oldKeyEnv[$name]) { [Environment]::SetEnvironmentVariable($name, $oldKeyEnv[$name], 'Process') }
    }
    Add-Type -AssemblyName Microsoft.VisualBasic
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($root,
        [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
        [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
}
