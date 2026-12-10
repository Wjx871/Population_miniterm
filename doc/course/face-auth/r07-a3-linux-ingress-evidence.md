# R07-A3：Linux 容器 HTTPS 入口补充验收

施工分支：`personal/walker/face-auth/r07-a3-linux-ingress`。冻结 A2 基线：`6a503fe986bd12e02b1434363ec0dfd39a35a237`。**A3.1 是离线准备（E0）；A3.2 是另行放行的 Azure Linux 容器合成验证，当前 `NOT_RUN / PENDING_WALKER_AUTHORIZATION`。** 下文的 Linux 行为均为拟验条件；资产元数据及既有只读盘点不记作运行通过。

[A1/A2 原证据](r07-a-https-ingress-evidence.md)保持原样。A1 的 Windows 合成代理矩阵及真实 Spring/H2 业务回归为 E0/E1；A2 为 Windows Nginx → 真实 Java/独立 MySQL → Azure 正式 Python 的 E2 无脸合成输入串联。A3.2 覆盖另一条路径：Linux Nginx → 合成 HTTP 上游。三者可以交叉佐证，但不能拼称 Linux Nginx → 真实 Spring → 正式 FastAPI 的端到端实测。

## 1. 固定资产、隔离拓扑和宿主准入

| 项目 | 约束 |
| --- | --- |
| Nginx | `docker.io/library/nginx@sha256:0616b208d25086f7a903e993626c56193787307fec4423bf7d3ce77194d2b1c5`，`linux/amd64` 子清单，版本 `1.30.8`；其多架构索引为 `sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3`。盘点时 `stable-alpine` 已漂移至 `1.30.9`，运行只用固定 digest。仅在获准的 A3.2 按 pin 补拉缺失 Nginx 镜像，留存该镜像。 |
| 合成上游和事件观察器 | 复用目标已缓存的 `docker.io/library/python@sha256:807598ca5fc229ee3c3df79960185d05138befcd43ebc337d0a0ac3d19612285`，`linux/amd64`；缺失即阻塞，须另行确认。使用 Python 标准库与 Linux inotify；不在 VM 安装 Node、`inotifywait` 或其它依赖，不用既有推理镜像做替身。 |
| HTTPS 与网络 | 本机 Node 严格 HTTPS 客户端 → 本机 OS 分配的 SSH 回环端口 → Azure `127.0.0.1:18443` → Nginx 容器内 `0.0.0.0:8443` → 本轮专用 Docker 网络上的合成主上游（双上游时另有备用）。没有上游端口映射。SSH 使用 [既有 helper](../../../scripts/windows/get-walker-azure-ssh.ps1)、Tailscale、固定 Ed25519 指纹和 `StrictHostKeyChecking=yes`，无公网回退；不改防火墙或 SSH 配置。 |
| 信任材料 | 仓外 OpenSSL 签发有效期 2 天的临时根 CA、有效期 1 天且 SAN 为 `localhost`/`127.0.0.1` 的叶证书，并准备另一临时根及由本轮根签发的已过期叶证书。客户端只显式信任指定测试根，严格校验链、主机名和有效期，以不匹配的主机名、另一临时根和过期叶证书作三个独立负例。不导入系统根证书；远端只暂存当次服务端所需的证书和密钥。 |
| 运行身份 | 各容器以获准 Azure 用户的非 root UID/GID 启动；只读根文件系统、丢弃全部 capabilities、`no-new-privileges`、不特权、不挂 Docker socket。Nginx 用显式配置启动，单上游及阳性对照用 1 个 worker，双上游及并发用 2 个；在容器中核对实际 master/worker 数。 |
| 文件与日志 | `/etc/r07a3/nginx.conf`、`/etc/r07a3/tls/server.{crt,key}` 和合成脚本只读挂载。Nginx 运行 PID 在 `/run/r07a3/runtime`（4 MiB 匿名 tmpfs），access/error 日志在 `/run/r07a3/logs`（8 MiB 匿名 tmpfs），五个 Nginx 临时目录在 `/run/r07a3/temp` 下（16 MiB 命名 tmpfs）。挂载约束为 UID/GID 与运行者相同、`0700`、`noexec,nosuid,nodev`。观察器无 Docker 网络，`/watch` 只读共享临时卷，以容器内 Unix socket 受控查询，持续记录 inotify 事件、路径类别和容量变化。 |
| 资源归属 | VM 暂存限于 `/tmp/yixun-r07a3-<runId>`，权限 `0700`；[远端运行器](../../../scripts/ops/r07a/linux-remote-agent.py)在本轮专有锁下，以目录属主、清单 nonce、标签和对象 ID 验证归属。本轮独占 Docker 资源带 `com.yixun.r07a3.managed=true` 与 `com.yixun.r07a3.run=<runId>`。本地仓外根 `D:\tmp\yixun-r07-nginx` 下的当轮独立目录存证书和脱敏回执。固定端口、同名对象、前次残留或归属不明时停止。 |

指挥侧于 2026-12-10 的只读盘点（A3.1 没有再访问 Azure）：Ubuntu 24.04.5 LTS、Linux `7.0.0-1020-azure`、`x86_64`、2 vCPU；内存总计 `4,043,800,576 B`，可用 `3,444,510,720 B`，交换 `0 B`；根分区 `30G`、可用 `18G`。Docker `29.10.1`，`overlayfs` / containerd snapshotter、cgroup v2 / `systemd`，`json-file`（`max-size=10m`、`max-file=3`、压缩），已开启 live-restore。盘点时只有既有 `yixun-face-auth-p2-c`，为 `exited`；没有 `node` 或 `inotifywait`。这些数值会变化，A3.2 须在创建资源前重验身份、资源、端口、网络、镜像和正式容器状态。

| 角色 | CPU quota | 内存上限 | PID 上限 |
| --- | ---: | ---: | ---: |
| Nginx | 1 | 256 MiB | 64 |
| inotify 观察器 | 0.25 | 64 MiB | 32 |
| 合成主或备用上游（每实例） | 0.5 | 128 MiB | 64 |

四个容器的配置内存上限相加是 **576 MiB**，也是本轮容器峰值预算。预检要求至少 **1,536 MiB** 可用内存、**4 GiB** 根分区可用空间，并复查无 Swap。内存限额与内存加交换限额设为相等，另核对 cgroup 实际 `memory.swap.max/current`；tmpfs 本身不是禁止换出的证据。CPU quota 合计最高 2.25，高于宿主的 2 个 vCPU，共享受限调度下的测试测量不外推生产容量。

## 2. 入口配置和合成矩阵

使用 Linux 专用[单上游模板](../../../config/nginx/face-auth-https-linux-isolated.conf.template)和[双上游模板](../../../config/nginx/face-auth-https-linux-dual-isolated.conf.template)。A3.1 用 Windows 便携 Nginx 检查映射后的配置语法；A3.2 由固定镜像实际加载配置，并从运行中的容器核对版本。保持 A1 的七个精确人脸入口与原 `/api/` 普通业务隔离。人脸上传（FAPI-03/04/07）只允许 POST，限制 `3m = 3,145,728 B`，关闭请求/响应缓冲、上游重试与代理重定向改写。其余人脸路由也不重试。普通 `/api/` 保持 `10m` 及正常 multipart 解析所需缓冲；双上游仅通用 GET/HEAD 可对配置指定的网络错误或 502/503/504 尝试备用，最多两次、总窗 5 s；普通写入保留方法、请求体，禁止重试。人脸上游连接/发送间隔/读取间隔维持 `2/12/10 s`，普通发送/读取间隔为 `60/95 s`；读取间隔不是端到端 deadline。A3.2 没有 Java/Python 推理链，因此不测 Java 的 `1.5/5 s`。

| 目标 | A3.2 拟断言 |
| --- | --- |
| TLS | TLS 1.2 和 1.3 完成真实 HTTPS；错误 SAN、未知 CA、过期叶证书在握手阶段拒绝，各自验证错误分类。 |
| 体积、流式及取消 | 已知长度恰好 `3,145,728 B` 通过，`3,145,729 B` 为 Nginx 非 JSON 413、上游零派发。覆盖 Content-Length、Chunked 与慢分片；客户端发送完前上游已收到首段，完整体字节数与散列一致；取消通知传至上游。流式 Chunked 超限可能已有先行派发，不能套用已知长度 413 的结论。 |
| 路由及方法 | 点段、百分号编码、连续斜杠规范化后仍走精确入口并受同一上限与流式规则约束；大小写、尾斜杠、子路径、矩阵参数、畸形路径和私有诊断路径被拒绝、无派发；非法方法 405 并核对 `Allow`。 |
| 可信头及缓存 | 用客户端伪造头作对照；Nginx 覆写 `X-Real-IP`、`X-Forwarded-For`、`X-Forwarded-Proto`、`X-Trace-Id`，清空 `Forwarded`，响应 `Cache-Control: no-store`；上游 `X-Accel-Redirect`/`X-Accel-Buffering` 不得改写该行为。 |
| 人脸 multipart | 分别走 FAPI-03/04/07，以重复 `frames` 验证 `Content-Type`/boundary、帧顺序及逐帧 SHA-256。 |
| 旧材料兼容 | 在独立阶段走普通 `/api/`，用 4 MiB 合成材料验证既有路由和完整传输。保留原缓冲策略，可能暂时写入有界 tmpfs；单列容量、事件和结束后清理，与人脸阶段的零文件/零事件统计分开。合成上游的成功响应不证明 Spring 入库。 |
| 双上游写入与读回退 | 复验、登记、更新、撤销、登录挑战、登录覆盖原生断连、502、503、读超时、无监听。主端有监听时写入派发为主 1、备 0；闭端口由同 trace 的 Nginx access log 核对一次失败连接，合成上游派发为主 0、备 0。普通写同样不重试。正常 301/302/307 保留原 `Location` 并核对主上游收到原 POST 与正文。通用 GET/HEAD 切至备用并成功。 |
| 并发与异常窗口 | 同时维持 4 个 `3,145,727 B` 合成体在途，再叠加部分体取消和完整体上游超时；记录前/中/后 cgroup、worker 数、上游接收和状态，检查压力中及故障后健康。 |

所有字节、字段、帧、证书和日志诱饵均为当轮程序合成。没有真人、摄像头、模型、样本迁移或业务认证；不打开正式推理容器、Java、MySQL、前端或团队入口。

## 3. A–I 容器证据及清场清单

| 编号 | A3.2 拟收集的证据 |
| --- | --- |
| A · 根文件系统 | `docker inspect` 确认只读根、非 root、cap-drop、`no-new-privileges`；进程尝试在 `/`、`/etc/nginx`、`/var/cache/nginx` 创建探针，要求实际 `EROFS`。仅见普通文件权限错误不能证明只读根。 |
| B · 内存挂载 | 从容器 mountinfo 与 `statvfs` 核对三处挂载类型、选项、容量与可写边界；观察器对共享临时卷只读。检查实际路径映射，确保没有宿主常规磁盘目录承接请求、代理临时文件或 Nginx 日志。 |
| C · cgroup v2 | 容器内读取 `memory.max`、`memory.swap.max`、`memory.swap.current`、`memory.peak`、`pids.max`、`cpu.max` 和资源采样，匹配角色限额；核对无 OOM、无异常退出或 worker 减员，给出前/中/后数据及容器峰值预算核对。 |
| D · 宿主 Swap | 交叉核对 `free -b`、`swapon --show` 与 `/proc/meminfo`，均证实无启用交换区、总交换量为 0；发现漂移立即停止，运行器不更改宿主配置。 |
| E · 临时写入正反对照 | 同一路由只将请求缓冲打开、body buffer 改为 `8k`，慢送 2 MiB 合成体，完整正文仍未抵达上游时捕获文件事件和 tmpfs 占用。标定探针有效后切正式无缓冲配置，在人脸请求成功、拒绝、超限、慢传、超时、断连、取消和并发期间要求 `client/proxy` 无文件及相关事件，结束后复核；流式断言独立验证。普通材料阶段单独观察及记录。 |
| F · 可写层 | 所有当轮容器在移除前以 `docker diff` 核对 `0` 变更；该命令不覆盖 bind mount 和 tmpfs，需与 B/E/H 联合判断。 |
| G · 日志 | 核对本轮容器显式限制 Docker `json-file`（`max-size=256k`、`max-file=2`、`compress=true`）；Nginx access 白名单仅 `time`、`method`、`status`、`requestTime`、`traceId`、`upstream`、`upstreamStatus`、`upstreamTime`，error 级别为 `emerg`。检查容器日志与 Nginx access/error；仅通过 schema 的访问日志经 SSH 供本机内存复核合成诱饵，回执只留计数与分类，不保存日志原文、请求或密钥。 |
| H · 路径盘点 | 盘点 inspect 中全部 binds/volumes/tmpfs 和宿主暂存文件，校验只读范围及本轮归属，兼核对正式容器挂载和镜像/端口未受影响；保留经过白名单过滤的元数据。 |
| I · 退出和清场 | 仅按准确 run 标签与本轮创建的对象 ID 清理本轮容器、网络、共享 tmpfs 卷及专用暂存目录；前后核对正式容器、镜像、远端监听和本地隧道/证书。停止/失败也要记录这条净核；遇归属不明的对象或剩余文件保留并报告。 |

本轮运行结束或提前失败时，先在资源尚在时取证，再停止当轮容器和隧道，核对标签/ID 后有序撤除当轮对象。既有正式容器 `yixun-face-auth-p2-c` 应一直 `exited`；不启动、重建或修改它，不执行 `docker system prune`，不删既有镜像或本轮按 pin 新拉取的 Nginx 镜像，不停 VM。Azure `18443` 和本次本地端口应释放，正式容器的 `8870` 继续保持原状态；审查 VM 既有监听无意外差异。临时 staging 只处理本次脚本创建且校验归属的文件；本地临时证书/密钥按 Windows 回收站规则处理，保留脱敏回执。目录空、对象移除或回收站都不是介质擦除证明。

## 4. 执行与证据状态

从仓库根执行 A3.1 离线计划自检：

```powershell
node scripts/ops/verify-r07a3-linux-ingress.mjs
```

无参数路径只检查离线计划，不运行 SSH、Docker 或 Azure，不启动服务。A3.1 实际验证如下：

| 命令 | 退出码与结果 | 证据 |
| --- | --- | --- |
| `node scripts/ops/verify-r07a3-linux-ingress.mjs` | 0；7 项离线检查，渲染 4 套配置；Azure `NOT_RUN` | E0 |
| `node --test scripts/ops/r07a/linux-a3.test.mjs` | 0；17 通过、0 失败、0 跳过（含单、双上游及缓冲对照的 3 项 Windows `nginx -e ... -t` 与 Chunked 超限探针单测） | E0/E1 |
| `node --check`（全部 4 份新增 `.mjs`） | 0；4 份通过 | E0 |
| `D:/CodexTemp/yixun-r01-a5a62e3/venv/Scripts/python.exe -B -m pytest -q -p no:cacheprovider scripts/ops/r07a/test_linux_remote_agent.py` | 0；21 通过、0 失败、1 跳过。跳过真实 Linux inotify；Windows 已跑完二进制事件模拟、回环 HTTP、日志模式及 Docker 参数/归属防护用例。 | E0/E1 |
| Python `ast.parse`（两份新增 `.py`） | 0；2 份通过 | E0 |
| `node scripts/ops/verify-r07a-https-ingress.mjs --edge-only` | 0；18 通过、0 失败、1 跳过（明确跳过本轮禁止启动的 A1 Java H2 业务矩阵） | E1，Windows 回环合成 |

**仅在 walker 另行明确授权 A3.2 且 Gem 已复核冻结当前分支的实测提交后**，从干净的授权提交执行以下唯一实机入口。复核其提交以冻结 A2 为祖先、当前运行的源码与批准 SHA 一致，再在当轮回执写明 SHA、阶段和 UTC 时间；遇准入、身份、资源、归属、清场或断言问题记录失败/阻塞。脚本开关不能替代人工放行。

```powershell
node scripts/ops/verify-r07a3-linux-ingress.mjs --run-azure-a3
```

此开关才允许使用严格 Tailscale SSH，并在前置条件全通过后创建短时隔离资源。先执行只读预检，再启动带归属的正反对照和单/双上游探针。保留失败回执；业务写入不自动重发。A3.1 无 A–I 实测、无 Linux 运行回执、无停止后的镜像/监听净核，A3.2 仍是 **`NOT_RUN / PENDING_WALKER_AUTHORIZATION`**。

## 5. 与正式检查点的关系

依据 [路线图 v1.2](../../../专业工程实训/第二阶段/邑循第二阶段_个人后端总体开发路线图与检查点_v1.2.md) 的 F3-E、F4-A/F4-D/F4-E 及 §八。以下只说明证据关系和仍缺条件，不回填正式账本。

| 检查点 | 正式原条件与证据限度 | 当前状态 |
| --- | --- | --- |
| CP-40 | 目标真实 HTTPS/真机、独立 CPU Docker/只读模型与私有服务访问、实际 Nginx → Spring → FastAPI multipart、保序、640×480/200 KiB/≤8 帧/3 MiB、1.5 s 连接与 5 s 读取、内存/并发、超限与非 JSON 错误、既有材料上传兼容。A1/A2 各自提供 Windows 代理和真实后端部分证据；A3.2 即使通过仍只补 Linux 入口及合成上游，缺目标真实链路和前端真机。 | `IN_PROGRESS` |
| CP-34 | 推理超时/异常/缺失/非法字段、密钥、限频或挑战依赖故障均关闭人脸路径；失败不改有效模板、不发会话，复验 422 不清会话、公开 401 不泄露原因、503 可密码回退；日志/健康脱敏、审计与默认关开关，无 AI 时状态/撤销独立。A2 的正式拒绝和断隧道是真实服务证据；A3.2 仅补充目标代理错误、不重放及日志边界。 | `BLOCKED` |
| CP-43 | 在约定环境有目录前后差异、日志和资源证据，覆盖成功、拒绝、超限、超时、取消及授权材料清理；浏览器对象、Nginx、Servlet、Python spooled file、OpenCV/ORT、容器 writable layer、日志、转储、Swap 与保留策略须一起核查。A3.2 拟覆盖 Linux Nginx 层和测试宿主采样，不能替代浏览器、业务后端、宿主备份/故障转储与样本治理。 | `NOT_STARTED` |
| CP-44 | 目标链路受控停服务、超时、断网、关开关、错误、限频和取消，有密码/状态/撤销回归；不自动重发一次性认证，结果未知先刷新事实；两人完成登记→登录→登出→更新/撤销演练。A2 有断隧道与事实恢复，A3.2 只补代理故障与一次派发；正式页面及两人演练未覆盖。 | `NOT_STARTED` |

正式状态保持 **13/28 PASS（46.4%）**，仅 **G2 PASS**；G0/G1/G3 `BLOCKED`，G4/G5 `NOT_STARTED`。本页没有新增正式检查点通过或 Gate 放行。
