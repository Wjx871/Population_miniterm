# P2-D2 隔离 MySQL 与正式推理集成计划

D2-A 只做离线验证。2026-12-09 完成 D2-B 无真人样本的隔离串联验收（E2，见 §5）与 D2-C 获准本人单人业务闭环（E2/个人实机工程验证，见 §6）；仅作个人工程集成证据，不替代正式多主体独立评测。下列实机命令须经当轮授权后执行。正式 CP 保持 `12/28 PASS`，G0–G3 保持 `BLOCKED`。公共契约以 [人脸认证 API v1.0](../../api/face-auth-api.md) 和 [认证与 RBAC](../../api/auth-rbac-api.md) 为准；前端接入见 [后端联调交付指南 v1.0](p2-d-backend-handoff.md)。

## 1. D2-A 离线验收

| 层次 | 证据目标 | 实测结果 |
| --- | --- | --- |
| E0 | 基线 `9e6edbdf0178eb528a267694d2cbc4f791cbbb37`、暂存区、保护路径；生产配置默认关闭且读超时 5000 ms | `git diff --check`、保护路径检查均退出 0；历史 §4/§6 原样保留 |
| E1 Java | `mvn.cmd -o '-Djdk.httpclient.disableRetryConnect=true' '-Dpopulation.datasource.replica.enabled=false' '-Dpopulation.redis.enabled=false' '-Dtest=FaceP2D2IsolationGuardTest,FaceP1MySql84TestDbTest,FaceP2D1BusinessFlowIntegrationTest' test` | 退出 0；D2 35、P1 93、D1 7，共 135 通过，0 失败、0 错误、0 跳过；Harness 仅在 `target/test-classes` |
| E1 Node | `node --test tools/p2-d4-diagnostics/diag-evidence.test.mjs tools/p2-d4-diagnostics/workbench.test.mjs tools/p2-d4-diagnostics/pad-capture-machine.test.mjs` | 退出 0；84 通过，0 失败、0 跳过；包括仅终止测试专用 Bridge 进程后仍保留未确认锁的实测 |
| E1 浏览器 | 串行运行 `node tools/p2-d4-diagnostics/verify_d4_diagnostics.mjs`、`node tools/p2-d4-diagnostics/verify_workbench.mjs`、`node tools/p2-d4-diagnostics/verify_business_console.mjs` | Chrome 158.0.8127.108，三条均退出 0。严格模式含 6 项不安全上游拒绝；自由模式 A/B/C 分别记录 4/5/10 个试次，另 7 个 R03 场景；D1 H2 14/14 步、6/6 合成姿态、5/5 代理负例、5 个临时端口释放。D2 另用模拟响应复验页面接收 MySQL 配置、重登和查状态后解锁及耗时显示，未连库 |
| E1 启动器／构建 | `powershell.exe -NoLogo -NoProfile -File scripts/windows/tests/face-workbench-ops.tests.ps1`；`npm.cmd run build -- --outDir <仓外独立目录>` | 均退出 0；PS 5.1 27 通过，0 失败、0 跳过；Vite 2,501 模块、169 文件，无工作台、Harness、`.wasm`、`.task`，产物移入回收站 |

## 2. D2-B 准入清单

- [x] **独立数据库**：单独的 MySQL 8.4.x 数据目录、进程、回环端口、实例 UUID。规范化实际 `@@datadir` 后与批准目录比对；不用系统默认目录、P1 历史目录、3306、33060、3301、3304、13308 或其他已占用端口。D2-B 实用 `13328`。数据库、Java 业务端口与推理隧道端口不得重叠。
- [x] **结构与水位**：仅在 D2 新库部署批准的基线和 [V4_020](../../database/migrations/V4_020_jwt_revocation.sql)、[V4_022](../../database/migrations/V4_022_face_auth_core.sql)。按迁移文件在同一连接设置 `@r00_expected_schema` 和适用的 `@r00_verified_existing`，禁止硬编码 `USE population_miniterm`。按冻结测试激活流程使 `GLOBAL_JWT_CUTOFF` 水位转为 `READY`。Harness 只读验证，不激活、不切换到本机撤销模式。
- [x] **九张 InnoDB 表**：`sys_user`、`sys_role`、`operation_log`、`jwt_revocation_checkpoint`、`jwt_revocation`、`face_template`、`face_consent_record`、`face_challenge`、`face_rate_limit`。按冻结迁移与 Java Mapper 的实际表名核验。验证 `face_template` 的唯一索引 `uk_face_template_active_user` 与 `face_challenge` 的 CHECK `ck_face_challenge_bindings`。
- [x] **账号与连接池**：应用账号为专用账号，仅有全局 `USAGE` 和目标 schema 的 `SELECT, INSERT, UPDATE, DELETE`。默认 `partial_revokes=OFF` 时按 MySQL schema grant 模式转义下划线。维护账号与业务账号分离；会话 `REPEATABLE-READ`、UTC，实例非只读。使用 `DURABLE_DB_REQUIRED`，D2-B 实用 Hikari 池 10；其他环境按[池容量公式](p2-d-backend-handoff.md#6-隔离联调与配置核对)复核容量。
- [x] **样本和客户端**：D2-B 只用内存程序合成帧及专用合成账号，无浏览器和摄像头参与；`node frontend/tools/p2-d2-guide-assets/fetch_and_verify_assets.mjs --verify-only` 退出 0，锁版 [MediaPipe 0.10.35 / float16/1](p2-d2-client-guide-assets-admission.md) 通过 13 个 npm 成员、4 个模型成员和 9 个部署资产的校验。真机使用准入留待 D2-C。
- [x] **私网与远端身份**：复用 [Tailscale 和 SSH SOP](p2-d4-diagnostics-sop.md)。目标 `100.105.79.96`；Ed25519 指纹 `SHA256:Ap0EyLD8gSqbjC6f/bBFvLrOSzG4L1+VMMnK5YvR978`，`StrictHostKeyChecking=yes`。无公网回退、未修改 NSG、未启停 VM。未使用 D4 诊断容器。
- [x] **运行资产**：固定镜像、四 ONNX 和 `manifest.json` 按 [P2-C 固定清单](p2-c-runtime-verification-evidence.md) 复核，实际仅远端 `127.0.0.1:8870` → 本机 `127.0.0.1:18870`。正式容器仅按批准的 [P2-C 部署说明](../../../services/face-auth/deploy/p2-c/README.md) 受控启停，不由工作台自动启动。

## 3. 受控启动模板：Windows PowerShell 5.1／7

从仓库根开始。在独立 PowerShell 终端建立转发，保留原现场身份文件与 `known_hosts`。这一窗口保持前台，收尾以 `Ctrl+C` 关闭该隧道；不使用 `-g` 或通配绑定。

```powershell
$connection = & .\scripts\windows\get-walker-azure-ssh.ps1 -UserName (Read-Host '获准的 Azure SSH 用户名')
$sshOptions = $connection.Options
& $connection.Ssh @sshOptions -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 `
  -L 127.0.0.1:18870:127.0.0.1:8870 $connection.Target
```

在第二个专用终端检查 `Get-NetTCPConnection -State Listen -LocalPort 18870` 的地址和 `OwningProcess`，核对是刚启动的严格 SSH。确认 `8766` 空闲。如不测试模块 A/B/C，`8879` 保持空闲，给 Bridge 的诊断 token 使用独立随机值；该诊断地址不是 Java 的推理地址，不检查它的健康来判定模块 D 是否可用。用 Maven 离线生成测试 classpath，不打入生产 jar：

```powershell
$cpFile = Join-Path $env:TEMP ('p2-d2-cp-' + [guid]::NewGuid().ToString('N') + '.txt')
& mvn.cmd -o -q '-DskipTests' test-compile dependency:build-classpath '-DincludeScope=test' "-Dmdep.outputFile=$cpFile"
if ($LASTEXITCODE -ne 0) { throw '测试 classpath 未就绪' }
$cp = "$(Resolve-Path target/test-classes);$(Resolve-Path target/classes);$([IO.File]::ReadAllText($cpFile).Trim())"
```

`IsolatedMySqlBusinessHarnessMain` 不接收 CLI 参数，只接收 stdin 单行 JSON（不超过 8 KiB）；保持 stdin 打开维持运行，关闭 stdin 停机。配置字典如下。无回显读取秘密，不保存配置 JSON，不复制 READY 之外的进程内容。

| 字段 | 要求 |
| --- | --- |
| `dbUrl` | `jdbc:mysql://127.0.0.1:<D2端口>/face_d2_app?createDatabaseIfNotExist=false&connectionTimeZone=UTC&forceConnectionTimeZoneToSession=true`；仅这三项选项 |
| `dbUsername`, `dbPassword` | D2 专用应用账号与秘密；凭证不得拼入 URL |
| `expectedSchema`, `expectedServerUuid`, `expectedDatadir` | 运维确认的实际 schema、独立实例 UUID、该实例的绝对数据目录 |
| `inferenceBaseUrl`, `inferenceToken` | `http://127.0.0.1:18870` 与本轮批准的正式推理令牌；不写入命令行或日志 |
| `modelBundleVersion`, `preprocessVersion`, `policyVersion` | 固定 `r02-bundle-v1`、`r02-bgr112-sface-minifas80-v1`、`r02-policy-v1` |
| `proofKey` | 每次新启动随机生成，32 字节无填充 Base64URL；与 Bridge 当次共享，不送浏览器 |
| `businessPort`, `hikariMaxPoolSize`, `consentVersion` | 选填；默认 `0`（随机回环端口）、`10`、`face-consent-v0.2` |
| `templateKeyVersion`, `templateMasterKey`, `templatePreviousKeys`, `rateLimitKey`, `jwtSecret` | 选填；默认生成测试密钥。模板主密钥为 32 字节 Base64 或 64 位十六进制，旧密钥为 `版本=密钥` 的逗号分隔串，限频密钥为 32 字节 Base64，JWT 密钥为 32–256 字符的非空白可打印 ASCII。持久库保留有效模板并计划重启时，须从获准的秘密保管渠道在内存重新提供相同模板密钥和对应版本，不提交密钥，也不通过改表解决缺钥 |

下面演示全新合成场次的随机密钥启动；旧模板须按上表另外注入获准密钥。恢复标记保存在仓外专用目录；每个隔离库同时只运行一个 Bridge，并固定使用同一路径、相同的已核验配置（包括 `expectedDatadir` 拼写）。目录必须由操作者独占，不能是符号链接或重解析点。不要因为有旧标记就改用新文件路径。编排器必须比对真实 JVM PID 与 READY 中的 PID，确认 Java 端口归属后再开工作台。

```powershell
function New-D2RandomKey {
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  $bytes = New-Object byte[] 32
  try { $rng.GetBytes($bytes); [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_') }
  finally { [Array]::Clear($bytes, 0, $bytes.Length); $rng.Dispose() }
}
function Read-D2Secret([string] $label) {
  $secure = Read-Host $label -AsSecureString
  try { ([pscredential]::new('d2', $secure)).GetNetworkCredential().Password }
  finally { $secure.Dispose() }
}
function Get-D2Timing($identity, [string] $proofKey) {
  Add-Type -AssemblyName System.Net.Http
  $nonce = New-D2RandomKey
  $base = $proofKey.Replace('-', '+').Replace('_', '/') + '='
  $mac = [Security.Cryptography.HMACSHA256]::new([Convert]::FromBase64String($base))
  $handler = [Net.Http.HttpClientHandler]::new()
  $handler.UseProxy = $false; $handler.AllowAutoRedirect = $false
  $http = [Net.Http.HttpClient]::new($handler)
  $http.Timeout = [TimeSpan]::FromSeconds(3); $http.MaxResponseContentBufferSize = 16384
  $response = $null
  try {
    $sign = { param($fields) ([BitConverter]::ToString($mac.ComputeHash([Text.Encoding]::UTF8.GetBytes($fields -join "`n")))).Replace('-', '').ToLowerInvariant() }
    $null = $http.DefaultRequestHeaders.TryAddWithoutValidation('X-D2-Nonce', $nonce)
    $null = $http.DefaultRequestHeaders.TryAddWithoutValidation('X-D2-Authorization',
      (& $sign @('D2-TIMING-REQUEST-V1', $nonce, $identity.instanceId, $identity.configDigest)))
    $response = $http.GetAsync("http://127.0.0.1:$($identity.port)/_d2/timing-summary").GetAwaiter().GetResult()
    if ([int]$response.StatusCode -ne 200) { throw 'D2 耗时探针失败' }
    $data = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
    $purposeLines = @('ENROLL', 'UPDATE', 'LOGIN', 'OTHER') | ForEach-Object {
      $counts = $data.byPurpose.$_
      '{0}={1},{2}' -f $_, $counts.count, $counts.timeoutCount
    }
    $expected = & $sign (@('D2-TIMING-RESPONSE-V1', $nonce, $identity.instanceId, $identity.configDigest,
      $data.sampleCount, $data.droppedCount, $data.timeoutCount, $data.p50Ms, $data.p95Ms, $data.maxMs) + $purposeLines)
    if ($data.proof -cne $expected -or $data.instanceId -cne $identity.instanceId `
        -or $data.configDigest -cne $identity.configDigest) { throw 'D2 耗时证明不匹配' }
    $data.PSObject.Properties.Remove('proof')
    $data | ConvertTo-Json -Depth 5
  } finally {
    if ($response) { $response.Dispose() }
    $http.Dispose(); $mac.Dispose()
  }
}
$recoveryDir = Join-Path $env:LOCALAPPDATA 'yixun\d2-business-recovery'
New-Item -ItemType Directory -Path $recoveryDir -Force | Out-Null
$recoveryPath = Join-Path $recoveryDir 'face_d2_app.json'
$pipe = 'yixun-face-bridge-' + [guid]::NewGuid().ToString('N')
$d2Java = $null; $d2Bridge = $null; $bridgeStart = $null; $boot = $null; $proof = $null
try {
  $proof = New-D2RandomKey
  $boot = @{
    dbUrl = Read-Host '批准的完整 D2 JDBC URL（不含账号和口令）'
    dbUsername = Read-Host 'D2 应用账号'
    dbPassword = Read-D2Secret 'D2 应用账号口令'
    expectedSchema = 'face_d2_app'
    expectedServerUuid = Read-Host '独立 MySQL UUID'
    expectedDatadir = Read-Host '已核对的 MySQL datadir'
    inferenceBaseUrl = 'http://127.0.0.1:18870'
    inferenceToken = Read-D2Secret '本轮正式推理令牌'
    modelBundleVersion = 'r02-bundle-v1'
    preprocessVersion = 'r02-bgr112-sface-minifas80-v1'
    policyVersion = 'r02-policy-v1'
    proofKey = $proof
  }
  $jvm = [Diagnostics.ProcessStartInfo]::new((Join-Path $env:JAVA_HOME 'bin/java.exe'))
  $jvm.Arguments = '-Djdk.httpclient.disableRetryConnect=true -cp "' + $cp + '" com.wjx871.population.faceauth.IsolatedMySqlBusinessHarnessMain'
  $jvm.UseShellExecute = $false; $jvm.CreateNoWindow = $true
  $jvm.RedirectStandardInput = $true; $jvm.RedirectStandardOutput = $true
  $d2Java = [Diagnostics.Process]::Start($jvm)
  $stdinBytes = [Text.UTF8Encoding]::new($false).GetBytes(($boot | ConvertTo-Json -Compress -Depth 6) + "`n")
  try {
    $d2Java.StandardInput.BaseStream.Write($stdinBytes, 0, $stdinBytes.Length)
    $d2Java.StandardInput.BaseStream.Flush()
  } finally { [Array]::Clear($stdinBytes, 0, $stdinBytes.Length) }
  $boot.Clear(); $boot = $null
  $line = $d2Java.StandardOutput.ReadLineAsync()
  if (!$line.Wait(45000) -or !$line.Result) { throw 'D2 Java 未提供 READY' }
  $ready = $line.Result | ConvertFrom-Json
  if ($ready.status -cne 'READY' -or $ready.profile -cne 'ISOLATED_MYSQL' -or $ready.pid -ne $d2Java.Id `
      -or $ready.configDigest -cnotmatch '^[a-f0-9]{64}$' -or $ready.revocationMode -cne 'DURABLE_DB_REQUIRED' `
      -or $ready.inferencePort -ne 18870 -or $ready.hikariMaxPoolSize -lt 6) { throw 'D2 READY 核对失败' }
  $listener = @(Get-NetTCPConnection -State Listen -LocalPort $ready.port -ErrorAction SilentlyContinue)
  if ($listener.Count -ne 1 -or $listener[0].LocalAddress -ne '127.0.0.1' `
      -or $listener[0].OwningProcess -ne $d2Java.Id) { throw 'D2 Java 监听归属核对失败' }
  $bridgeStart = [Diagnostics.ProcessStartInfo]::new((Get-Command node.exe -CommandType Application).Source)
  $bridgeStart.UseShellExecute = $false
  $bridgeStart.Arguments = 'frontend/tools/p2-d4-diagnostics/diag-bridge-server.mjs --mode exploratory --port 8766 ' +
    '--upstream http://127.0.0.1:8879 --business-profile ISOLATED_MYSQL --business-upstream http://127.0.0.1:' +
    $ready.port + ' --control-pipe ' + $pipe + ' --business-recovery-state "' + $recoveryPath + '"'
  $bridgeStart.EnvironmentVariables['FACE_DIAG_TOKEN'] = New-D2RandomKey
  $bridgeStart.EnvironmentVariables['D1_HARNESS_SECRET'] = $proof
  $bridgeStart.EnvironmentVariables['D1_HARNESS_INSTANCE_ID'] = [string]$ready.instanceId
  $bridgeStart.EnvironmentVariables['D1_HARNESS_PID'] = [string]$ready.pid
  $bridgeStart.EnvironmentVariables['D2_HARNESS_CONFIG_DIGEST'] = [string]$ready.configDigest
  $d2Bridge = [Diagnostics.Process]::Start($bridgeStart)
  $bridgeStart.EnvironmentVariables.Remove('D1_HARNESS_SECRET')
  $bridgeStart.EnvironmentVariables.Remove('FACE_DIAG_TOKEN')
  Write-Host "本轮 Bridge PID=$($d2Bridge.Id); 控制管道=$pipe; 本机入口 http://127.0.0.1:8766/"
  while ((Read-Host '输入 T 查看签名脱敏耗时摘要，或回车等待停机') -ceq 'T') { Get-D2Timing $ready $proof }
  $d2Bridge.WaitForExit()
} finally {
  $proof = $null
  if ($boot) { $boot.Clear() }
  if ($d2Java -and !$d2Java.HasExited) {
    $d2Java.StandardInput.Close()
    if (!$d2Java.WaitForExit(10000)) { Write-Warning '核对本轮 JVM PID 与在途事务，Java 尚未确认退出。' }
  }
  if ($d2Bridge) { $d2Bridge.Dispose() }
  if ($d2Java) { $d2Java.Dispose() }
  if (Test-Path -LiteralPath $cpFile -PathType Leaf) {
    Add-Type -AssemblyName Microsoft.VisualBasic
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($cpFile, 'OnlyErrorDialogs', 'SendToRecycleBin')
  }
}
```

D2-B 不加 `--allow-camera`，D2-C 单独放行后才显式添加。进入工作台模块 D 核验 `ISOLATED_MYSQL`，先按「业务健康」确认 `database=UP`、`revocationMode=DURABLE_DB_REQUIRED`、`revocationStoreStatus=DB_PRIMARY_UP`。实例证明绑定 PID、实际监听地址和配置摘要；只有证明同连接有效才发送业务请求。区分 Bridge 与 Java 私有推理端：启动预检必须看到无令牌健康 `401`、带令牌仅 `{"status":"UP"}`、就绪仅 `{"status":"READY"}`、诊断健康 `404`。

停机前导出脱敏报表、停止新操作，在第二窗口以本轮打印的管道名发送关机请求；回执若有 `businessRemoteCompletionUnverified=true`，依 §4 处理。Java stdin 关闭后核对原 JVM PID 和端口释放；再关闭本轮 SSH 隧道。只停获准由本轮独占启动的资源，已有 VM、容器、MySQL 一律保持原状态。

```powershell
$pipeName = Read-Host '本轮打印的 Bridge 管道名'
if ($pipeName -cnotmatch '^yixun-face-bridge-[a-f0-9-]{8,64}$') { throw '无效管道名' }
$client = [IO.Pipes.NamedPipeClientStream]::new('.', $pipeName, [IO.Pipes.PipeDirection]::InOut)
try {
  $client.Connect(3000)
  $writer = [IO.StreamWriter]::new($client); $writer.AutoFlush = $true
  $writer.WriteLine('{"action":"SHUTDOWN"}')
  $reader = [IO.StreamReader]::new($client)
  $receipt = $reader.ReadLineAsync()
  if (!$receipt.Wait(18000)) { throw 'Bridge 停机未确认，先核对本轮 PID 与监听' }
  $receipt.Result
} finally { $client.Dispose() }
```

## 4. 持久化未确认写入恢复

1. 立即停止新写入，不重发登记、更新、撤销、登录或旧挑战。使用同一 Bridge 和 Java 时，用「检查上游完成并恢复」取得该操作的签名 `FINISHED`；它只证明请求已结束，不证明提交或回滚。重置、页面刷新及普通健康检查不会解除锁。
2. 跨进程恢复前，从工作台外核对旧 JVM 的 PID、创建时间、命令与监听均已结束；由独立 D2 库维护者只读 `SHOW PROCESSLIST` 检查旧连接，必要时核对在途事务列表。只读状态不能证明仍运行的旧 JVM 不会迟到写入；若不能证实旧进程和事务已结束，保持锁定。
3. 用同一库及同一恢复标记路径启动新的受信任实例。看到 `PRIOR_INSTANCE_UNKNOWN` 后先用 D-01 在当前页面重新密码登录，再用 D-02（FAPI-01）核对本人模板状态；只读结果仅代表观察时刻。确认两项外部检查和当前状态后再点击解除锁定。`MANUAL_STATE_RECONCILED` 保留原未确认口径，不伪造旧结果。
4. 文件只保存 schema 版本、profile、状态、实例 ID、PID、配置摘要、步骤、路由和 UTC 时间；不放 JWT、口令、用户信息、挑战、操作 ID 或样本。恢复登录在途时可出现同目录的 `*.login-<实例ID>` 标记，以免覆盖原写入记录。不要删状态文件绕锁，不补偿写表，不恢复已消费的挑战。配置摘要失配、文件不可验证或旧实例身份未厘清时交由维护者复查，禁止强行解除。未配置恢复路径的 MySQL 工作台只允许查询。

## 5. D2-B 无真人样本串联记录

2026-12-09（北京时间）。分支 `personal/walker/face-auth/p2-d2-real-integration`，冻结运行提交 `6f19d4270d3c054f4bd4788c7462a12c0ba2ebc2`。**E2 隔离串联通过**：真实 MySQL、正常 Java Profile、Bridge、SSH 与正式 Python 推理；HTTP 验证使用 Node 回环客户端，未开浏览器或摄像头。六张程序几何 JPEG 为 320×240、11,153–11,801 B，仅在内存生成。正常和断隧道驱动均退出 0，分别确认 47 和 16 条 HTTP 观察；其中 39 和 12 条写入脱敏业务步骤导出。未修改业务代码、模型、配置、迁移或阈值。

**独立库与实例证明。** 独立 MySQL 8.4.8（PID `5268`，`127.0.0.1:13328`，UUID `da6700e2-f388-11f1-8000-080058000005`），`@@datadir=D:\tmp\yixun-d2-mysql84\data\`，`REPEATABLE-READ`、`+00:00`、`read_only=0`、`super_read_only=0`、`partial_revokes=0`、`max_connections=151`。新建 `face_d2_app`（`utf8mb4/utf8mb4_unicode_ci`），实例中无 `population_miniterm`。基线投影及 V4_001–022 均执行成功，末三份使用冻结 SQL；正式激活脚本返回 `GLOBAL_JWT_CUTOFF=READY`、`min_valid_iat_epoch_ms=1796790659000`、`readiness_verified=1`。九表均为 InnoDB；唯一索引正确绑定单列 `active_user_id`，CHECK 为 `ENFORCED=YES`。应用 `SHOW GRANTS` 恰两条：全局 `USAGE`、字面目标 schema 的 DML 四权；迁移账号独立。普通合成账号为 `QUERY_VIEWER`，限制验证账号为 `SYSTEM_ADMIN`；其他历史种子已禁用。独立 Java JDBC 守卫和两账号 BCrypt 自检均通过。

Java Harness PID `11072`，仅监听 `127.0.0.1:10093`，Hikari 上限 `10`，读取超时仍为 `5000 ms`，使用 `DURABLE_DB_REQUIRED`。通过受控 Bridge 的 `/bridge/business/health` 调用 Java `/api/health`：200，`database=UP`、`revocationStoreStatus=DB_PRIMARY_UP`。`D2-HARNESS-V1` 同连接证明有效，配置摘要 `a4a593fe85c13c717db149fd5b4a46c0a4c6cd363dcb535f3378619f072b3c02`。READY 报告版本为 `r02-bundle-v1 / r02-bgr112-sface-minifas80-v1 / r02-policy-v1`。

**Azure 运行边界。** 只启动既有 `yixun-face-auth-p2-c`（`exited → running → exited`）。镜像 ID `sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d`。UID/GID `10001:10001`、只读根及模型挂载、2 vCPU、1536 MiB 无额外 Swap、PID 上限 128、`CapDrop=ALL`、`no-new-privileges:true`、32 MiB 受限 `/tmp`。五份文件均为普通文件、`0644 root:root`，下表值启动前后均一致。

| 运行资产 | 字节 | SHA-256 |
| --- | ---: | --- |
| `face_detection_yunet_2023mar.onnx` | 232589 | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |
| `face_recognition_sface_2021dec.onnx` | 38696353 | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` |
| `minifasnet_v1se.onnx` | 1742705 | `6be38f400148acbdcab7dd8f0bea0896f109421104b1c8cb50b4afd4d01397e5` |
| `minifasnet_v2.onnx` | 1743537 | `be6bcfaf3761382444f15cde7a8291692be51d63a24f85c0d02ee27857bde7fe` |
| `manifest.json` | 1708 | `02c5d967ad778bff03448a83fe688c8bfaed19527ef1a31dbfb9c93ac94335d5` |

隧道首启 PID `42300`、故障后重建 PID `40028`，监听归属均为本轮 SSH。两次通过相同四项探针：无凭证健康 `401`（空体）、诊断健康 `404`、认证健康 `200 UP`、认证就绪 `200 READY`。远端仅转发回环 `8870`；运行令牌从远端 `0600` 配置经 SSH 临时读入内存，未写本机文件。Bridge PID `47024`，仅本机 `127.0.0.1:8766`；不开相机，`8879` 始终无诊断上游。

### 5.1 业务与故障矩阵

| 操作 | 实测 HTTP / 业务码 | 结论 |
| --- | --- | --- |
| D-01 密码登录；D-02 FAPI-01 | 普通和管理员均 `200 / 200` | JWT 由 Bridge 托管，浏览器响应合同使用脱敏占位。普通账号 `NOT_ENROLLED`、`canEnroll=true`；管理员 `roleRestricted=true`、不能登记或更新 |
| D-03 FAPI-02 密码复验 | 错密 `422 / 422 REAUTH_FAILED`，之后本人接口 `200 / 200`；三次正确复验 `200 / 200` | 挑战含随机左/右动作，120 秒，目标 6 帧、上限 8 帧；管理员 ENROLL/UPDATE 复验各 `403 / 403 FACE_FORBIDDEN` |
| D-04 FAPI-03 合成登记 | 三次独立提交（3、6、6 帧）均 `422 / 422 NO_FACE` | 正式推理拒绝；登记挑战均已消费，模板表仍为零 |
| D-04 已确认消费后单次验证 | `409 / 409 CHALLENGE_INVALID` | 同一会话重交一次已消费挑战；ENROLL 的实际推理调用总数仍为 3 |
| D-07 FAPI-06；D-08 FAPI-07 | 取三次公开挑战均 `200 / 200`；三次登录提交（3、6、6 帧）均 `422 / 422 NO_FACE` | 正式视觉门禁早于账号/模板裁决，符合冻结契约；三次后原密码会话的本人接口均 `200`。预期的后置 `401 FACE_AUTH_FAILED` 分支本轮未到达，管理员也未走到后置角色检查。未签发人脸 JWT |
| D-09 本人 JWT；D-10 RBAC | 本人 `200 / 200`；人口权限 `200 / 200`；审批越权 `403 / 403`；无 JWT `401 / 401` | 正常授权与拒绝均经过正式应用 |
| D-13 密码回退/登出；D-14 旧 JWT | 回退和登出 `200 / 200`；旧 JWT 调本人、FAPI-01、人口列表分别 `401 / 401` | Bridge 在每次 401 后释放旧 JWT，故每个探针使用独立登录/登出周期。正常阶段 4 次登出（含管理员）对应撤销记录增加 4 条；断隧道阶段另 2 次登出，最终 6 条。未记录 JTI |
| 断隧道 FAPI-03 | Java `503 / 503 FACE_SERVICE_UNAVAILABLE`；Bridge `502 BUSINESS_RESULT_UNKNOWN` | 仅关闭本轮 SSH 隧道，容器仍运行。进程内只读观测器只输出此 Java 响应的状态码和允许的离散错误类。ENROLL `CONSUMED` 从 3 增至 4，模板仍为零 |
| 断隧道恢复与普通业务 | 同实例签名 `FINISHED`，恢复端点 `200`；密码登录、本人、FAPI-01、登出均 `200 / 200` | 确认旧请求已结束；不把签名当作事务结果，不重放旧挑战。工作台未清空恢复文件；重建隧道后认证健康和就绪均恢复 |

**明确 `NOT_RUN`：** 成功登记、D-05 ACTIVE 检查、D-06 有效模板更新、D-08 成功身份比对和人脸 JWT、D-11 有效模板撤销、D-12 撤销后拒绝，均缺有效模板或合格真人样本前置条件；未直接写模板。无模板 FAPI-05 探测为可选，本轮不执行。真人、活体或识别效果及 D2-C 流程均未验证。

### 5.2 脱敏耗时

Java 私有推理 HTTP 数据来自 `/_d2/timing-summary`，已核验 `D2-TIMING-RESPONSE-V1` HMAC、实例 ID 和配置摘要。P50/P95 均用 nearest-rank。计时器的超时数指耗时达到 Java `5000 ms` 门槛的服务不可用；它不能细分底层网络原因。

| Java → Python 私有 HTTP 口径 | N | P50 / P95 / max（ms） | 超时 / 丢弃 | 结果 |
| --- | ---: | --- | --- | --- |
| 正常隧道 | 6 | 722 / 1067 / 1067 | 0 / 0 | ENROLL 3、LOGIN 3，视觉拒绝 6 |
| 加入断隧道请求后的累计签名样本 | 7 | 722 / 1067 / 1067 | 0 / 0 | ENROLL 4、LOGIN 3；新增 1 次连接不可用，无模型输出 |

| 正常阶段 Bridge 导出（分路由） | N | P50 / P95 / max（ms） | HTTP 拒绝数 |
| --- | ---: | --- | ---: |
| `auth/login` | 5 | 93 / 220 / 220 | 0 |
| `face/status`（FAPI-01） | 4 | 9 / 39 / 39 | 1 |
| `face/reauth`（FAPI-02） | 6 | 97 / 126 / 126 | 3 |
| `face/enroll`（FAPI-03，进入私有推理） | 3 | 931 / 1110 / 1110 | 3 |
| `face/enroll`（已消费挑战，提前拒绝） | 1 | 45 / 45 / 45 | 1 |
| `face/challenge`（FAPI-06） | 3 | 41 / 43 / 43 | 0 |
| `face/login`（FAPI-07，进入私有推理） | 3 | 719 / 769 / 769 | 3 |
| `auth/me` | 6 | 8 / 10 / 10 | 1 |
| `rbac/persons` | 3 | 6 / 55 / 55 | 2 |
| `rbac/approvals-pending` | 1 | 16 / 16 / 16 | 1 |
| `auth/logout` | 4 | 42 / 53 / 53 | 0 |

断隧道阶段 Bridge 的登记 1 次为 `32 ms`（拒绝 1，结果未确认），FAPI-01 3 次为 `9/9/9 ms`、FAPI-02 1 次为 `93/93/93 ms`。密码登录 3 次为 `88/92/92 ms`，本人查询 2 次为 `8/8/8 ms`，登出 2 次为 `40/46/46 ms`，均无拒绝。无 HTTP 等待超时。正常 6 次私有推理调用都收到真实模型拒绝，尚无通过检测后走完后续推理的样本；`1067 ms` 不代表真人全链路时延，不能据此调整 `5000 ms`。

### 5.3 收尾与证据索引

Bridge 命名管道返回 `SHUTDOWN_COMPLETE`、`inFlightSettled=true`、`sessionClosed=true`、`evidenceFlushed=true`、`businessRemoteCompletionUnverified=false`；未使用独立诊断临时模板，`templateCleared=false`。Bridge 与 JVM 退出码均为 0，关闭本轮隧道。远端 `docker diff` 为 0 行，容器 `/tmp` 为 0 个常规文件，原有及本次累计 46 行日志在远端检查 0 命中，未复制原日志。容器已恢复为 `exited`，`8870` 释放；主机普通网卡仍仅 TCP/22，另有启动前就存在且已核对归属 `tailscaled` 的两个 tailnet 专用监听。未停 VM。

本机独立 MySQL 经 `mysqladmin shutdown` 优雅关闭（退出 0、日志 `Shutdown complete`）；停机前特定测试库活跃会话及未完成 InnoDB 事务为 0。PID `5268` 已释放，`8080/8766/8879/10093/13308/13328/18870` 无监听，系统 `3306/33060` 仍为原 PID `7228`；未连接系统 MySQL 或 P1。保留 D2 数据目录、`%LOCALAPPDATA%\yixun\d2-local-secrets\mysql-d2-creds.dpapi.json`（仅当前用户 DPAPI 密文）和固定 `%LOCALAPPDATA%\yixun\d2-business-recovery\face_d2_app.json`（`RECONCILED`）。未使用重置、换路径或删除标记绕锁。

执行入口：`mysqld --initialize-insecure` 与独立实例启动成功；`mvn.cmd -o -q '-DskipTests' test-compile dependency:build-classpath '-DincludeScope=test' '-Dmdep.outputFile=<本轮临时文件>'` 退出 0，classpath 已移入回收站。仓外 `p2-d2b-run.ps1` 编排真实资源，两条 `p2-d2b-http.mjs normal|outage` 分阶段命令和编排器均退出 0；没有重复跑 D2-A 的离线回归。

仓外证据根为 `D:\tmp\yixun-d2-mysql84\evidence\`。仅保留脱敏结果，未保留任何样本、JWT、推理令牌、证明密钥或明文向量。证据、两份文档和恢复标记共 14 项，敏感内容核验未发现未解释命中；文档 21 条相对引用目标存在。

| 核心回执 | 字节 | SHA-256 |
| --- | ---: | --- |
| `physical-schema-proof.txt` | 1274 | `a76400c287acf8109b6af62cd241589ffb018c9dcf11eb078d09e59d2b220c25` |
| `p2-d2b-http-normal.json` | 25550 | `dabe38539a6a443c4222be7120dedfb9be05dca475ee129a970160083397d50c` |
| `p2-d2b-http-outage.json` | 9840 | `695804d3049001267e027eefce44d92041c4314655cab23565597383026b8e58` |
| `p2-d2b-java-503.jsonl` | 94 | `75b4da224f6691727fa9438a64c4638f1f4382cbaadb2344f564addeac3d281e` |
| `p2-d2b-integration-receipt-20261209T043420Z.json` | 4975 | `20736948476f1e0a7e24357e5c39f03b3dd399cfd3d12b57bbf1c7dfc4cb1057` |
| `final-readonly-aggregate.json` | 685 | `501553661cf800258d1253e7e58fa27097cbab2f89ea34122a776a1e9cd9b3fc` |

## 6. D2-C 本人业务闭环

仅在 D2-B 接入验收和本轮书面准入后执行。操作者仅 walker 本人，用独立合成账号 `d2_viewer` 绑定本人，不使用其他人、人口档案资料或真实账号；每轮明确同意、手动开相机、手动采集和确认提交。不保存原图、视频、明文模板、网络日志、截图或连续分数；脱敏报表只记录合同结果和统计，不替代正式独立评测。

- [x] 由指挥方独立复核 D2-B 证据（小 g 远端复核通过），walker 书面确认 D2-C 本人采集、锁版 MediaPipe `0.10.35` 真机使用、香港 Azure 境外处理与 Tailscale/SSH 传输、脱敏证据保留及硬停规则。
- [x] 复核冻结运行提交 `6f19d4270d3c054f4bd4788c7462a12c0ba2ebc2`（文档基线 `6082ed286c757619395b878b022c7c27b4249bab`）、独立 MySQL 8.4.8（PID `42612`，`127.0.0.1:13328`，UUID `da6700e2-f388-11f1-8000-080058000005`，`D:\tmp\yixun-d2-mysql84\data\`）、`GLOBAL_JWT_CUTOFF=READY`（`1796790659000`）、恢复标记 `RECONCILED` 与前轮 `face_template=0`；重新核验私有 SSH（PID `15240`）、正式容器 `yixun-face-auth-p2-c`（`sha256:54d47d0d...`）、五资产散列与四项就绪探针。
- [x] 固定使用合成账号 `d2_viewer`（`QUERY_VIEWER`）；为测试中断可撤销兜底，本轮模板主密钥（版本 `p2-d2c-v1`）经当前用户 DPAPI 仓外保管，在最终只读 SQL 核实 `REVOKED` 且密文/nonce/tag 全为 `NULL` 后已移入回收站。
- [x] 本轮显式启用 `--allow-camera`（Bridge PID `31328`，`http://127.0.0.1:8766/`），由 walker 手动逐次采集并确认提交，未重放旧挑战；独立记录真实完整推理时延、视觉拒绝与后置 `401 FACE_AUTH_FAILED`。

2026-12-09（北京时间）由 walker 本人完成 `D-01`–`D-14` 全 14 步手工闭环，结果 **14/14 PASS**（Bridge 脱敏导出共 26 条记录，`recovery=null`，`recoveryHistory=[]`，无未确认写入或安全锁）。Java Harness（PID `40508`，`127.0.0.1:2109`，`DURABLE_DB_REQUIRED`，Hikari `10`，读取超时 `5000 ms`，`configDigest=a4a593fe85c13c717db149fd5b4a46c0a4c6cd363dcb535f3378619f072b3c02`）全程运行冻结生产业务链路。

### 6.1 D-01～D-14 实测业务矩阵

| 步骤 | 实测路由与 HTTP / 业务码 / Bridge 耗时 | 脱敏结果说明 |
| --- | --- | --- |
| D-01 | `auth/login` `200/200`（`294 ms`） | `d2_viewer` 密码登录成功，JWT 由 Bridge 托管 |
| D-02 | `face/status` `200/200`（`41 ms`） | `NOT_ENROLLED`，`canEnroll=true` |
| D-03 | `face/reauth` `200/200`（`131 ms`） | 同意 `face-consent-v0.2` 并签发 `ENROLL` 挑战（`TURN_RIGHT`） |
| D-04 | `face/enroll` `200/200`（`2485 ms`） | 本人手动采集一次通过，状态转为 `ACTIVE`（`canUpdate=true / canRevoke=true`） |
| D-05 | `face/status` `200/200`（`16 ms`） | 确认 `ACTIVE` 与有效模板版本 |
| D-06 | `face/status` `200/200`（`12 ms`、`13 ms`）→ `face/reauth` `200/200`（`97 ms`，`UPDATE/TURN_LEFT`）→ `face/template/update` `200/200`（`1286 ms`）→ `face/status` `200/200`（`15 ms`） | 首次点击未输入口令前查询状态后，二次补齐口令完成更新；前端运行时断言核实 `templateVersion` 更换且 `enrolledAt` 保持原登记时间 |
| D-07 | `face/challenge` `200/200`（`31 ms`） | 公开签发 `LOGIN` 挑战（`TURN_RIGHT`） |
| D-08 | `face/login` `200/200`（`1271 ms`） | 本人 1:1 核验通过并由正式 Java 签发既有 `LoginVO`（JWT 托管于 Bridge） |
| D-09 | `auth/me` `200/200`（`12 ms`） | 人脸登录获得的 JWT 正常访问受保护接口 |
| D-10 | `rbac/persons` `200/200`（`64 ms`）；`rbac/approvals-pending` `403/403`（`23 ms`）；`rbac/persons`（`NONE`）`401/401`（`6 ms`） | 正常授权、越权拒绝与匿名拒绝均经正式安全过滤链 |
| D-11 | `face/revoke` `200/200`（`99 ms`）→ `face/status` `200/200`（`12 ms`） | 密码复验撤销成功，状态转为 `REVOKED`（`canEnroll=true / canUpdate=false / canRevoke=false`） |
| D-12 | 第 1 次：`face/challenge` `200/200`（`29 ms`，`TURN_RIGHT`）→ `face/login` `422/422 LIVENESS_FAILED`（`1177 ms`）；第 2 次：`face/challenge` `200/200`（`30 ms`，`TURN_RIGHT`）→ `face/login` `401/401 FACE_AUTH_FAILED`（`1368 ms`） | 第 1 次遇普通视觉拒绝未重放旧挑战，重新申请新挑战后第 2 次本人合格采集到达后置身份裁决并返回预期 `401 FACE_AUTH_FAILED` |
| D-13 | `auth/login` `200/200`（`85 ms`）→ `auth/logout` `200/200`（`45 ms`） | 密码回退登录与正常登出成功（`jwtRevoked=true`） |
| D-14 | `auth/me`（`REVOKED`）`401/401`（`6 ms`）；`face/status`（`NONE`）`401/401`（`3 ms`） | 旧 JWT 经持久撤销库拒绝，匿名本人接口关闭 |

### 6.2 真实完整推理与公开路由耗时

Java 私有推理 HTTP 数据来自 `/_d2/timing-summary`（已核验 `D2-TIMING-RESPONSE-V1` HMAC、实例 ID `54a800f5-e038-490f-9121-303f33910bcb` 与 `configDigest`）；P50/P95 均为 nearest-rank。本轮 5 次真人推理调用覆盖同一操作者的少量工程试次，**仅用于验证链路与超时预算，不得据此计算或声称正式识别准确率或活体指标**。

| Java → Python 私有 HTTP 口径 | N | P50 / P95 / max（ms） | 超时 / 丢弃 | 用途分布 |
| --- | ---: | --- | --- | --- |
| 本轮全部真实推理调用 | 5 | 1237 / 2415 / 2415 | 0 / 0 | `ENROLL=1`、`UPDATE=1`、`LOGIN=3`（`OTHER=0`） |

| Bridge 导出分组（公开 FAPI 端到端） | N | P50 / P95 / max（ms） | 明细（ms） |
| --- | ---: | --- | --- |
| 完整推理成功（`face/enroll`、`face/template/update`、`face/login` `200`） | 3 | 1286 / 2485 / 2485 | `2485`、`1286`、`1271` |
| 推理后置拒绝（`face/login` `401 FACE_AUTH_FAILED`） | 1 | 1368 / 1368 / 1368 | `1368` |
| 视觉门禁拒绝（`face/login` `422 LIVENESS_FAILED`） | 1 | 1177 / 1177 / 1177 | `1177` |
| 全部 5 次含推理路由汇总 | 5 | 1286 / 2485 / 2485 | `1177`、`1271`、`1286`、`1368`、`2485` |
| `auth/login` / `auth/logout` | 2 / 1 | 85/294/294；45 | `[294, 85]`；`[45]` |
| `face/status`（200）/ `face/reauth` / `face/challenge` / `face/revoke` | 6 / 2 / 3 / 1 | 13/41/41；97/131/131；30/31/31；99 | — |
| `auth/me`（200/401）/ `rbac/persons`（200/401）/ `rbac/approvals-pending`（403）/ `face/status`（401） | 2 / 2 / 1 / 1 | 12 / 6；64 / 6；23；3 | — |

**超时预算结论**：私有 HTTP 最大值 `2415 ms`、端到端最大值 `2485 ms`，均低于默认读取超时 `5000 ms` 且 `timeoutCount=0`，**保持 `5000 ms` 不调整**。

### 6.3 数据库脱敏状态、撤销核验与资源收尾

- **模板与载荷清除（只读 SQL 终态）**：`face_template` 共 1 行（`template_id=1`，`user_id=9`，`status=REVOKED`，`row_version=2` 对应 `0 登记 → 1 更新 → 2 撤销`，`key_version=p2-d2c-v1`，`aad_version=v1`，`model_version=r02-bundle-v1`，`preprocess_version=r02-bgr112-sface-minifas80-v1`，`policy_version=r02-policy-v1`，`consent_version=face-consent-v0.2`，`enrolled_at=2026-12-09T05:45:29.201Z`，`updated_at=revoked_at=2026-12-09T05:46:43.847Z`）。终态 `OCTET_LENGTH(embedding_ciphertext)`、`OCTET_LENGTH(aes_nonce)`、`OCTET_LENGTH(aes_tag)` 均为 `NULL`（`payloadAllNull=true`）。
  - *如实边界说明*：本轮仓外轮询器因标准输入阻塞未在 `D-11` 撤销前单独抓取 `ACTIVE` 中间态 SQL 快照；有效态 AES-GCM 长度（密文 `512 B`、nonce `12 B`、tag `16 B`）由已核验生效的数据库 `CHECK` 约束 `ck_face_template_payload`（`ENFORCED=YES`）及 `D-04/D-06/D-08` 完整加解密闭环保障，`D-06` 同时由前端严格断言核实 `templateVersion` 变更且 `enrolledAt` 不变。
- **关联表增量（相对 D2-B 终态）**：`face_consent_record` 新增 2 条（`ENROLL=1`、`UPDATE=1`，均 `face-consent-v0.2`，且 `revoked_at` 均已置位）；`face_challenge` 全部为 `CONSUMED`（`ENROLL 4→5`、`UPDATE 0→1`、`LOGIN 3→6`，零 `ISSUED`/`EXPIRED`）；`jwt_revocation` 新增 1 条 `LOGOUT`（`6→7`）；`operation_log` 离散增量：`FACE_REAUTH_SUCCESS +2`、`FACE_ENROLL_SUCCESS +1`、`FACE_UPDATE_SUCCESS +1`、`FACE_LOGIN_SUCCESS +1`、`FACE_REVOKE_SUCCESS +1`、`FACE_LOGIN_FAILED +2`、`AUTH/LOGIN_SUCCESS +2`、`AUTH/LOGOUT +1`、`AUTH/ACCESS_DENIED +1`。
- **受控收尾**：Bridge 命名管道返回 `SHUTDOWN_COMPLETE`（`inFlightSettled=true`、`sessionClosed=true`、`evidenceFlushed=true`、`businessProxyStopped=true`、`businessRemoteCompletionUnverified=false`、`businessUnconfirmedOperation=null`），Bridge 与 Java 退出码均为 `0`；本轮 SSH 隧道（PID `15240`）已停止；Azure 远端 `docker diff=0`、`/tmp=0`、累计 66 行日志远端脱敏扫描 `0` 命中、容器恢复 `exited`（`sha256:54d47d0d...`）、五资产散列与 `0644 root:root` 权限不变、`127.0.0.1:8870` 已释放、未停 VM；本机 MySQL 停机前 D2 活跃会话 `0`、InnoDB 事务 `0`，`mysqladmin shutdown` 退出 `0`、`13328` 释放，系统 `3306` 保持原 PID `7228`。保留 `D:\tmp\yixun-d2-mysql84`、DPAPI 数据库凭据与恢复标记 `%LOCALAPPDATA%\yixun\d2-business-recovery\face_d2_app.json`（`RECONCILED`）；临时 classpath 与已失效的 `d2c-template-key.dpapi.json` 已移入回收站。

| 仓外 D2-C 核心回执（`D:\tmp\yixun-d2-mysql84\evidence\`） | 字节 | SHA-256 |
| --- | ---: | --- |
| `p2-d2c-business-summary-20261209T054738Z.json` | 7676 | `a59ba9b53b52caa29679b9195880f057f2847e0b3d4550f00486503a6d862a2d` |
| `p2-d2c-timing-final-20261209T053608Z.json` | 1048 | `d745bca07dc4dd993326d61dd2a674ba247d95afc12e1b9ff6764f8c3576e06b` |
| `p2-d2c-runtime-receipt-20261209T053608Z.json` | 25215 | `1afb111d448577dda5b259aa889fb69e66425e0c5c1681d2b3144ce85cbaa850` |

D2-C 个人工程闭环已完成并净核收尾；正式 CP 仍维持 `12/28 PASS`，`G0–G3` 保持 `BLOCKED`。
