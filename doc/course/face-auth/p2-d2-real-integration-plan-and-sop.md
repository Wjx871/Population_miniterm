# P2-D2 隔离 MySQL 与正式推理集成计划

本轮 D2-A 只实现启动前守卫、测试工作台接入和离线验证。下列实机命令仅供 D2-B/C 获准后执行；D2-A 不连接 MySQL/Azure，不启停容器或隧道，不开摄像头。D2-B 是无真人样本的隔离串联，D2-C 才是另行准入的本人测试。正式 CP 保持 `12/28 PASS`，G0–G3 保持 `BLOCKED`。公共契约以 [Face API](../../api/face-auth-api.md) 和 [后端交付草案](p2-d-backend-handoff.md) 为准。

## 1. D2-A 离线验收

| 层次 | 证据目标 | 实测结果 |
| --- | --- | --- |
| E0 | 基线 `9e6edbdf0178eb528a267694d2cbc4f791cbbb37`、暂存区、保护路径；生产配置默认关闭且读超时 5000 ms | `git diff --check`、保护路径检查均退出 0；历史 §4/§6 原样保留 |
| E1 Java | `mvn.cmd -o '-Djdk.httpclient.disableRetryConnect=true' '-Dpopulation.datasource.replica.enabled=false' '-Dpopulation.redis.enabled=false' '-Dtest=FaceP2D2IsolationGuardTest,FaceP1MySql84TestDbTest,FaceP2D1BusinessFlowIntegrationTest' test` | 退出 0；D2 35、P1 93、D1 7，共 135 通过，0 失败、0 错误、0 跳过；Harness 仅在 `target/test-classes` |
| E1 Node | `node --test tools/p2-d4-diagnostics/diag-evidence.test.mjs tools/p2-d4-diagnostics/workbench.test.mjs tools/p2-d4-diagnostics/pad-capture-machine.test.mjs` | 退出 0；84 通过，0 失败、0 跳过；包括仅终止测试专用 Bridge 进程后仍保留未确认锁的实测 |
| E1 浏览器 | 串行运行 `node tools/p2-d4-diagnostics/verify_d4_diagnostics.mjs`、`node tools/p2-d4-diagnostics/verify_workbench.mjs`、`node tools/p2-d4-diagnostics/verify_business_console.mjs` | Chrome 158.0.8127.108，三条均退出 0。严格模式含 6 项不安全上游拒绝；自由模式 A/B/C 分别记录 4/5/10 个试次，另 7 个 R03 场景；D1 H2 14/14 步、6/6 合成姿态、5/5 代理负例、5 个临时端口释放。D2 另用模拟响应复验页面接收 MySQL 配置、重登和查状态后解锁及耗时显示，未连库 |
| E1 启动器／构建 | `powershell.exe -NoLogo -NoProfile -File scripts/windows/tests/face-workbench-ops.tests.ps1`；`npm.cmd run build -- --outDir <仓外独立目录>` | 均退出 0；PS 5.1 27 通过，0 失败、0 跳过；Vite 2,501 模块、169 文件，无工作台、Harness、`.wasm`、`.task`，产物移入回收站 |

## 2. D2-B 准入清单

- [ ] **独立数据库**：单独的 MySQL 8.4.x 数据目录、进程、回环端口、实例 UUID。规范化实际 `@@datadir` 后与批准目录比对；不用系统默认目录、P1 历史目录、3306、33060、3301、3304、13308 或其他已占用端口。建议独立候选 `13328`，实际以验收记录为准。数据库、Java 业务端口与推理隧道端口不得重叠。
- [ ] **结构与水位**：仅在 D2 新库部署批准的基线和 [V4_020](../../database/migrations/V4_020_jwt_revocation.sql)、[V4_022](../../database/migrations/V4_022_face_auth_core.sql)。按迁移文件在同一连接设置 `@r00_expected_schema` 和 `@r00_verified_existing`，禁止硬编码 `USE population_miniterm`。V4_020 带 `UNINITIALIZED` 占位；由隔离库维护方按其测试激活流程使 `GLOBAL_JWT_CUTOFF` 的 `checkpoint_status` 为 `READY` 且 `min_valid_iat_epoch_ms` 有效。Harness 只读验证，不激活、不切换到本机撤销模式。
- [ ] **九张 InnoDB 表**：`sys_user`、`sys_role`、`operation_log`、`jwt_revocation_checkpoint`、`jwt_revocation`、`face_template`、`face_consent_record`、`face_challenge`、`face_rate_limit`。按已确认的冻结迁移与 Java Mapper 使用实际表名；任务单的 `jwt_revocation_event`、`face_auth_challenge`、`face_auth_rate_limit` 是笔误，不另造同名表。验证 `face_template` 的唯一索引 `uk_face_template_active_user` 与 `face_challenge` 的 CHECK `ck_face_challenge_bindings`。
- [ ] **账号与连接池**：schema 为 `face_d2_app` 或批准的 `face_d2_app_…`；应用账号为 `face_d2_app@127.0.0.1` 或同命名空间的专用账号，不使用 root。除全局 `USAGE` 外，仅允许目标 schema 的 `SELECT, INSERT, UPDATE, DELETE`。默认 `partial_revokes=OFF` 时，授权语句中的 schema 下划线要按 MySQL schema grant 模式转义，并核对 `SHOW GRANTS` 显示的范围；不为方便放行而授予全局权限。维护账号与业务账号分离。会话 `REPEATABLE-READ`、UTC，实例非只读。正式撤销使用 `DURABLE_DB_REQUIRED`，最小池 6、默认 10、上限 32；按[池容量公式](p2-d-backend-handoff.md#隔离联调与配置核对)预留并发与独立撤销连接，核对数据库保留连接和 `max_connections`。
- [ ] **样本和客户端**：D2-B 只使用程序生成的合成帧和专用合成账号；不缓存原图。浏览器复用已核验的 [MediaPipe 0.10.35 / float16/1](p2-d2-client-guide-assets-admission.md)，启动前运行 `node frontend/tools/p2-d2-guide-assets/fetch_and_verify_assets.mjs --verify-only` 离线核对资产。D2-C 另核实本人采集、客户端资产真机使用、跨境传输和保留策略的当轮书面放行。
- [ ] **私网与远端身份**：复用 [Tailscale 和 SSH SOP](p2-d4-diagnostics-sop.md)。`100.105.79.96` 为唯一默认目标；Ed25519 指纹 `SHA256:Ap0EyLD8gSqbjC6f/bBFvLrOSzG4L1+VMMnK5YvR978`，`StrictHostKeyChecking=yes`。禁止自动公网回退、修改 NSG 或自动启停 VM。先核对已获准的正式容器 `yixun-face-auth-p2-c`，不以 D4 诊断容器代用。
- [ ] **运行资产**：固定镜像 `sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d`；四 ONNX 与 `manifest.json` 的文件类型、字节数、SHA-256 和三版本逐项对照 [P2-C 固定清单](p2-c-runtime-verification-evidence.md)。只允许远端 `127.0.0.1:8870` 经 SSH 转到本机 `127.0.0.1:18870`；正式容器已停时由获准运维按 [P2-C 部署说明](../../../services/face-auth/deploy/p2-c/README.md) 处置，不从工作台自动启动。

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

1. 固定本轮源码、Java 证明摘要、库与固定推理资产；记录签名探针和 FAPI-01、密码登录、RBAC 的真实结果。可手动送合规程序合成帧；真实模型出现 `NO_FACE` 等合同内拒绝按实际 `errorCode` 记为合法拒绝。没有已通过的模板状态就不强行完成依赖步骤，标为 `NOT_RUN`；不使用替身或直接写库伪造模板。
2. 用 D-03/04 或 D-07/08 的独立合成尝试触发私有推理，记录有效样本数及拒绝／超时。密码回退、合法本人撤销（有可撤销模板时）须与推理可用性独立。若需注入连接故障，仅在维护者批准后中断本轮自有 SSH 隧道；不得停止共享容器。应用侧失败后按 §4 核对状态，再申请新挑战。
3. Java 私有推理耗时来自 `/_d2/timing-summary` 的签名脱敏摘要；Bridge 单项业务 `durationMs` 从模块 D 导出，两组口径单独统计。摘要最多取前 4096 次调用，P50/P95 采用 nearest-rank；`droppedCount` 另列。`timeoutCount` 指耗时达到 Java `5000 ms` 门槛的 `FACE_SERVICE_UNAVAILABLE`，并不识别被正式边界合并的底层网络原因。若出现超时、P95 接近预算或样本数不足，记录原因后另行评估，不能临时扩大超时。只保存脱敏摘要。

| 项目 | N | P50 / P95 / max（ms） | 超时 / 拒绝 | 状态与说明 |
| --- | ---: | --- | --- | --- |
| Java → 正式 Python 私有推理 HTTP | — | — | — | `NOT_RUN` |
| Bridge → Java FAPI（分路由） | — | — | — | `NOT_RUN` |
| 密码登录、授权读取及故障隔离 | — | — | — | `NOT_RUN` |
| 本人撤销、撤销后人脸拒绝与旧 JWT 拒绝 | — | — | — | `NOT_RUN` |

## 6. D2-C 本人业务闭环

仅在 D2-B 接入验收和本轮书面准入后执行。操作者仅 walker 本人，用独立合成账号绑定本人，不使用其他人、人口档案资料或真实账号；每轮明确同意、手动开相机、手动采集和确认提交。不保存原图、视频、明文模板、网络日志、截图或连续分数；脱敏报表只记录合同结果和统计，不替代独立测试。

D-01 密码登录 → D-02 查询本人状态 → D-03 复验和同意 → D-04 登记 → D-05 查 ACTIVE → D-06 复验和更新并核对模板版本 → D-07 取登录挑战 → D-08 本人登录 → D-09 本人 JWT → D-10 RBAC → D-11 撤销 → D-12 撤销后拒绝 → D-13 密码回退并登出 → D-14 旧 JWT 拒绝。失败后按合同处理；遇环境身份、权限、越界、旁人入镜或隐私问题立刻停。未确认写入按 §4 恢复，不补发旧请求。D2-C 当前 `NOT_RUN`。
