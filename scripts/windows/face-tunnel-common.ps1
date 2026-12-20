# Shared Windows client internals; use start-face-tunnel.ps1 / stop-face-tunnel.ps1.
$script:FaceHosts = @('100.105.79.96', '20.247.49.90')
$script:FaceForward = '127.0.0.1:18870:127.0.0.1:8870'
$script:FaceBaseUrl = 'http://127.0.0.1:18870'
$script:FaceDisabled = [ordered]@{ FACE_AUTH_ENABLED = 'false'; FACE_AUTH_SERVICE_AVAILABLE = 'false' }

function Get-FacePaths([string]$Root) {
    $rootPath = [IO.Path]::GetFullPath($Root)
    $tmp = Join-Path $rootPath 'tmp'
    $creds = Join-Path $tmp 'ssh-yixun-face'
    $logs = Join-Path $rootPath 'logs'
    return [pscustomobject]@{
        Root = $rootPath; Tmp = $tmp; Creds = $creds; Logs = $logs
        Identity = Join-Path $creds 'id_ed25519'; KnownHosts = Join-Path $creds 'known_hosts'
        Keys = Join-Path $tmp 'face-auth-local-keys.env'; Runtime = Join-Path $tmp 'face-auth-runtime.env'
        State = Join-Path $tmp 'yixun-face-tunnel.pid'; Log = Join-Path $logs 'yixun-face-tunnel.log'
        Ssh = Join-Path ([Environment]::GetFolderPath('System')) 'OpenSSH\ssh.exe'
    }
}

function Assert-FacePlainPath([string]$Path, [switch]$Directory) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ([bool]$item.PSIsContainer -ne [bool]$Directory)) { throw 'UNSAFE_PATH' }
}

function Use-FaceLock($Paths, [scriptblock]$Action) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Paths.Root.ToUpperInvariant()))).Replace('-', '') }
    finally { $sha.Dispose() }
    $mutex = [Threading.Mutex]::new($false, "Local\YixunFaceTunnel-$hash")
    $acquired = $false
    try {
        try { $acquired = $mutex.WaitOne(16000) }
        catch [Threading.AbandonedMutexException] { $acquired = $true }
        if (!$acquired) { throw 'CLIENT_BUSY' }
        & $Action
    } finally {
        if ($acquired) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

function Get-FaceUserSid {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try { return $identity.User }
    finally { $identity.Dispose() }
}

function Assert-FacePrivateFile([string]$Path) {
    Assert-FacePlainPath $Path
    $sid = Get-FaceUserSid
    # A BAT-launched Windows PowerShell can inherit PowerShell 7's PSModulePath.
    # Read the same file ACL without auto-loading the other edition's Security module.
    $acl = if ($PSVersionTable.PSEdition -eq 'Desktop') {
        [IO.File]::GetAccessControl($Path)
    } else {
        [IO.FileSystemAclExtensions]::GetAccessControl([IO.FileInfo]::new($Path))
    }
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid -or
        $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
        $rules[0].AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
        ($rules[0].FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne
            [Security.AccessControl.FileSystemRights]::FullControl) { throw 'PRIVATE_FILE_ACL' }
}

function Open-FacePrivateWriter([string]$Path, [switch]$CreateOnly) {
    if (!$CreateOnly -and (Test-Path -LiteralPath $Path)) {
        Assert-FacePrivateFile $Path
        return [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::None)
    }
    $sid = Get-FaceUserSid
    $acl = [Security.AccessControl.FileSecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $allow = [Security.AccessControl.FileSystemAccessRule]::new(
        $sid, [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow)
    $acl.SetAccessRule($allow)
    # Supply the protected DACL at CreateNew; no inherited-ACL intermediate exists.
    $mode = [IO.FileMode]::CreateNew
    $rights = [Security.AccessControl.FileSystemRights]::Write
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        return [IO.FileStream]::new($Path, $mode, $rights, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $acl)
    }
    return [IO.FileSystemAclExtensions]::Create([IO.FileInfo]::new($Path), $mode, $rights,
        [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $acl)
}

function Write-FacePrivateFile([string]$Path, [string]$Content, [switch]$CreateOnly) {
    $stream = Open-FacePrivateWriter $Path -CreateOnly:$CreateOnly
    try {
        $bytes = [Text.Encoding]::ASCII.GetBytes($Content)
        $stream.SetLength(0)
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
}

function Read-FacePrivateFile([string]$Path) {
    Assert-FacePrivateFile $Path
    if ((Get-Item -LiteralPath $Path -Force).Length -gt 4096) { throw 'PRIVATE_FILE_FORMAT' }
    return [IO.File]::ReadAllText($Path, [Text.Encoding]::ASCII)
}

function ConvertTo-FaceEnvText($Settings) {
    return (($Settings.Keys | ForEach-Object { $_ + '=' + $Settings[$_] }) -join "`n") + "`n"
}

function New-FaceRandomKey {
    $bytes = [byte[]]::new(32)
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes); return [Convert]::ToBase64String($bytes) }
    finally { [Array]::Clear($bytes, 0, $bytes.Length); $rng.Dispose() }
}

function ConvertTo-FaceComparableKeyValue([string]$Name, [string]$Value, [string]$ErrorCode) {
    if ($Name -ceq 'FACE_TEMPLATE_KEY_VERSION') {
        if ($Value -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9._:-]{0,63}\z') { throw $ErrorCode }
        return $Value
    }
    if ($Name -ceq 'FACE_TEMPLATE_MASTER_KEY' -and $Value -cmatch '\A[0-9A-Fa-f]{64}\z') {
        return $Value.ToUpperInvariant()
    }
    # Java's standard decoder accepts a 32-byte key with or without its single trailing '='.
    if ($Value -cnotmatch '\A[A-Za-z0-9+/]{43}=?\z') { throw $ErrorCode }
    $bytes = [Convert]::FromBase64String($Value.PadRight(44, '='))
    try { return [BitConverter]::ToString($bytes).Replace('-', '') }
    finally { [Array]::Clear($bytes, 0, $bytes.Length) }
}

function Get-FaceLocalKeys($Paths) {
    if (!(Test-FaceLocalDatabase)) { throw 'DATABASE_NOT_LOCAL' }

    # start_backend.bat already applies its process / start.local.env / .env.backend precedence.
    $names = @('FACE_TEMPLATE_KEY_VERSION', 'FACE_TEMPLATE_MASTER_KEY', 'FACE_RATE_LIMIT_KEY')
    $explicit = [ordered]@{}
    $comparable = @{}
    foreach ($name in $names) {
        $value = [Environment]::GetEnvironmentVariable($name, 'Process')
        if ($null -ne $value) {
            $explicit[$name] = $value
            $comparable[$name] = ConvertTo-FaceComparableKeyValue $name $value 'EXPLICIT_KEYS_FORMAT'
        }
    }

    if (Test-Path -LiteralPath $Paths.Keys) {
        $lines = (Read-FacePrivateFile $Paths.Keys) -split '\r?\n'
        if ($lines.Count -eq 4 -and $lines[3] -ceq '') { $lines = $lines[0..2] }
        if ($lines.Count -ne $names.Length) { throw 'LOCAL_KEYS_FORMAT' }
        $stored = @{}
        foreach ($line in $lines) {
            $name, $value = $line -split '=', 2
            if ($name -cnotin $names -or $stored.ContainsKey($name)) { throw 'LOCAL_KEYS_FORMAT' }
            $stored[$name] = $value
        }
        $keys = [ordered]@{}
        $storedComparable = @{}
        foreach ($name in $names) {
            $storedComparable[$name] = ConvertTo-FaceComparableKeyValue $name $stored[$name] 'LOCAL_KEYS_FORMAT'
            if ($explicit.Contains($name)) {
                if ($comparable[$name] -cne $storedComparable[$name]) { throw 'LOCAL_KEYS_CONFLICT' }
                $keys[$name] = $explicit[$name]
            } else { $keys[$name] = $stored[$name] }
        }
        if ($storedComparable.FACE_TEMPLATE_MASTER_KEY -ceq $storedComparable.FACE_RATE_LIMIT_KEY) {
            throw 'LOCAL_KEYS_FORMAT'
        }
        return $keys
    }

    if ($explicit.Count) {
        if ($explicit.Count -ne $names.Length) { throw 'EXPLICIT_KEYS_INCOMPLETE' }
        if ($comparable.FACE_TEMPLATE_MASTER_KEY -ceq $comparable.FACE_RATE_LIMIT_KEY) { throw 'EXPLICIT_KEYS_FORMAT' }
        return $explicit
    }
    if ($env:FACE_TEMPLATE_PREVIOUS_KEYS) { throw 'EXPLICIT_KEYS_INCOMPLETE' }
    if ($env:FACE_AUTH_LOCAL_DB_FRESH -cne 'true') { throw 'LOCAL_KEYS_MISSING' }

    $keys = [ordered]@{
        FACE_TEMPLATE_KEY_VERSION = 'v1'
        FACE_TEMPLATE_MASTER_KEY = New-FaceRandomKey
        FACE_RATE_LIMIT_KEY = New-FaceRandomKey
    }
    Write-FacePrivateFile $Paths.Keys (ConvertTo-FaceEnvText $keys) -CreateOnly
    Assert-FacePrivateFile $Paths.Keys
    return $keys
}

function Get-FacePinnedHost($Paths) {
    if (!(Test-Path -LiteralPath $Paths.Creds -PathType Container) -or
        !(Test-Path -LiteralPath $Paths.Identity -PathType Leaf) -or
        !(Test-Path -LiteralPath $Paths.KnownHosts -PathType Leaf)) { throw 'CREDENTIALS_MISSING' }
    Assert-FacePlainPath $Paths.Creds -Directory
    Assert-FacePlainPath $Paths.Identity
    Assert-FacePlainPath $Paths.KnownHosts
    if ((Get-Item -LiteralPath $Paths.KnownHosts -Force).Length -gt 4096) { throw 'KNOWN_HOSTS_FORMAT' }
    $records = @([IO.File]::ReadAllLines($Paths.KnownHosts, [Text.Encoding]::ASCII) | Where-Object {
        $_ -cnotmatch '\A[ \t]*(?:#.*)?\z'
    })
    if ($records.Count -ne 1 -or $records[0] -cnotmatch
        '\A(100\.105\.79\.96|20\.247\.49\.90)[ \t]+ssh-ed25519[ \t]+([A-Za-z0-9+/]{68})(?:[ \t]+[\x20-\x7e]*)?\z') {
        throw 'KNOWN_HOSTS_FORMAT'
    }
    $ip, $encoded = $Matches[1], $Matches[2]
    $wire = [Convert]::FromBase64String($encoded)
    if ($wire.Length -ne 51 -or [BitConverter]::ToString($wire, 0, 19) -cne
        '00-00-00-0B-73-73-68-2D-65-64-32-35-35-31-39-00-00-00-20') { throw 'KNOWN_HOSTS_FORMAT' }
    return $ip
}

function Test-FaceLocalDatabase {
    # Face keys belong to a dedicated local MySQL database. Reject ambiguous launcher overrides.
    $overrides = @('SPRING_APPLICATION_JSON', 'SPRING_CONFIG_LOCATION', 'SPRING_CONFIG_ADDITIONAL_LOCATION',
        'SPRING_CONFIG_IMPORT', 'SPRING_DATASOURCE_JNDI_NAME', 'SPRING_DATASOURCE_HIKARI_DATA_SOURCE_PROPERTIES',
        'SPRING_PROFILES_ACTIVE', 'SPRING_BOOT_RUN_ARGUMENTS', 'SPRING_BOOT_RUN_PROFILES',
        'spring.application.json', 'spring.config.location', 'spring.config.additional-location',
        'spring.config.import', 'spring.datasource.jndi-name', 'spring.profiles.active')
    foreach ($name in $overrides) {
        if ([Environment]::GetEnvironmentVariable($name)) { return $false }
    }
    foreach ($name in @('JDK_JAVA_OPTIONS', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'MAVEN_OPTS', 'MAVEN_ARGS')) {
        if ([Environment]::GetEnvironmentVariable($name) -match '(?:spring\.|face\.auth\.|\bDB_URL\b|\bSPRING_)') { return $false }
    }
    $queryKeys = @('useUnicode', 'characterEncoding', 'connectionCollation', 'serverTimezone',
        'createDatabaseIfNotExist', 'useSSL', 'allowPublicKeyRetrieval', 'sslMode', 'connectTimeout',
        'socketTimeout', 'connectionTimeZone', 'forceConnectionTimeZoneToSession', 'preserveInstants')
    foreach ($name in @('DB_URL', 'SPRING_DATASOURCE_URL', 'SPRING_DATASOURCE_HIKARI_JDBC_URL',
        'SPRING_DATASOURCE_HIKARI_JDBCURL', 'spring.datasource.url', 'spring.datasource.hikari.jdbc-url')) {
        $url = [Environment]::GetEnvironmentVariable($name)
        if (!$url) { continue }
        if ($url -notmatch '\Ajdbc:mysql://(?:localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?/[A-Za-z0-9_]+(?:\?([^\s]+))?\z' -or
            ($Matches[1] -and ([int]$Matches[1] -lt 1 -or [int]$Matches[1] -gt 65535))) { return $false }
        if ($Matches[2]) {
            foreach ($property in ($Matches[2] -split '&')) {
                if ($property -notmatch '\A([A-Za-z][A-Za-z0-9]*)=[A-Za-z0-9_./-]+\z' -or
                    $Matches[1] -notin $queryKeys) { return $false }
            }
        }
    }
    return $true
}

function Get-FaceSshArgs($Paths, [string]$ServerIp, [switch]$Tunnel) {
    $argsList = @('-F', 'none', '-i', $Paths.Identity, '-o', 'IdentitiesOnly=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
        '-o', 'BatchMode=yes', '-o', 'PreferredAuthentications=publickey', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'GlobalKnownHostsFile=none',
        '-o', 'UserKnownHostsFile=tmp/ssh-yixun-face/known_hosts', '-o', 'UpdateHostKeys=no',
        '-o', 'ConnectionAttempts=1', '-o', 'ConnectTimeout=6', '-o', 'LogLevel=ERROR', '-T')
    if ($Tunnel) {
        return $argsList + @('-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o',
            'ServerAliveCountMax=2', '-E', $Paths.Log, '-N', '-L', $script:FaceForward, "yixun-face-tunnel@$ServerIp")
    }
    return $argsList + @("yixun-face-tunnel@$ServerIp", 'get-face-token')
}

function ConvertTo-FaceWindowsArg([string]$Value) {
    if ($Value -and $Value -notmatch '[\s"]') { return $Value }
    return '"' + (($Value -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}

function New-FaceSshProcessInfo($Paths, [string[]]$SshArgs) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $Paths.Ssh
    $info.Arguments = ($SshArgs | ForEach-Object { ConvertTo-FaceWindowsArg $_ }) -join ' '
    $info.WorkingDirectory = $Paths.Root
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    # Use Windows OpenSSH's local agent pipe, never a caller-supplied agent socket.
    $info.EnvironmentVariables.Remove('SSH_AUTH_SOCK')
    return $info
}

function Get-FaceRemoteToken($Paths, [string]$ServerIp) {
    $info = New-FaceSshProcessInfo $Paths (Get-FaceSshArgs $Paths $ServerIp)
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::ASCII
    $proc = [Diagnostics.Process]::Start($info)
    try {
        $stdout = $proc.StandardOutput.ReadToEndAsync()
        $stderr = $proc.StandardError.ReadToEndAsync()
        if (!$proc.WaitForExit(9500) -or !$stdout.Wait(1000) -or !$stderr.Wait(1000) -or $proc.ExitCode -ne 0) {
            throw 'SSH_TOKEN_FAILED'
        }
        if ($stdout.Result -cnotmatch '\A([0-9a-f]{64})(?:\r?\n)?\z') { throw 'SSH_TOKEN_FORMAT' }
        return $Matches[1]
    } finally {
        if (!$proc.HasExited) { $proc.Kill() }
        $proc.Dispose()
    }
}

function ConvertFrom-FaceWindowsCommandLine([string]$CommandLine) {
    if (!('Yixun.FaceCommandLine' -as [type])) {
        Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
namespace Yixun {
    public static class FaceCommandLine {
        [DllImport("shell32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        private static extern IntPtr CommandLineToArgvW(string commandLine, out int argc);
        [DllImport("kernel32.dll")]
        private static extern IntPtr LocalFree(IntPtr handle);
        public static string[] Split(string commandLine) {
            int argc;
            IntPtr argv = CommandLineToArgvW(commandLine, out argc);
            if (argv == IntPtr.Zero) throw new Win32Exception();
            try {
                var args = new string[argc];
                for (int i = 0; i < argc; i++)
                    args[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size));
                return args;
            } finally { LocalFree(argv); }
        }
    }
}
"@ -ErrorAction Stop
    }
    return [Yixun.FaceCommandLine]::Split($CommandLine)
}

function Test-FacePathEqual([string]$Actual, [string]$Expected) {
    if ($Actual -notmatch '\A[A-Za-z]:[\\/]') { return $false }
    return [IO.Path]::GetFullPath($Actual).Equals($Expected, [StringComparison]::OrdinalIgnoreCase)
}

function Get-FaceOwnedHost($Paths, [string]$Executable, [string]$CommandLine) {
    if (!$Executable -or !$CommandLine) { throw 'PROCESS_UNVERIFIABLE' }
    if (!(Test-FacePathEqual $Executable $Paths.Ssh)) { return }
    $argv = @(ConvertFrom-FaceWindowsCommandLine $CommandLine)
    if (!$argv.Count -or !(Test-FacePathEqual $argv[0] $Paths.Ssh)) { return }
    foreach ($ip in $script:FaceHosts) {
        $expected = @(Get-FaceSshArgs $Paths $ip -Tunnel)
        if ($argv.Count -ne $expected.Count + 1) { continue }
        $equal = $true
        for ($i = 0; $i -lt $expected.Count; $i++) {
            $value = $argv[$i + 1]
            if ($i -gt 0 -and $expected[$i - 1] -cin @('-i', '-E')) {
                if (!(Test-FacePathEqual $value $expected[$i])) { $equal = $false; break }
            } elseif ($value -cne $expected[$i]) { $equal = $false; break }
        }
        if ($equal) { return $ip }
    }
}

function Get-FaceProcessStartTicks($Process) {
    # A stale PID can be reused by a protected Windows process whose StartTime
    # is unavailable. Treat every unreadable/terminated process as unowned so
    # the caller can safely establish a fresh tunnel.
    try {
        if (!$Process -or $Process.HasExited) { return }
        $start = $Process.StartTime
        if ($null -eq $start) { return }
        return $start.ToUniversalTime().Ticks
    } catch { return }
}

function Get-FaceStateProcess($Paths) {
    if (!(Test-Path -LiteralPath $Paths.State)) { return }
    $state = Read-FacePrivateFile $Paths.State
    if ($state -ceq '') { return }
    if ($state -cnotmatch '\A([1-9][0-9]{0,9})\r?\n([1-9][0-9]{0,18})\r?\n\z') { throw 'PID_FORMAT' }
    $processId, $ticks = [int]$Matches[1], [long]$Matches[2]
    try { $proc = [Diagnostics.Process]::GetProcessById($processId) }
    catch [ArgumentException] { return }
    try {
        # Keep the process handle open across the CIM comparison and any stop operation.
        $null = $proc.Handle
        $startTicks = Get-FaceProcessStartTicks $proc
        if ($null -eq $startTicks -or $startTicks -ne $ticks) { return }
        $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$processId" -ErrorAction Stop
        if ($proc.HasExited) { return }
        $ownedHost = Get-FaceOwnedHost $Paths $cim.ExecutablePath $cim.CommandLine
        if (!$ownedHost) { return }
        $owned = [pscustomobject]@{ Process = $proc; HostIp = $ownedHost }
        $proc = $null
        return $owned
    } finally { if ($proc) { $proc.Dispose() } }
}

function Start-FaceSshTunnel($Paths, [string]$ServerIp) {
    $info = New-FaceSshProcessInfo $Paths (Get-FaceSshArgs $Paths $ServerIp -Tunnel)
    $writer = Open-FacePrivateWriter $Paths.State
    $proc = $null
    try {
        $proc = [Diagnostics.Process]::Start($info)
        $null = $proc.Handle
        $startTicks = Get-FaceProcessStartTicks $proc
        if ($null -eq $startTicks) { throw 'SSH_TUNNEL_FAILED' }
        $content = $proc.Id.ToString() + "`n" + $startTicks.ToString() + "`n"
        $bytes = [Text.Encoding]::ASCII.GetBytes($content)
        $writer.SetLength(0)
        $writer.Write($bytes, 0, $bytes.Length)
        $writer.Flush($true)
        return $proc
    } catch {
        if ($proc) {
            try {
                if (!$proc.HasExited) { $proc.Kill(); $null = $proc.WaitForExit(2000) }
            } finally { $proc.Dispose() }
        }
        throw 'SSH_TUNNEL_FAILED'
    } finally { $writer.Dispose() }
}

function Get-FacePortListeners {
    return @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalPort -eq 18870 })
}

function Test-FaceOwnPort($Process) {
    if ($Process.HasExited) { throw 'SSH_TUNNEL_FAILED' }
    $listeners = @(Get-FacePortListeners)
    if (@($listeners | Where-Object { $_.OwningProcess -ne $Process.Id }).Count) { throw 'PORT_OCCUPIED' }
    return [bool]@($listeners | Where-Object { $_.LocalAddress -eq '127.0.0.1' -and $_.OwningProcess -eq $Process.Id }).Count
}

function Test-FaceHttpStatus($Client, $Process, [string]$Route, [string]$Status, [string]$Token) {
    if (!(Test-FaceOwnPort $Process)) { return $false }
    $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get, "$script:FaceBaseUrl/internal/v1/$Route")
    try {
        $request.Headers.Add('X-Face-Internal-Token', $Token)
        $response = $Client.SendAsync($request).GetAwaiter().GetResult()
        try {
            if ([int]$response.StatusCode -ne 200) { return $false }
            $data = ConvertFrom-Json -InputObject $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() -ErrorAction Stop
            return $data.status -ceq $Status
        } finally { $response.Dispose() }
    } catch { return $false }
    finally { $request.Dispose() }
}

function Test-FaceReadiness($Process, [string]$Token) {
    Add-Type -AssemblyName System.Net.Http -ErrorAction Stop
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $handler.UseProxy = $false
    $client = [Net.Http.HttpClient]::new($handler)
    try {
        $client.Timeout = [TimeSpan]::FromSeconds(2)
        $client.MaxResponseContentBufferSize = 4096
        return (Test-FaceHttpStatus $client $Process 'health' 'UP' $Token) -and
            (Test-FaceHttpStatus $client $Process 'ready' 'READY' $Token) -and (Test-FaceOwnPort $Process)
    } finally { $client.Dispose() }
}

function Move-FacePrivateFileToRecycleBin([string]$Path) {
    Assert-FacePrivateFile $Path
    Add-Type -AssemblyName Microsoft.VisualBasic -ErrorAction Stop
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($Path,
        [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
        [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
}

function Clear-FaceRuntimeFile($Paths) {
    if (!(Test-Path -LiteralPath $Paths.Runtime)) { return }
    Write-FacePrivateFile $Paths.Runtime (ConvertTo-FaceEnvText $script:FaceDisabled)
    Move-FacePrivateFileToRecycleBin $Paths.Runtime
}
function Initialize-FaceRuntime($Paths) {
    $null = [IO.Directory]::CreateDirectory($Paths.Tmp)
    Assert-FacePlainPath $Paths.Tmp -Directory
    # Publish disabled before any operation that could fail. Never load a previous run's runtime file.
    Write-FacePrivateFile $Paths.Runtime (ConvertTo-FaceEnvText $script:FaceDisabled)
    $keys = Get-FaceLocalKeys $Paths
    $serverIp = Get-FacePinnedHost $Paths
    if (!(Test-Path -LiteralPath $Paths.Ssh -PathType Leaf)) { throw 'SSH_UNAVAILABLE' }
    $owned = Get-FaceStateProcess $Paths
    $proc = $null
    try {
        if ($owned) {
            $proc = $owned.Process
            if ($owned.HostIp -cne $serverIp) { throw 'PINNED_HOST_CHANGED' }
            if (!(Test-FaceOwnPort $proc)) { throw 'TUNNEL_NOT_LISTENING' }
        } elseif (@(Get-FacePortListeners).Count) { throw 'PORT_OCCUPIED' }
        $token = Get-FaceRemoteToken $Paths $serverIp
        if (!$proc) {
            $null = [IO.Directory]::CreateDirectory($Paths.Logs)
            Assert-FacePlainPath $Paths.Logs -Directory
            if (Test-Path -LiteralPath $Paths.Log) { Assert-FacePlainPath $Paths.Log }
            $proc = Start-FaceSshTunnel $Paths $serverIp
            $deadline = [Diagnostics.Stopwatch]::StartNew()
            while (!(Test-FaceOwnPort $proc)) {
                if ($deadline.ElapsedMilliseconds -ge 8000) { throw 'TUNNEL_NOT_LISTENING' }
                Start-Sleep -Milliseconds 200
            }
        }
        if (!(Test-FaceReadiness $proc $token)) { throw 'SERVICE_NOT_READY' }
        $settings = [ordered]@{
            FACE_AUTH_ENABLED = 'true'
            FACE_AUTH_SERVICE_AVAILABLE = 'true'
            FACE_INFERENCE_BASE_URL = $script:FaceBaseUrl
            FACE_INTERNAL_TOKEN = $token
            FACE_MODEL_BUNDLE_VERSION = 'r02-bundle-v1'
            FACE_PREPROCESS_VERSION = 'r02-bgr112-sface-minifas80-v1'
            FACE_POLICY_VERSION = 'r02-policy-v1'
        }
        $expected = ConvertTo-FaceEnvText $settings
        Write-FacePrivateFile $Paths.Runtime $expected
        $saved = Read-FacePrivateFile $Paths.Runtime
        if ($saved -cne $expected) { throw 'RUNTIME_FILE_FORMAT' }
        $loaded = [ordered]@{}
        foreach ($line in ($saved.TrimEnd("`n") -split "`n")) {
            $name, $value = $line -split '=', 2
            $loaded[$name] = $value
        }
        # Pass the keys in memory to the backend launcher. Do not duplicate them in the runtime file.
        foreach ($name in $keys.Keys) { $loaded[$name] = $keys[$name] }
        return $loaded
    } catch {
        try { Write-FacePrivateFile $Paths.Runtime (ConvertTo-FaceEnvText $script:FaceDisabled) } catch {}
        throw
    } finally {
        # Preserve the PID and the owned live process for retry or explicit stop.
        if ($proc) { $proc.Dispose() }
    }
}
