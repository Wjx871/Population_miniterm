[CmdletBinding()]
param([string]$BashPath)

# Execute the generated remote Bash offline. Only host/Docker/port responses
# and the VM model mount are fixtures; the stage tree and SHA-256 checks are real.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\face-workbench-common.ps1')
if (!$BashPath) {
    $gitPath = (Get-Command git.exe -CommandType Application | Select-Object -First 1).Source
    $gitRoot = Split-Path (Split-Path $gitPath)
    $BashPath = Join-Path $gitRoot 'bin\bash.exe'
}
if (![IO.File]::Exists($BashPath)) { throw 'Pass the path to Git Bash with -BashPath.' }

$script:FixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('wb-remote-stage-' + [guid]::NewGuid().ToString('N'))
$script:ModelRoot = Join-Path $script:FixtureRoot 'models'
$null = [IO.Directory]::CreateDirectory($script:ModelRoot)
$script:FormalCid = 'c' * 64
$script:DiagCid = 'd' * 64
$script:FormalSnapshot = $script:FormalCid + '|exited|0|2026-12-07T13:11:43.804076949Z|0|no|' + $script:WbImage
$script:ContainerRun = ''
$script:StopReceipt = Join-Path $script:FixtureRoot 'docker-stop.receipt'
$script:RemotePortBusy = $false
$script:Offline = $false

function Assert-StageTest {
    param([bool]$Condition, [string]$Message)
    if (!$Condition) { throw $Message }
}

function Invoke-StageBash {
    param([string]$Action, $State, [string]$FixtureToken)
    $homeValue = ConvertTo-WbBashQuote $script:FixtureRoot.Replace('\', '/')
    $mountValue = ConvertTo-WbBashQuote $script:ModelRoot.Replace('\', '/')
    $prelude = @"
export HOME=$homeValue
formal_id='$script:FormalCid'
diag_id='$script:DiagCid'
diag_run='$script:ContainerRun'
formal_snapshot='$script:FormalSnapshot'
fixture_image='$script:WbImage'
fixture_port_busy='$([int]$script:RemotePortBusy)'
"@
    $fixtures = @'
hostname() { printf 'yixun-face-auth\n'; }
# Git Bash has no Linux flock; these fixtures do not test concurrent shell invocations.
if ! command -v flock >/dev/null; then flock() { :; }; fi
python3() { python "$@"; }
ss() { if test "$fixture_port_busy" = 1; then printf 'LISTEN 0 10 127.0.0.1:8879 0.0.0.0:*\n'; fi; }
docker() {
  local receipt="$HOME/docker-stop.receipt"
  case "$1/$2" in
    container/ls)
      if test "${*: -1}" = 'name=^/yixun-face-auth-p2-c$'; then
        printf '%s\n' "$formal_id"
      elif test "${*: -1}" = 'name=^/yixun-face-auth-p2-d4-diag$'; then
        if test -n "$diag_run" && ! test -e "$receipt"; then printf '%s\n' "$diag_id"; fi
      else return 41; fi ;;
    container/inspect)
      if test "${*: -1}" = "$formal_id"; then printf '%s\n' "$formal_snapshot";
      elif test "${*: -1}" = "$diag_id"; then
        printf '/yixun-face-auth-p2-d4-diag|%s|%s|host|["python","-B","-m","tools.p2_d4_diagnostics.diag_server","--host","127.0.0.1","--port","8879"]\n' "$diag_run" "$fixture_image"
      else return 42; fi ;;
    container/diff|container/exec) test "$3" = "$diag_id" ;;
    container/stop)
      test "${*: -1}" = "$diag_id" || return 43
      printf '%s\n' "$diag_id" > "$receipt" ;;
    image/inspect) printf '%s\n' "$fixture_image" ;;
    *) return 44 ;;
  esac
}
'@
    $generated = (Get-WbRemoteScript $Action $State).Replace('models=/opt/yixun/face-auth/models', ('models=' + $mountValue))
    # Let the generated launch read only a synthetic token from a dedicated stream.
    if ($FixtureToken) { $generated = "{`n$generated`n} <<'WB_TEST_TOKEN'`n$FixtureToken`nWB_TEST_TOKEN" }
    $inputText = ($prelude, $fixtures, $generated -join "`n") -replace "`r", ''
    return Invoke-WbCapture $BashPath @('--noprofile', '--norc', '-s') -InputLine $inputText
}

function Invoke-CheckedStageBash {
    param([string]$Action, $State)
    $result = Invoke-StageBash $Action $State
    if ($result.Code -and $result.Text -cmatch '^WB_ERROR ([A-Z_]+)$') { Stop-WbWith $Matches[1] }
    if ($result.Code -or $result.Text -cnotmatch '^WB_OK(?: ([A-Za-z0-9_.:|\-]+))?$') {
        throw "Unexpected generated Bash $Action result: $($result.Code) $($result.Text)"
    }
    return $Matches[1]
}

function Get-StageTestSettings {
    param([string]$Name)
    return Get-WbSettings -StatePath (Join-Path $script:FixtureRoot ($Name + '.json'))
}

function Get-StageFixturePath {
    param($State)
    return Join-Path $script:FixtureRoot ($State.remote.stagePath.Replace('/', '\'))
}

function New-StageFixtureState {
    param($Settings, [string]$Phase = 'PENDING')
    $state = New-WbState $Settings.Config
    $state.remote.stagePhase = $Phase
    $state.remote.formalSnapshot = $script:FormalSnapshot
    $state.sourceHashes = $script:Frozen.Hashes
    $state.status = 'RECOVERY_REQUIRED'
    $state.lastIssue = 'WB_SOURCE_TRANSFER_FAILED'
    Save-WbState $Settings $state
    return $state
}

function Write-StageFixtureSources {
    param($State, [switch]$Partial)
    $stage = Get-StageFixturePath $State
    $null = [IO.Directory]::CreateDirectory($stage)
    if (!$Partial) {
        foreach ($file in $script:Frozen.Files) { [IO.File]::Copy($file, (Join-Path $stage ([IO.Path]::GetFileName($file)))) }
    } else {
        [IO.File]::Copy($script:Frozen.Files[0], (Join-Path $stage $script:WbSourceNames[0]))
        $bytes = [IO.File]::ReadAllBytes($script:Frozen.Files[1])
        [IO.File]::WriteAllBytes((Join-Path $stage $script:WbSourceNames[1]), [byte[]]$bytes[0..40])
    }
    return $stage
}

$script:StageAdapter = {
    param($Op, $Ctx)
    switch ($Op) {
        'Ports' { return }
        'Connect' { if ($script:Offline) { Stop-WbWith 'SSH_UNREACHABLE' }; return @{} }
        'Node' { return 'C:\Program Files\nodejs\node.exe' }
        'LocalPreflight' { return }
        'Export' { return New-WbSourceExport $Ctx.State }
        'RemoveExport' { Remove-WbSourceExport $Ctx.Export; return }
        'Upload' {
            $script:FailedStage = Write-StageFixtureSources $Ctx.State -Partial
            $script:Offline = $true
            Stop-WbWith 'SOURCE_TRANSFER_FAILED'
        }
        'Remote' { return Invoke-CheckedStageBash $Ctx.Action $Ctx.State }
        'StopLocal' { return $true }
        default { throw "Unexpected test adapter operation: $Op" }
    }
}

function Expect-StageBlocked {
    param($Settings, [string]$Issue)
    try { Invoke-WbStop $Settings -Adapter $script:StageAdapter }
    catch {
        $state = Get-WbState $Settings
        Assert-StageTest ((Get-WbErrorCode $_) -ceq 'WB_RECOVERY_REQUIRED') 'Stop returned the wrong error.'
        Assert-StageTest ($state.status -ceq 'RECOVERY_REQUIRED' -and $state.lastIssue -ceq $Issue) 'Stop saved the wrong recovery reason.'
        return
    }
    throw 'Stop unexpectedly succeeded.'
}

try {
    $script:WbModelPins = @(foreach ($pin in $script:WbModelPins) {
        $name = $pin.Split(' ')[0]
        $path = Join-Path $script:ModelRoot $name
        $bytes = if ($name -ceq 'manifest.json') {
            '{"modelBundleVersion":"r02-bundle-v1","policyVersion":"r02-policy-v1","preprocessVersion":"r02-bgr112-sface-minifas80-v1"}'
        } else { 'synthetic-fixture-' + $name }
        [IO.File]::WriteAllText($path, $bytes, $script:WbUtf8)
        '{0} {1} {2}' -f $name, [IO.FileInfo]::new($path).Length, (Get-FileHash -LiteralPath $path).Hash.ToLowerInvariant()
    })
    $initial = Get-StageTestSettings 'partial'
    $script:Frozen = New-WbSourceExport (New-WbState $initial.Config)
    $history = Join-Path $script:FixtureRoot 'p2-d4-stage\run-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\history.txt'
    $null = [IO.Directory]::CreateDirectory((Split-Path $history))
    [IO.File]::WriteAllText($history, 'prior-run-evidence')

    try { Invoke-WbStart $initial -NoBrowser -Adapter $script:StageAdapter; throw 'Partial upload did not fail.' }
    catch { Assert-StageTest ((Get-WbErrorCode $_) -ceq 'WB_RECOVERY_REQUIRED') ('Failed upload did not remain recoverable: ' + $_.Exception.Message) }
    $pending = Get-WbState $initial
    Assert-StageTest ($pending.remote.stagePhase -ceq 'PENDING' -and !$pending.remote.launchPending -and $pending.status -ceq 'RECOVERY_REQUIRED') 'Failed upload did not preserve PENDING.'
    Expect-StageBlocked $initial 'WB_SSH_UNREACHABLE'
    $script:Offline = $false
    $proof = Invoke-CheckedStageBash verify $pending
    Assert-StageTest ($proof -cmatch '^STAGE_PARTIAL\|0:.*\|1:41:[a-f0-9]{64}$') 'Real Bash did not attest the partial file.'
    Invoke-WbStop $initial -Adapter $script:StageAdapter
    Invoke-WbStop $initial -Adapter $script:StageAdapter
    Assert-StageTest ((Get-WbState $initial).status -ceq 'STOPPED' -and [IO.File]::Exists((Join-Path $script:FailedStage $script:WbSourceNames[1]))) 'Stop did not recover and preserve the partial upload.'
    Write-Host '[PASS] partial SCP, offline retry, then repeatable stop through real Bash'

    $empty = Get-StageTestSettings 'empty'
    $emptyState = New-StageFixtureState $empty
    Assert-StageTest ((Invoke-CheckedStageBash verify $emptyState) -ceq 'STAGE_ABSENT') 'Missing stage did not return STAGE_ABSENT.'
    $null = [IO.Directory]::CreateDirectory((Split-Path (Get-StageFixturePath $emptyState)))
    Assert-StageTest ((Invoke-CheckedStageBash verify $emptyState) -ceq 'STAGE_PARTIAL') 'Interrupted mkdir did not return an empty proof.'
    Write-Host '[PASS] no stage and interrupted directory preparation are distinct'

    $complete = Get-StageTestSettings 'complete'
    $completeState = New-StageFixtureState $complete
    $completeStage = Write-StageFixtureSources $completeState
    Assert-StageTest ((Invoke-CheckedStageBash verify $completeState) -ceq 'STAGE_FROZEN') 'Complete upload was not separately recognized.'
    Invoke-WbStop $complete -Adapter $script:StageAdapter
    Assert-StageTest (@([IO.Directory]::GetFiles($completeStage)).Count -eq 4) 'Stop changed the frozen stage inventory.'
    Write-Host '[PASS] a complete PENDING upload is recognized and retained'

    $unknown = Get-StageTestSettings 'unknown'
    $unknownState = New-StageFixtureState $unknown
    $unknownStage = Write-StageFixtureSources $unknownState -Partial
    $unknownFile = Join-Path $unknownStage $script:WbSourceNames[1]
    [IO.File]::WriteAllText($unknownFile, 'not a frozen source prefix')
    Expect-StageBlocked $unknown 'WB_REMOTE_PARTIAL_STAGE_UNVERIFIED'
    $hidden = Join-Path $unknownStage '.unknown'
    [IO.File]::WriteAllText($hidden, 'unowned-entry')
    $reply = Invoke-StageBash verify $unknownState
    Assert-StageTest ($reply.Code -ne 0 -and $reply.Text -ceq 'WB_ERROR REMOTE_PARTIAL_STAGE_UNVERIFIED') 'Bash accepted an unexpected hidden file.'
    Assert-StageTest ([IO.File]::ReadAllText($hidden) -ceq 'unowned-entry' -and [IO.File]::ReadAllText($unknownFile) -ceq 'not a frozen source prefix') 'An unowned file changed.'
    Write-Host '[PASS] unrelated bytes under a valid name and unknown entries block stop'

    $linked = Get-StageTestSettings 'linked'
    $linkedState = New-StageFixtureState $linked
    $linkedStage = Write-StageFixtureSources $linkedState
    $null = New-Item -ItemType HardLink -Path (Join-Path $script:FixtureRoot 'hardlink.py') -Target (Join-Path $linkedStage $script:WbSourceNames[0])
    $reply = Invoke-StageBash verify $linkedState
    Assert-StageTest ($reply.Code -ne 0 -and $reply.Text -ceq 'WB_ERROR REMOTE_PARTIAL_STAGE_UNVERIFIED') 'Bash accepted a linked file despite matching frozen hashes.'
    Write-Host '[PASS] a complete set with a hard link is blocked'

    $pending.remote.stagePhase = 'UPLOADED'
    $pending.remote.launchPending = $true
    $launch = Invoke-StageBash launch $pending -FixtureToken ('x' * 43)
    Assert-StageTest ($launch.Code -ne 0 -and $launch.Text -ceq 'WB_ERROR REMOTE_SOURCE_MISMATCH') 'Launch accepted an incomplete stage.'
    $reply = Invoke-StageBash verify $pending
    Assert-StageTest ($reply.Code -ne 0 -and $reply.Text -ceq 'WB_ERROR REMOTE_SOURCE_MISMATCH') 'Verify relaxed the complete-upload rule after launch intent.'
    Write-Host '[PASS] launch and unknown-launch recovery keep strict source verification'

    $foreign = Get-StageTestSettings 'foreign'
    $foreignState = New-StageFixtureState $foreign
    $script:ContainerRun = 'e' * 32
    Expect-StageBlocked $foreign 'WB_REMOTE_CONTAINER_NOT_OWNED'
    Assert-StageTest (![IO.File]::Exists($script:StopReceipt)) 'No-launch recovery touched a foreign container.'
    $active = Get-StageTestSettings 'active'
    $activeState = New-StageFixtureState $active -Phase UPLOADED
    $null = Write-StageFixtureSources $activeState
    $activeState.remote.launchPending = $true
    Save-WbState $active $activeState
    Expect-StageBlocked $active 'WB_REMOTE_CONTAINER_NOT_OWNED'
    Assert-StageTest (![IO.File]::Exists($script:StopReceipt)) 'Lost-launch recovery touched a foreign container.'
    $script:ContainerRun = $activeState.runId
    Invoke-WbStop $active -Adapter $script:StageAdapter
    Assert-StageTest ((Get-WbState $active).status -ceq 'STOPPED' -and [IO.File]::ReadAllText($script:StopReceipt).Trim() -ceq $script:DiagCid) 'Lost acknowledgement did not stop the proven container ID.'
    Assert-StageTest ([IO.File]::ReadAllText($history) -ceq 'prior-run-evidence') 'Recovery touched prior evidence.'
    Write-Host '[PASS] lost launch acknowledgement retires only an owned container and preserves history'
} finally {
    if ($script:Frozen) { Remove-WbSourceExport $script:Frozen }
    $null = Add-Type -AssemblyName Microsoft.VisualBasic
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($script:FixtureRoot,
        [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
        [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin,
        [Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException)
}
