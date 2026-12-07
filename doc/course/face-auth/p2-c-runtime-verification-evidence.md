# P2-C 云端推理运行与合成验证证据

> 执行日期：2026-12-07（北京时间）。施工基线：`personal/walker/face-auth/p2-c-runtime` @ `e840ecf3ad5c9387effac0aa8285a326994d481a`。此前四模型转换与 gem 复核落位见 [P2-B.2 证据](p2-b2-conversion-evidence.md)。

## 主机、资产与镜像

严格 SSH：先以 `ssh-keygen -F` 选定 Ed25519 记录并核对指纹 `SHA256:Ap0EyLD8gSqbjC6f/bBFvLrOSzG4L1+VMMnK5YvR978`，再使用固定身份文件、`IdentitiesOnly=yes`、`StrictHostKeyChecking=yes` 与 `HostKeyAlgorithms=ssh-ed25519`。预检退出 0。主机 `yixun-face-auth`（Ubuntu 24.04.5 LTS、Linux `7.0.0-1020-azure`、AMD EPYC 7763；2 vCPU、AVX2/FMA）。Docker 29.10.1（overlayfs、cgroup v2），Compose v5.8.1。预检 `MemTotal=3949032 KiB`、`MemAvailable=3284476 KiB`、Swap=0、盘可用 `19930161152 B`；未改 SKU、NSG 或公网端口。

| `/opt/yixun/face-auth/models/` 文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `face_detection_yunet_2023mar.onnx` | 232589 | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |
| `face_recognition_sface_2021dec.onnx` | 38696353 | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` |
| `minifasnet_v1se.onnx` | 1742705 | `6be38f400148acbdcab7dd8f0bea0896f109421104b1c8cb50b4afd4d01397e5` |
| `minifasnet_v2.onnx` | 1743537 | `be6bcfaf3761382444f15cde7a8291692be51d63a24f85c0d02ee27857bde7fe` |
| 云端 `manifest.json` | 1708 | `02c5d967ad778bff03448a83fe688c8bfaed19527ef1a31dbfb9c93ac94335d5` |

目录 root:root/0755，五个文件均为常规文件、root:root/0644。重新核验四 ONNX 字节数与散列，不重下、不重转。云端 `sudo -n python3 -B prepare_host.py manifest` 从冻结模板派生清单，退出 0。版本分别为 `r02-bundle-v1`、`r02-policy-v1`、`r02-bgr112-sface-minifas80-v1`；随机测试令牌由 `prepare_host.py token` 在云端独占创建、0600，不输出值。冻结模板未改。

| 构建或配置 | 值 |
| --- | --- |
| 基础镜像 | `docker.io/library/python@sha256:807598ca5fc229ee3c3df79960185d05138befcd43ebc337d0a0ac3d19612285` |
| 正式镜像 ID | `sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d` |
| `Dockerfile.runtime` SHA-256 | `ed2b26acc44e79fcede934698d4809d5538a30929c3233bee57a4f95187edf3f` |
| `docker-compose.yml` SHA-256 | `d50bda3c3317bf3356c2849dbdb712f130db25d278f6385c5e58c03a87f269b4` |
| 生产依赖锁 LF SHA-256 | `a72a4fde93708381371f67c488b9fc64a8b9889aaa8ebda303721a2aed611f99` |

构建输入预检第一次退出 1：Windows 签出的依赖锁（CRLF，`5def56e7778fd7f9ebd669fbcb47553948aee403332b952294704b691c570135`）与冻结的 Linux 文件字节不等。确认只差行尾，留存 CRLF 副本后使用 P2-B.2 原始 LF 锁，再核验 10 个原应用源与 21 个原 wheel，退出 0。`docker build --pull=false --platform linux/amd64 --network=none -f Dockerfile.runtime -t yixun-face-auth:p2-c .` 在隔离构建上下文中退出 0。独立 `pip --python /opt/venv/bin/python check` 退出 0。首次镜像审计退出 1：从 `/audit` 直接执行脚本时没有应用导入路径；同一不可变镜像下补 `PYTHONPATH=/srv/face-auth` 复核退出 0，并保留首次记录。未更换镜像或依赖。

审计为 21/21 唯一精确锁定包，CPython 3.11.18、NumPy 2.2.6、OpenCV 4.13.0（wheel 4.13.0.92）、ORT 1.32.0，加原生库与 `app.main` 导入。无 PyTorch、ONNX 工具包、GPU 依赖或镜像内模型二进制。ORT 的可用 provider 列表含 `AzureExecutionProvider` 和 CPU；应用显式为四个模型会话创建并检查恰为 `[CPUExecutionProvider]`，否则不会进入 `READY`；没有使用 Azure provider。

Compose `config --quiet`、`up -d --no-build`（固定镜像 ID）与授权就绪探针均退出 0。仅云端 `127.0.0.1:8870` 映射；UID/GID 10001、Uvicorn 单 worker、禁 access log、2 vCPU/1536 MiB/无额外 swap/PID 128，模型/根文件系统只读，`/tmp` 为 32 MiB 的受限 tmpfs。部署复现与 SSH 转发命令见 [部署 README](../../../services/face-auth/deploy/p2-c/README.md)。一次本地 `127.0.0.1:18870` 隧道收到无令牌 `/health` 的 401；退出后套接字复查超时（脚本退出 1），随后用 `Get-NetTCPConnection -State Listen -LocalPort 18870` 确认无监听，退出 0。持令牌探针只在云端执行。

## 正式服务协议实测

`python3 -B tools/http_checks.py --port 8870 --token-file <云端 0600 文件>` 退出 0。实测直连正式回环容器，不是离线 mock。

| 检查 | 结果 |
| --- | --- |
| `/health`、`/ready` | 正确鉴权分别 `200 UP`、`200 READY`；缺失、错误、重复令牌在三个私有端点均 401 |
| 文档路由 | `/docs`、`/openapi.json`、`/redoc` 均 404 |
| multipart 帧数和元字段顺序 | 3–8 帧、字段前置/后置/交错均进入真实检测并 `422 NO_FACE`；2/9 帧、缺少/重复/未知元字段、无文件名、错误 MIME 均 400 |
| 字节和 JPEG 边界 | 204800 B 合法 JPEG 与 640×480 合法，均 `422 NO_FACE`；204801 B 与总请求超过 3145728 B 均 413；641×480、640×481、损坏或非 JPEG 均 400 |
| 版本与关联 | policy、bundle、preprocess 各自失配均 `409 VERSION_MISMATCH`，回显请求 ID；纯合成无脸由真实 YuNet 拒绝 `422 NO_FACE`，回显请求 ID |
| 超额并发 | 两个并发许可均占用可观察，额外请求 `503 SERVICE_NOT_READY`（`srv-*`），释放后两并发均恢复 |

`logs/http-checks.json` SHA-256：`c54dc0fc38a607a5aa2532440b1d1674961c8f377c86ef5338b19333c2ab6ea5`。

## 故障、超时与连接取消

`python3 -B tools/fault_checks.py --image <正式镜像 ID> --models /opt/yixun/face-auth/models --token-file <云端 0600 文件> --scratch <独立测试目录>`。临时容器使用随机宿主回环端口与独立副本，正式模型挂载、镜像与 `4500 ms` 分析预算不变。

| 故障 | `/health` / `/ready` / `/analyze` | 容器内部分类 |
| --- | --- | --- |
| 未配置清单 | 200 UP / 503 NOT_READY / 503 | `FACE_ASSET_MANIFEST_NOT_CONFIGURED` |
| 缺模型 | 同上 | `MODEL_MISSING` |
| 错 SHA-256 | 同上 | `MODEL_HASH_MISMATCH` |
| 错字节数 | 同上 | `MODEL_SIZE_MISMATCH` |
| 模型符号链接 | 同上 | `MODEL_PATH_INVALID` |
| 清单版本失配 | 同上 | `VERSION_MISMATCH` |

上述失败响应不含路径、散列或内部细节。超时实验在未改动的正式镜像上，用独立容器 CPU 配额 `0.04`、合法预算 `500 ms` 和仅该容器开启的 `face_auth` INFO 日志。两个分析请求均返回 `503 SERVICE_NOT_READY` 并回显请求 ID，往返约 `697.33`、`796.91 ms`（CPU 限额下往返时间含调度，不等于内部预算）；记录两个 `FACE_ANALYSIS_TIMEOUT`。响应结束后额外请求仍被 `srv-*` 拒绝；约 `11602.44 ms` 后观察到首个可用许可，随后证实两个许可均归还。

中途断开两次未完成上传后，首个许可约 `1.85 ms` 后可用，两个许可均恢复。另一独立容器先完成两个请求上传，观察到至少新增两个工作线程且第三请求被拒，再断开原来的两条 TCP；约 `14300.38 ms` 后首个许可可用，随后两个许可均恢复。故障时间仅是极低 CPU 配额下的观测，不是正式容器延迟。

故障首次运行退出 1，六种启动失败、超时与上传中断已通过，工作线程阶段的观察命令 `docker top -Lo tid` 因 Docker 要求 PID 列失败；保留初次回执 `logs/fault-checks.json`（`6746a88e0f1a16132999f657077ecb5518daff074f0bef0cc1d4299dbb7dd4db`）。工具改为 `docker top -Lo pid,tid`，同一部署与全套故障复跑退出 0，最终回执 `logs/fault-checks-pid-tid.json`（`8d053b5364f74779d3dd38c05e8374ae0c0d36dd6b77f071f3f2f971c8e6a9ee`）。结束核验故障容器 0，正式模型文件与清单散列不变。

## 预注册合成性能

云端执行前冻结 [perf_spec.json](../../../services/face-auth/tools/p2_c_runtime/perf_spec.json)，SHA-256 `d888e3f8a8b1f0061ba63ff6f83c34ce3b5ce6aa2cafe95d5de7f213609e3e51`。`python3 -B tools/perf_http.py --spec-sha256 <上列散列> --image <正式镜像 ID> --container yixun-face-auth-p2-c --models /opt/yixun/face-auth/models --token-file <云端 0600 文件> --output <新证据目录>` 全阶段退出 0。采用 nearest-rank，单位 ms。独立冷启动使用新进程和容器，未清理宿主页缓存；两项各 n=3，无超时。

| 冷启动口径 | n | P50 | P95 | max |
| --- | ---: | ---: | ---: | ---: |
| Docker 启动至首次授权 READY（50 ms 轮询） | 3 | 1621.19 | 1625.53 | 1625.53 |
| 新容器内四资产校验、加载及适配器初始化（Python 模块已导入） | 3 | 316.30 | 329.97 | 329.97 |

### 单模型 CPU 微基准

隔离容器资源限额同正式部署，CPU provider，ORT 2/1 线程，单独预热 4 次后计 24 次。单路 MiniFASNet 探测只计已预处理张量的推理，双路含真实预处理、两次推理、Softmax 和融合。零输出验证失败。

| 运算 | n | P50 | P95 | max |
| --- | ---: | ---: | ---: | ---: |
| `minifasnet_dual_fusion` | 24 | 11.78 | 20.61 | 23.08 |
| `minifasnet_v1se` | 24 | 3.35 | 3.38 | 3.41 |
| `minifasnet_v2` | 24 | 3.28 | 10.04 | 12.46 |
| `sface_112x112_l2` | 24 | 22.58 | 35.97 | 38.80 |
| `yunet_320x240` | 24 | 4.31 | 7.42 | 8.21 |
| `yunet_640x480` | 24 | 14.58 | 25.88 | 28.33 |

### 正式 HTTP 容器：真实 `NO_FACE` 拒绝

纯合成无脸 JPEG，每格预热 4 次后计 24 次，回环新连接。下表延迟只计 `422 NO_FACE`；超额时的 `503` 单列，避免将更快的限流拒绝混入检测延迟。没有人脸匹配或认证成功路径。

| 帧数 / 尺寸 | 并发 | `NO_FACE` n | P50 | P95 | max | 过载 503 n | 503 P50 / P95 / max | 超时 / 意外 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| 3 / 320×240 | 1 | 24 | 14.93 | 15.15 | 15.26 | 0 | — / — / — | 0 / 0 |
| 3 / 320×240 | 2 | 24 | 25.87 | 30.36 | 30.41 | 0 | — / — / — | 0 / 0 |
| 3 / 320×240 | 4 | 12 | 28.23 | 32.73 | 32.73 | 12 | 4.11 / 5.41 / 5.41 | 0 / 0 |
| 3 / 640×480 | 1 | 24 | 47.14 | 48.38 | 48.55 | 0 | — / — / — | 0 / 0 |
| 3 / 640×480 | 2 | 24 | 83.65 | 96.56 | 97.04 | 0 | — / — / — | 0 / 0 |
| 3 / 640×480 | 4 | 12 | 83.58 | 97.90 | 97.90 | 12 | 3.50 / 6.31 / 6.31 | 0 / 0 |
| 8 / 640×480 | 1 | 24 | 122.09 | 126.13 | 126.23 | 0 | — / — / — | 0 / 0 |
| 8 / 640×480 | 2 | 24 | 236.67 | 252.67 | 253.09 | 0 | — / — / — | 0 / 0 |
| 8 / 640×480 | 4 | 12 | 242.44 | 286.38 | 286.38 | 12 | 4.64 / 6.48 / 6.48 | 0 / 0 |

持续负载：8 帧 × 640×480、并发 2，发起窗口 60 s，计入排空 60.21 s。完成 479 个，全部 `422 NO_FACE`；P50/P95/max 为 247.93 / 327.86 / 372.58 ms，7.96 次/s。过载、超时、网络或其他意外均 0，错误率 0；恢复探测 2/2 通过，仍 READY。

### 资源与停止条件

以下是 1 s 间隔采样，不能视为采样间实际峰值；冷启动样本极短。CPU 以单逻辑 CPU 为 100%，RSS 是容器主进程，CPU steal 来自 `/proc/stat`。Guest `/proc` 不提供 Azure CPU credits，未读出。零采样越线、零 OOM。

| 阶段 | 采样数 | CPU 峰值 % | cgroup 峰值 B | RSS 峰值 KiB | 宿主可用最低 KiB | 盘可用最低 B | steal 峰值 % | OOM |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 冷启动 READY（3 个容器） | 6 | 134.55 | 159637504 | 209620 | 2868420 | 18643509248 | 0.00 | 0 |
| 冷启动四模型加载（3 个容器） | 6 | 134.28 | 161931264 | 212288 | 2871096 | 18643492864 | 0.00 | 0 |
| 微基准 | 4 | 181.29 | 260833280 | 312408 | 2781032 | 18643476480 | 0.00 | 0 |
| HTTP 矩阵 | 14 | 197.62 | 380571648 | 388504 | 2923984 | 18643533824 | 0.00 | 0 |
| 持续负载 | 61 | 198.64 | 510509056 | 514780 | 2789912 | 18643496960 | 0.00 | 0 |

## 收尾、归档与证据判断

`python3 -B tools/check_runtime.py` 退出 0。正式容器仍运行、`UP` 与 `READY`；零临时容器，非回环仅 TCP/22。`docker diff` 空，正式容器 `/tmp` 0 项；在云端进程内核验六行正式日志，未见令牌、access log、图像或向量标记、内部 traceback；未输出或复制原始日志。正式代码、Java 开关和所有受保护配置未改，未执行 Git 写操作。

脱敏回执和 CSV 位于云端 `/opt/yixun/face-auth/evidence/p2-c/`，目录 0750，42 个 JSON/CSV 文件均 0440；校验索引 `sha256-index.json` SHA-256 `ac295588a0eb4e1ca38c5a41cf19c3c850cd52550b1042da4eaf600204b84d01`。`perf-receipt.json` SHA-256 `23775a47ce7a58259cbebc31f6343f538bd481f3134916f5a8cf19bf2ce1fa33`；`runtime-final.json` SHA-256 `748ef6b2751dbe86313dbfa2d4e6a86f64218766f31f566406a61749f991a5a7`。首次镜像审计和故障测试失败回执保留。归档不含令牌、样本、权重、运行清单或私钥。

本地仓库外 venv `python -B -m pytest -q -p no:cacheprovider tests tools/p2_b2_convert/test_legacy_audit.py tools/p2_c_runtime`（`services/face-auth`）退出 0，268 通过（原 258 + 新 10，既有弃用提示 1 条）。新增 Python/JSON 静态检查、相对链接、敏感文件扫描、Git 状态与未修改受保护文件散列校验均通过。

**CP-10**：建议 gem 独立复核固定四资产、许可范围、离线镜像、CPU 启动和失败关闭证据后，按此封闭课程用途确认通过。**CP-13**：建议采信本轮已通过的隔离目标主机私有 HTTP 协议、线程许可生命周期和单服务不落盘证据；正式进程强制崩溃后的恢复未实测，留待独立复核决定是否补测。Java/Nginx 和业务链路也未验证。微基准、真实模型 `NO_FACE` 拒绝、受控故障和完整人脸认证是四种不同证据；真人完整成功路径、PoC-01/02、真人识别与 PAD 准确度仍 `BLOCKED`，G1 不放行。

## gem 独立复核结论（2026-12-07）

- **本地复核（退出 0）**：核验分支 `personal/walker/face-auth/p2-c-runtime` 基线 `e840ecf3ad5c9387effac0aa8285a326994d481a`；确认 18 项白名单新增/修改文件零隐藏忽略项、零业务/模板/依赖改动、零令牌或模型二进制；复跑仓外 venv `pytest` 268 passed / 0 failed；`p2-b2-conversion-evidence.md` 仅新增首部最终状态摘要，§1–§9 历史原文逐字保留。
- **云端 SSH 实时独立复测（退出 0）**：核验 `docker ps -a` 仅运行 `yixun-face-auth-p2-c`（`sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d`），非回环仅监听 TCP/22，回环仅 `127.0.0.1:8870`；`docker inspect` 确认全部隔离限额（`10001:10001`、`ReadonlyRootfs=true`、`CapDrop=["ALL"]`、`no-new-privileges:true`、`2 CPU`、`1536 MiB` 无额外 Swap、`PidsLimit=128`、`/tmp` 32m tmpfs、`/models` 只读挂载）；`/opt/yixun/face-auth/models/` 5 文件均为 `0644 root:root` 且 SHA-256 与版本绑定精确匹配；独立发起活体探针与实时合成请求确认未鉴权 401、`/docs` 与 `/openapi.json` 404、鉴权 `/health` 200 `UP`、`/ready` 200 `READY`、3 帧合成 JPEG `422 NO_FACE` 回显 `requestId`、错误 `policyVersion` `409 VERSION_MISMATCH` 回显 `requestId`；探针后复核 `docker diff` 0 行、`/tmp` 0 文件、容器日志仅 6 行无令牌/access log/请求体；核验 `/opt/yixun/face-auth/evidence/p2-c/` 42 份 `0440` 文件与 `sha256-index.json` 41/41 `BAD=0` 且零令牌泄露，`/opt/yixun/face-auth/evidence/p2-b2/` 未受影响。
- **检查点口径建议（待小 g 远端终审确认）**：建议 `CP-10` 经小 g 终审确认后按非商业封闭课程轨道一口径转 `PASS`（E2）；`CP-13` 本轮已补齐单服务隔离 E2 证据，但尚缺 Java 真实 HTTP 联调与正式进程强制崩溃恢复实测，暂维持 `BLOCKED`；`CP-11`/`CP-12`、真人完整成功路径与 `G1` 维持 `BLOCKED`。在获小 g 终审前正式进度账本仍保守记为 `10/28 PASS`。
