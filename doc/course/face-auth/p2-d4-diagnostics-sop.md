# P2-D.4 同帧诊断与真机启停手册

本轮仅交付离线准备：单脸几何连续性、回环诊断页与独立诊断进程。**未打开真实相机，未连接或启动 Azure，未下载或加载正式认证权重。** 主体、用途和传输路径未另获书面放行前，只运行合成夹具与自动化测试。正式检查点保持 `12 / 28 PASS（42.9%）`，`G0`–`G3` 保持 `BLOCKED`。

## 开始前核对

- 书面确认本次操作者、参与对象、用途、位置、传输与处理端、保留和销毁规则，并单独确认 D.2 的客户端资产可用于此次真机操作。D.2 原结论只覆盖本机回环、无相机合成验证。过去其他自测的批准不自动适用。境内真实人脸向香港 Azure 传输维持 `BLOCKED`，直至本次路径的书面准入和合规门槛齐备；否则保留纯离线流程，不建立隧道或打开相机。
- 只使用已批准的本人测试对象及受控设备。排除旁观者、公开人脸集和真实人口数据；禁屏幕录制、自动云相册、浏览器同步、DevTools 网络保存和调试截图。双人复核 [D.2 客户端锁版](p2-d2-client-guide-assets-admission.md)、[P2-C 模型、清单与镜像哈希](p2-c-runtime-verification-evidence.md)，并核对本次诊断源码 SHA-256。服务器与公用入口、正式服务 `8870`、日志、模型目录隔离。不要改正式模型、阈值、错误码、健康检查或防火墙。
- 令牌为至少 32 字符的独立随机 URL 安全值，和现有推理令牌分离。不要写入历史、脚本、日志、命令参数或浏览器。通过环境变量注入容器时，值可能保存在 Azure 宿主机的 Docker 容器元数据中；持有 Docker 或宿主机特权的用户可读取。不要分享进程环境、全量 `docker inspect` 输出或未脱敏网络取证。

## 先在本机完成无相机复核

从 `frontend/` 执行 `node tools/p2-d4-diagnostics/verify_d4_diagnostics.mjs`。脚本在两个临时回环端口启动 Python `--synthetic-fixture` 和 Node bridge；Windows 默认复用课程仓外 Python venv，也可设 `FACE_DIAG_PYTHON` 指向同样依赖的解释器。验收使用本机 Chrome、D.2 MediaPipe 0.10.35 CPU/WASM 和程序生成头像，Python 端是确定性假模型，不能验证真实 YuNet、SFace 或被动 PAD，不代表真机方向校准。CLI、自动化不启用 `--allow-camera`。

| 实测（2026-12-08） | 目录与命令 | 结果 |
| --- | --- | --- |
| 前端回归 | `frontend/`：`npm.cmd run test:unit` | 265 通过（既有 257 + 新增 8），0 失败、0 跳过，退出 0 |
| D.3 浏览器回归 | `frontend/`：`node tools/p2-d3-adaptive-capture/verify_prototype.mjs` | 8/8，20 张有序非镜像合成 JPEG，0 外联/相机/持久化，退出 0 |
| Python 离线 | `services/face-auth/`：仓外 venv 的 `python -B -m pytest -q -p no:cacheprovider tests/test_p2_d4_diagnostics.py`；同一解释器复跑 `tests tools/p2_b2_convert/test_legacy_audit.py tools/p2_c_runtime tools/p2_d_self_test` | 专项 36、全套 463 通过，0 失败、0 跳过，均退出 0；一条 Starlette TestClient 依赖弃用警告 |
| D.4 回环端到端 | `frontend/`：`node tools/p2-d4-diagnostics/verify_d4_diagnostics.mjs` | Chrome 158.0.8127.108，3/3 场景，52 个同源请求，0 外联/转发/浏览器令牌暴露/相机调用/持久化/页面异常；6 种不安全上游被拒，退出 0 |
| 生产产物隔离 | `frontend/`：`npm.cmd run build -- --outDir D:/CodexTemp/p2-d4-dist-check` | Vite 8.1.3，2,501 模块，退出 0；无 D.3/D.4 工具入口、`.task` 或 `.wasm` |

Chrome 的左转与右转流程各核对 6/6 张重新解码、重新推理、释放且字节与实际 multipart 一致的 JPEG。左转夹具五项 `PASS`；右转夹具顺序为 `PASS / FAIL / NOT_RUN / NOT_RUN / NOT_RUN`。独立断裂用例保留一帧后模拟单脸瞬移，`1 → 0` 清空，未上传且 Worker 已释放。该轮浏览器后台的 10 次连接试图被拒绝代理拦截，未转发。

## walker 个人 Windows 接入：P2-OPS.1

Windows 与 Azure `yixun-face-auth` 均须在已授权的同一 tailnet 中在线；Windows 保持 Clash Verge / Mihomo TUN 和现有代理设置，不选用 Tailscale Exit Node。默认连接 Azure 的 Tailscale IPv4 `100.105.79.96:22`，不依赖 MagicDNS。PowerShell 从仓库根执行（各 SSH 窗口独立初始化）：

```powershell
$diagUser = Read-Host 'Azure SSH 用户名'
$diagConnection = & .\scripts\windows\get-walker-azure-ssh.ps1 -UserName $diagUser
$diagSshExe = $diagConnection.Ssh
$diagSsh = $diagConnection.Options
$diagPeer = $diagConnection.Target
```

辅助脚本只读取本机身份文件路径及 `known_hosts` 中已验证的公网 IP 记录。它先核对唯一 Ed25519 指纹，再以 `HostKeyAlias=20.247.49.90` 将私网和公网都绑定到同一记录。实际 SSH/SCP 保持 `StrictHostKeyChecking=yes`，禁用其他 SSH 配置和自动更新主机密钥；不创建私网的 `known_hosts` 条目，也不执行 `ssh-keyscan`。指纹不符或记录缺失立即停止，交由运维复核。

- 连接诊断：运行 `tailscale status`、`tailscale ping --c=5 --until-direct=false 100.105.79.96`、`tailscale netcheck`，以及 `Find-NetRoute -RemoteIPAddress 100.105.79.96`；若 Tailscale 不在 PATH，使用已安装目录中的 `tailscale.exe`。期望私网 `/32` 路由走 Tailscale。`ping` 的 `via DERP(hkg)` 是中继，`via <IP>:<port>` 是直连；开连或 WLAN 重连后两者可能切换，不能仅凭 `netcheck` 推断 Azure 路径。首选短时复测私网 `22`，无需为中继修改 Clash 或放开整个 `100.64.0.0/10`。
- 若 tailnet 离线或私网 `22` 持续不可达，先核对两端在线与路由。只有确需回退且既有 Azure 公网 SSH 白名单仍适用时，才在每个相关窗口把辅助脚本调用改为 `-UserName $diagUser -PublicFallback`，显式选择 `20.247.49.90`；辅助脚本从不自动切换。主机指纹错误不是回退理由。运维接入切换不授予任何真人采集或传输权限；使用的实际路径必须已获本轮书面放行。
- 诊断仍只转发本机 `127.0.0.1:8879` 至 Azure `127.0.0.1:8879`；P2-C 单独使用 `127.0.0.1:18870` 至 Azure `127.0.0.1:8870`。不在 Tailscale 地址或公网监听推理端口。P2-OPS.1 已验证重连同一 WLAN 后无需改 NSG 即可恢复私网 SSH，且私网 `8870/8879` 未开放；VM 重启恢复留待下次正常 Azure 关机、开机周期验证，不为本轮专门重启。

## walker 个人 Windows 一键启停：P2-OPS.2

仅在**本轮锁版客户端资产真机使用、本人输入及实际传输路径已分别书面放行**后使用。一键入口只启动隔离诊断环境，不启动相机、不启动 VM 或正式推理容器。确认 VM 已在线，保留现有 Tailscale、Clash 和系统代理设置。可双击仓库根的入口，也可从任意目录按完整路径调用：

```powershell
& 'D:\学习用\大二下\小学期\start-face-workbench.bat' -NoPause
& 'D:\学习用\大二下\小学期\stop-face-workbench.bat' -NoPause
```

- 启动完成后打开本机回环页面 `http://127.0.0.1:8766/`；`-NoBrowser` 只核验服务，不打开页面。仅需公网运维回退且符合现有白名单时显式用 `-PublicFallback`，不存在自动回退。此开关不替代对实际真人传输路径的书面放行。
- 如误关页面，可再次执行启动入口（省略 `-NoBrowser`）。已有工作台版本匹配、健康且没有活跃试次或在途请求时，启动器只重开浏览器，复用原桥接、隧道和容器。如有试次在进行中，回原页面处理，或等试次结算后再重试；不要手动另开普通工作台地址来接管试次。若试次在打开新页的间隙开始，Bridge 会拒绝新页接管。
- 仓库外 `%LOCALAPPDATA%\yixun\face-workbench\config.json` 可覆盖非秘密设置：`sshUser`、`bridgePort`、`tunnelPort`、`remoteDiagPort`、`defaultSessionTtlMin`（5–720，默认 240）、`defaultMaxTrials`（1–500，默认 200）、`frozenDiagCommit`、`diagnosticRuleVersion`、`tailscaleExe`、`evidenceDir`。不填写密钥、令牌、目标主机或公网回退开关。若指定其他 `-ConfigPath` 或 `-StatePath`，停止时复用对应路径。版本字段可省略；保存时须使用下节给出的冻结提交与规则值。
- 启动器验证已锁定的客户端资产、固定 Ed25519 指纹、五份远端模型/清单及已验收镜像。四份源码从下节的冻结提交按原始 Git 字节导出，逐份核对 Git 对象与固定 SHA-256 后，才上传至本轮新的只读暂存目录。临时诊断容器只读挂载源码和模型，并经 `127.0.0.1:8879` SSH 转发。每次生成独立临时令牌，经 SSH 标准输入和本机 Bridge 子进程环境传递。
- 启停脚本不把令牌写入命令行、配置、运行态、历史证据或应用日志。远端容器启用 `--log-driver=none`、`--rm`，结束后核对容器已移除。这些措施限制令牌暴露范围，不承诺只驻留内存、无宿主侧副本或安全擦除。
- `runtime-state.json` 与 `runtime.lock` 用于记录和保护本轮资源归属。端口、容器或旧进程有冲突时先核对归属；不要手动删除状态文件，也不要按进程名批量终止。正常结束试次后先结束会话，再执行停止入口。停止会请求 Bridge 刷盘和清理临时模板，再关闭确认属于本轮的 SSH 隧道及远端容器，并复核本地端口、远端源码、模型与正式服务快照。只含源码的远端只读暂存目录和本地历史 JSONL 保留。
- 若停止时 SSH 不可达、资源净核不完整或 Bridge 关停回执未确认，状态记为 `RECOVERY_REQUIRED`。保留状态文件，恢复连接后重跑停止入口；若确认启用了显式公网运维回退，也可用停止入口的 `-PublicFallback`。若工作台显示远端完成状态未确认，即使健康检查返回 `UP`，也不能凭它继续试次或新开会话；用停止入口完成净核后再启动。
- 若 SCP 中途失败，重跑停止入口。只有确认当轮尚未请求启动容器、没有同名容器或监听，且残缺文件可核对为当轮冻结源码的字节前缀，才允许保留该隔离目录并解除恢复阻塞；新启动使用新目录。完整源码仍要逐文件核对 SHA-256。如果上传目录出现不明文件、容器归属不明，或容器启动结果不能核实，保留运行态和现场，由授权维护者使用严格 SSH 核实当轮目录、容器 ID/标签及端口归属，再重跑停止。不要手工清空目录、覆盖源码或停止归属不明的容器。

人工只读核查可用 `ls -la -- "$HOME/p2-d4-stage/run-<runId>"`、`docker container ls -a --filter 'name=^/yixun-face-auth-p2-d4-diag$'` 和 `ss -H -ltn 'sport = :8879'`（端口以状态文件为准）。如需比对容器标签，使用带 `--format` 的定向查询，不读取完整容器元数据。若本机缺少冻结源码对象，先恢复对状态文件所列 Git 提交的只读访问，再使用同一 `-StatePath` 重试停止；不要改状态文件来跳过检查。

本轮施工只做合成及模拟验证。实际 Azure 一键启停、独立容器净核和 VM 正常开关机周期恢复留待独立验收；首次现场验收保持摄像头关闭。下节手工流程继续用于预注册模式及分步核查。

## P2-F-R03 冻结源码与启动规则

阶段一已独立验收，冻结提交为 `98d8ae3b5cf9244079a7b19ad2fcb082f3c8e07f`。以下文件位于 `services/face-auth/tools/p2_d4_diagnostics/`，散列按 Git blob 原始 LF 字节计算。

| 文件 | Git blob | 字节数 | SHA-256 |
| --- | --- | ---: | --- |
| `__init__.py` | `4025ff20c79bb586e1f2c41d2cd42ab3d2490fce` | 77 | `3656ac260542ae029a6fcd6a40209aadf72b4cad3f5404ed2d3e6a12cd6411d5` |
| `diagnostic_evaluator.py` | `aa4991280f21e7fd3f1e7e8a6e67ac89f6b182e9` | 21671 | `66073cd82bffa181b2ec8b9f060a04cb41e23ae9064eadbf88c50520d9221bce` |
| `diag_server.py` | `2c4351c2844fb0dc0792e8e9a1756af061e11734` | 28530 | `3d6cde86463e0218c3e0fb9ba5c9c5cb2787e37cddf2c1047acee38e090cf56e` |
| `identity_matcher.py` | `6ca0bb239e6221b9be60984fc8b434e90c61263e` | 7005 | `039a3809709f99224143c63ba75bf357ffe7b8f306d81d99e8730ec3e5b339fa` |

- 阶段二的一键启动器只接受上述 `frozenDiagCommit` 和 `diagnosticRuleVersion: "p2-f-r03-pose-diagnostic-v1"`。它给本机 Bridge 与隔离诊断容器都显式传递 `--diagnostic-rule-version p2-f-r03-pose-diagnostic-v1`，核对 Bridge 配置、真实隔离健康与正式 R02 模型版本四元组后才打开页面。版本不一致不会自动切换规则；健康返回明确的上游规则冲突时立即回滚本次归属资源。若报 `WB_SOURCE_HASH_MISMATCH`，核对本机是否具有上述完整冻结提交和原始 blob，不要替换校验值或改用工作区源码。
- 遇到 `WB_DIAGNOSTIC_VERSION_CONFLICT`，若有旧运行或待恢复状态，先用 `stop-face-workbench.bat` 正常停服或恢复，核对已停止后再启动；原运行不会被当作新版复用。检查仓库外 `config.json`，删除过时的 `frozenDiagCommit` 或 `diagnosticRuleVersion` 覆盖项以使用默认值，或改为本节精确值。历史 `schemaVersion: 1` 运行态没有规则字段仍可读取，`STOPPED` 状态无需迁移；旧 `RUNNING` / `RECOVERY_REQUIRED` 继续按记录中的归属、旧容器命令和历史源码散列安全停止。不要删改 `runtime-state.json`。

- `p2-d4-strict-same-frame-v1` 为隔离诊断服务与 Bridge 的默认规则，且为 `PREREGISTERED` 唯一允许的规则。仅在 `EXPLORATORY` 中，可由维护者给 Python 和 Bridge 的启动命令同时追加 `--diagnostic-rule-version p2-f-r03-pose-diagnostic-v1`。Python 也接受 `FACE_DIAG_RULE_VERSION`；两处配置冲突或取值未知会拒绝启动。不能从浏览器或提交请求变更规则。
- 先在本机以 `--synthetic-fixture` 及不开放相机的 Bridge 核对规则，具体命令见 [工作台指南](p2-d4-test-console-guide.md) 的离线合成示例。健康检查与 B/C 分析回执的 `diagnosticRuleVersion` 必须和 Bridge 完全一致；缺失或冲突均属于不兼容，停止试次并核对版本，不按任一版本猜测处理，也不清除未确认的远端状态。四个模型及正式策略字段不变。
- B/C 使用回答已鉴权健康预检的同一条上游 HTTP 连接上传帧；连接已关闭或无法复用时，不另开连接补传。冻结的隔离诊断服务将 HTTP 空闲连接的 `timeout_keep_alive` 设为 10 秒，这不改变推理超时或门禁。维持既有 SSH TCP 转发，不在中间引入会分拆请求或强制断开持久连接的 HTTP 代理。新故障之后到达的旧健康响应不能解除恢复门禁。
- 在新版规则下，B1/B3/C1/C2 的合法阶段、方向分歧单列为姿态诊断警告。适用的后端门禁、脸数一致性、逐帧顺序和比较字段完整性仍是约束，模块 C 仍须走完整 R02 才可登记或核验。模块 A 校准、B2 三帧脸数对照、预注册顺序和硬停规则不变。只保留脱敏类别和次数，不保存图片、姿态角度或明文特征。

## 仅在获书面放行后：手动远端准备与本机隧道

在 Windows PowerShell 5.1，从本仓库根运行。先填写本轮书面批准的诊断源码完整提交 SHA；模块 C 的 `diag_server.py` 在启动时依赖同一提交的 `identity_matcher.py`。以下命令从单个冻结提交提取四份指定的源码，逐份核对原始 Git 文件对象，并输出提交与四行 SHA-256，供远端启动前及停机后核验。`ssh-keygen -F` 只查已存的固定记录；出现不一致或未知主机时停止。不上传临时 ZIP、模型、令牌或样本，不开放额外公网端口。

先在本窗口执行 P2-OPS.1 的 SSH 初始化，再运行下列命令。

```powershell
$diagCommit = '<填写本轮获准的完整小写提交 SHA>'
if ($diagCommit -cnotmatch '^[0-9a-f]{40}$') { throw 'Set the approved frozen diagnostic commit' }
$diagPackage = 'services/face-auth/tools/p2_d4_diagnostics'
$diagNames = @('__init__.py','diagnostic_evaluator.py','diag_server.py','identity_matcher.py')
$diagPaths = @($diagNames | ForEach-Object { "$diagPackage/$_" })
$diagLocal = Join-Path ([System.IO.Path]::GetTempPath()) ("p2-d4-source-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $diagLocal -ErrorAction Stop | Out-Null
$diagZip = Join-Path $diagLocal 'diagnostics.zip'
$diagExtract = Join-Path $diagLocal 'src'
git -c core.autocrlf=false -c core.eol=lf archive --format=zip --output $diagZip "$diagCommit^{commit}" -- @diagPaths
if ($LASTEXITCODE -ne 0) { throw 'Frozen source export failed' }
Expand-Archive -LiteralPath $diagZip -DestinationPath $diagExtract -ErrorAction Stop
$diagTools = @($diagPaths | ForEach-Object { Join-Path $diagExtract $_ })
$diagHashes = for ($i = 0; $i -lt $diagNames.Count; $i++) {
    $want = git rev-parse --verify "${diagCommit}:$($diagPaths[$i])"
    if ($LASTEXITCODE -ne 0) { throw "Missing Git file: $($diagPaths[$i])" }
    $got = git hash-object --no-filters -- $diagTools[$i]
    if ($LASTEXITCODE -ne 0 -or $got -cne $want) { throw "Source bytes differ: $($diagNames[$i])" }
    '{0} *{1}' -f (Get-FileHash -LiteralPath $diagTools[$i] -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant(), $diagNames[$i]
}
"Frozen diagnostic commit: $diagCommit"
$diagHashes
```

使用 P2-F-R03 冻结源码时，先将上述提交和四行 SHA-256 与本手册的冻结表逐项核对；不符停止。核对通过并获放行后，继续传输源码：

```powershell
& $diagSshExe @diagSsh $diagPeer 'mkdir -p "$HOME/p2-d4-stage/tools" && mkdir -m 0755 "$HOME/p2-d4-stage/tools/p2_d4_diagnostics"'
if ($LASTEXITCODE -ne 0) { throw 'Could not prepare tool-only stage' }
scp.exe @diagSsh @diagTools "${diagPeer}:p2-d4-stage/tools/p2_d4_diagnostics/"
if ($LASTEXITCODE -ne 0) { throw 'Tool transfer failed' }
& $diagSshExe @diagSsh $diagPeer
```

在经严格核验的 Linux SSH 会话中启动一次性容器。将下例 `SHA256` 之间的占位行替换为**本机从批准提交导出时输出的四行 SHA-256**，按原顺序粘贴。目录必须恰好包含四份常规源码文件，无符号链接、隐藏文件或其他额外内容；清单或散列不符立即停止。另核对 `models`、`manifest.json` 与已验收 P2-C 的散列，检查 `8879` 不在监听。示例暂存目录已存在时，改用新批准的只含源码目录并同步替换路径，不覆盖旧目录。用已就绪镜像而非拉取新镜像；容器采用 host 网络只是为了将进程直接绑定宿主 `127.0.0.1:8879`，禁止以 `0.0.0.0` 或 Docker 公网端口发布代替。不要启动正式 `yixun-face-auth-p2-c` 容器。

```bash
test "$(hostname)" = yixun-face-auth || exit 1
stage="$HOME/p2-d4-stage/tools/p2_d4_diagnostics"
diag_files=(__init__.py diagnostic_evaluator.py diag_server.py identity_matcher.py)
expected_diag_hashes=$(cat <<'SHA256'
<替换为本机输出的四行 SHA-256 与文件名>
SHA256
)
verify_diag_stage() (
  test -d "$stage" && test ! -L "$stage" && cd -- "$stage" || exit 1
  shopt -s dotglob nullglob
  entries=(*)
  test "${#entries[@]}" -eq "${#diag_files[@]}" || exit 1
  for name in "${diag_files[@]}"; do test -f "$name" && test ! -L "$name" || exit 1; done
  seen=$(sha256sum --binary -- "${diag_files[@]}") || exit 1
  test "$seen" = "$expected_diag_hashes"
)
verify_diag_stage || { printf 'Diagnostic source inventory or SHA-256 mismatch\n' >&2; exit 1; }
busy=$(ss -H -ltn 'sport = :8879') && test -z "$busy" || exit 1
sha256sum /opt/yixun/face-auth/models/{face_detection_yunet_2023mar.onnx,face_recognition_sface_2021dec.onnx,minifasnet_v1se.onnx,minifasnet_v2.onnx,manifest.json} || exit 1
```

与已验收 P2-C 的模型及清单散列逐项对照，一致后才在同一 SSH 会话继续。用 `0555`/`0444` 赋予容器内 UID 10001 只读访问权，源码和模型分别只读挂载；保留只读根、临时 `/tmp`、禁日志持久化和 Python `-B`。

```bash
chmod 0555 "$stage" || exit 1
(cd -- "$stage" && chmod 0444 -- "${diag_files[@]}") || exit 1
image=sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d
docker image inspect --format '{{.Id}}' "$image" || exit 1
read -r -s -p 'P2-D.4 temporary token: ' FACE_DIAG_TOKEN; printf '\n'
export FACE_DIAG_TOKEN
trap 'unset FACE_DIAG_TOKEN' EXIT
docker run --rm --pull=never --name yixun-face-auth-p2-d4-diag --network host \
  --read-only --cap-drop=ALL --security-opt=no-new-privileges:true --user=10001:10001 \
  --cpus=2 --memory=1536m --memory-swap=1536m --pids-limit=128 \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=32m --log-driver=none \
  -v "$stage:/srv/face-auth/tools/p2_d4_diagnostics:ro" \
  -v /opt/yixun/face-auth/models:/models:ro \
  -e FACE_DIAG_TOKEN -e FACE_DIAG_ALLOW_ISOLATED_MODELS=1 \
  -e FACE_DIAG_MODEL_DIR=/models -e FACE_DIAG_MANIFEST_PATH=/models/manifest.json \
  "$image" python -B -m tools.p2_d4_diagnostics.diag_server --host 127.0.0.1 --port 8879
unset FACE_DIAG_TOKEN
```

保持诊断进程前台运行，在第二个已用上述指纹步骤校验的本机 PowerShell 窗口建立独立隧道。核查本地 8879 仅由这条 SSH 进程在 `127.0.0.1` 监听，不使用 `-g`。远端 `ss` 只能发现诊断监听 `127.0.0.1:8879`；其他服务不得因此改变。

```powershell
& $diagSshExe @diagSsh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8879:127.0.0.1:8879 $diagPeer
```

在第三个本机 PowerShell 窗口，从项目根启动 bridge。令牌在本机桥接进程存活时留在环境与进程内存；退出后取消该环境变量，不承诺擦除运行时不可变字符串的底层副本。

```powershell
$diagSecret = Read-Host '本次 P2-D.4 临时令牌' -AsSecureString
$env:FACE_DIAG_TOKEN = ([pscredential]::new('p2-d4', $diagSecret)).GetNetworkCredential().Password
try { node frontend/tools/p2-d4-diagnostics/diag-bridge-server.mjs --port 8766 --allow-camera --upstream http://127.0.0.1:8879 }
finally { Remove-Item Env:FACE_DIAG_TOKEN -ErrorAction SilentlyContinue; $diagSecret.Dispose() }
```

访问 `http://127.0.0.1:8766/`。先确认空间内只有获准本人，再勾选已书面放行并手动点击「开启真实摄像头」，允许浏览器一次性权限。桥接须验证上游为 `ISOLATED_MODELS`，且记下本组采集开始并锁定后，页面才会启动真实帧源；`--allow-camera` 只打开技术权限，不是书面准入。按取景提示正视、向自身指定侧轻转、回正；完成即停轨道。确认前可以取消；真机轮次取消或中断后不允许重拍。

## 同帧记录与结束条件

采集 Worker 在完成取样时关闭。提交时，使用同一锁版实现的新 Worker，将每张**已经编码且将要上传的同一个非镜像 Blob**重新解码并逐张推理，随后关闭 ImageBitmap 和 Worker。客户端 `frameIndex`、尺寸、字节数、脸数、框、原始姿态、质量码和阶段只在本页临时显示并随同次请求送达。Python 独立进程核对行序、实际尺寸与字节数并基于上传 JPEG 评估门禁，只回传状态、类别、序号及汇总，没有原图、关键点或 128 维向量。

| 轮次匿名编号 | 物理动作 | 左右/阶段/脸数对照 | quality / directionAndAction / continuity / passivePad / alignmentAndEmbedding | 结论或硬停 |
| --- | --- | --- | --- | --- |
| （空白） | 正脸 → `TURN_LEFT` → 回正 | （只记一致计数与类别） | （`PASS` / `FAIL` / `NOT_RUN`） | （空白） |
| （空白） | 正脸 → `TURN_RIGHT` → 回正 | （只记一致计数与类别） | （`PASS` / `FAIL` / `NOT_RUN`） | （空白） |

采集前另行冻结允许次数、动作顺序及硬停规则。若方向、质量、脸数、尺寸或阶段不一致，记录类别并按预注册规则停止，不修改生产阈值、不反复试到通过。早停后的 `NOT_RUN` 不能当作失败，`LIVENESS_FAILED` 不能直接归因给 yaw 映射或 PAD。MediaPipe 矩阵角和 YuNet 几何代理量也不能直接比较为相同角度。只保存经授权的脱敏汇总，不保存页面逐帧坐标、姿态向量、图像或 HAR。连续性框跟踪是采集体验和换脸风险提示，不能验证同一身份。

1. 点击「取消 / 清除」，关页，核对相机指示灯熄灭，撤销本次站点相机权限；不要保存页面、截图或网络记录。若关闭期间已有请求在途，取消浏览器等待不等于远端操作回滚，须先确认远端进程退出。
2. 停 bridge 并确认本机 `8766` 无监听；`Ctrl+C` 终止该 SSH 转发，核对 `Get-NetTCPConnection -State Listen -LocalPort 8766,8879 -ErrorAction SilentlyContinue` 无输出（测试启动前应已确认这两端口未被其他进程占用）。退出令牌环境所在终端。
3. 停远端**独立**诊断容器；若前台未响应，从另一条严格 SSH 会话执行 `docker stop yixun-face-auth-p2-d4-diag`（`--rm` 只清理该临时容器）。在停止前可只读核对 `docker diff` 无受写文件，`docker exec ... find /tmp -type f` 无文件；已禁容器日志持久化，不转储内存。停后核对 `docker ps -a --filter name=^/yixun-face-auth-p2-d4-diag$` 无记录、`ss -H -ltn 'sport = :8879'` 无输出；再次运行 `verify_diag_stage`，确认目录仍只含原四份源码，SHA-256 逐份不变，无样本、缓存或诊断落盘数据。另核对模型及清单 SHA-256 与启动前一致，正式服务状态未变。再次启动时为当轮冻结提交重新导出并使用新的源码暂存目录。
4. 净核时只保存监听/轨道/文件是否释放等脱敏结果，发现任何临时数据或残留先隔离、记录并按书面销毁规程处理。不要清理用途不明的文件；是否停止 Azure VM 由单独授权决定。

## 后续校准轮：非镜像方向与本地脱敏回执

上一轮报告实际进行了三组，超过预注册两组上限；第三组排除，旧页关闭后没有可恢复的逐组回执，首轮不判定通过。本版用于独立的新一轮，原记录不覆盖，不为旧轮补跑。须先确认新一轮仍在既有本人及香港受控传输的专项准入范围内。

- 页面不镜像。动作始终按操作者自己的肩侧：自己的左转在未镜像取景中表现为鼻尖往画面右侧，右转相反。仅诊断工具把 MediaPipe 的 yaw 转换为图像横轴向右为正的约定，与 YuNet 对照；不会翻转视频或上传 JPEG，也不修改生产方向符号或阈值。合成验证仅校对这一方向约定，不能证明每个真实相机都未被驱动镜像。实际方向与提示不符时立即按停止键；不要反做或补拍。
- 开启相机模式的 Bridge 固定左转后右转，每组恰好六帧；仅当左组五项门禁通过且六帧的脸数、阶段、方向比较全部相符时开放右组。任一失败、缺少比较或不相符即停。真机轮次绑定首次接入的页面；即使停止通知未送达，采集锁也不会释放，页面重载或换页后 Bridge 会终止原轮次。页面本地硬停后忽略晚到的配置。第三组和错序一律拒绝。新启动 Bridge 代表另行冻结的新一轮，不能用来规避次数限制。
- 本机 Bridge 在 `%LOCALAPPDATA%\yixun\p2-d4-evidence\` 每轮写一个新 JSONL，页面显示文件名。首次提交前记开始事件，返回或中断后记脱敏总结。回执包括运行规范与版本、UTC 时间、组序与动作、HTTP 状态与错误类别、诊断往返耗时（不含采集）、帧数、各门禁状态、阶段/方向/脸数一致项计数及停止原因。只写白名单汇总，不写图像、向量、逐帧坐标、姿态数值、原始响应、令牌、IP 或账号信息；挂断若只留下开始事件，应标结果未确认。未生成可写本机回执时不得启动；提交开始事件写失败也不得转发。运行时证据默认留在本机仓库外，不自动同步云盘；仅在 walker 明确授权远端审查且逐项确认内容已经脱敏后，可发布该轮的审核副本。保留、查阅和销毁按本轮书面准入执行。见 [v2–v3 审查说明](p2-d4-calibration-review.md)。
- v2 真人复测回执原样保留：左转 6 帧通过且同帧对照全一致，右转没有提交，轮次停在 `DIRECTION_CONTRADICTION`。旧代码对自动与手动停止共用该值，无法事后归因。本地 v3 候选区分 `CLIENT_AUTO_DIRECTION_CONTRADICTION` 与 `OPERATOR_DIRECTION_MISMATCH`，补记停止来源、阶段和预期动作；这些字段只描述软件触发点或操作者选择，不对真人方向作独立判定。小 g 独立复核结论为 v2 `PARTIAL_COMPLETE`（左转 `PASS`、右转 `NOT_RUN`，归档 SHA-256 一致），v3 `CONDITIONAL_PASS`。本次采集锁修订新增 `CAPTURE_STARTED`，只说明 Bridge 已锁定本组，不代表已收到帧；`TRIAL_STARTED` 仍表示收到合法提交。`BRIDGE_INTERRUPTED` 是 Bridge 观察到页面更换或连接中断，不是方向判定。v3 尚无真人实测，正式 CP 维持 `12/28 PASS`。
- **开发测试工作台扩展说明**：在完整保留上述 `PREREGISTERED` 正式预注册验收模式（默认）的前提下，本地工具已扩展支持 `EXPLORATORY` 自由调试模式与四模块工作台框架，详见 [人脸认证开发测试工作台启动与操作指南](p2-d4-test-console-guide.md)。两种模式在 CLI 参数、spec、试次生命周期与 `%LOCALAPPDATA%\yixun\p2-d4-evidence\` 落盘目录上严格隔离。
