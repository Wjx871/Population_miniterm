# R08-A：双实例、真实数据库与分布式认证一致性

施工分支 `personal/walker/face-auth/r08-a-dual-instance`，派生基线 `c9fcfb22ae3c0bb21b3aaaf949ae943492b85ef2`。本轮 **A1** 只完成离线准备和既有证据复审；**A2 实机：`NOT_RUN / PENDING_WALKER_AUTHORIZATION`**。正式状态仍为 **13/28 PASS（46.4%）**，CP-40/43 `IN_PROGRESS`，CP-33/34 `BLOCKED`，CP-42/44 `NOT_STARTED`；G2 `PASS`，G0/G1/G3 `BLOCKED`，G4/G5 `NOT_STARTED`。下一步由 Gem 独立复核，本文不变更正式状态。

## 1. 已有证据与缺口

[P1 独立 MySQL 8.4.8](p1-mysql84-e2-evidence.md)冻结实跑 `c7413cee686e7589417eef0609893ab65e945891`、收尾 `62961e394f4b437ffedc0ae1b9b3f92939a993ed`，共 41/41。按原用例集合映射，不将同一用例重复计数：

| P1 实测组（通过数） | CP-33 原条件：挑战独立提交、变更先提交不得用旧状态签发、防枚举口径 | CP-42 原条件：两实例共用 MySQL 主库，跨节点状态一致且密码业务正常 |
| --- | --- | --- |
| Workflow（8） | 实库挑战过期、重放、失败更新及旧模板保留；验证模板版本、密钥、载荷与撤销状态。 | 实库模板与公共业务流程基线；单 JVM 用例不作为跨节点证明。 |
| Race（20） | 可控推理屏障、同挑战竞争、更新/撤销/提权/停用与签发顺序；T1 提交后才执行推理，等待时无事务占用；实库行锁与锁序。 | 同库状态竞争和连接释放提供依据；不是目标双实例池容量或压力证据。 |
| DualJvm（1） | 同机两 OS JVM，重复消费 200/409、一次进推理；撤销先提交后在途登录 401、不发 JWT。 | 同一 InnoDB 主库、Redis 关闭，跨节点签发/消费、登出后旧 JWT 被拒、共享限频 `429/Retry-After: 60`。E3 仅对该同机拓扑与合成推理成立。 |
| Failure（12） | 私有 HTTP 故障与实库撤销检查点权限故障，验证失败关闭、已消费挑战与脱敏；不证明目标环境的时序安全。 | 验证共享持久撤销的依赖边界，密码/既有业务在人脸依赖故障时保持工作；正式目标代理和双节点故障组合未验。 |

不再重复 P1 的 41 项。由 A2 复跑目标一致性矩阵并补齐真实组合链路：[R06 竞态和描述性时序](r06-cp33-cp34-evidence.md)、[D2 单 Harness 真实链路](p2-d2-real-integration-plan-and-sop.md)、[R07 Windows 入口](r07-a-https-ingress-evidence.md)与[R07 Linux 容器入口](r07-a3-linux-ingress-evidence.md)提供互补证据。

| 检查点 | 现有证据、A2 能验证的部分与剩余缺口 |
| --- | --- |
| CP-33 | P1 实库屏障及 R06/H2 的防枚举描述性时序已覆盖内核。A2 在目标代理、双 JVM、真库上验证同挑战最多一次、旧模板不签发，补正式推理统一失败路径。合成屏障不能当成可控的正式模型内部竞态；无脸样本的描述性分布不证明无侧信道，仍需冻结适用输入和解释时序边界。 |
| CP-42 | P1 同机双 JVM/真实 MySQL 跨节点结果已通过。A2 要求 R08 专用真库、目标 Linux 入口实际到达 A/B、跨节点限频/JWT/版本/停用，采样主库连接与事务。小负载不能证明生产吞吐或异地双 Java 节点拓扑；如目标启用从库，另验证相关安全读走主库。 |
| CP-40 | R07 Windows 真串联与 Linux 合成代理分别有证据。A2 补 Linux Nginx→Java→正式 FastAPI 无脸 multipart、拒绝/超限/方法与安全头；正式前端真机、目标容量及完整业务上传矩阵仍按原条件验收。 |
| CP-34 | P1/R06 有细分依赖故障，D2-B/R07 有正式服务与代理失败。A2 补两个 Java 节点在推理断开时 503、不发 JWT/不改模板、密码状态独立与未知恢复；密钥、限频、内部授权及目标日志完整矩阵仍逐项对账。 |
| CP-43 | R07 Linux 目标 tmpfs/inotify、运行期 writable layer 零增量已覆盖代理一层。A2 加入 Servlet/Java、正式容器、宿主 Swap 等同轮观察；浏览器对象生命周期、正式页面、成功推理、备份/binlog/转储/授权样本保留仍待验证，不能把配置阈值或观察不到文件当成全链路通过。 |
| CP-44 | 已有 R07 一次派发与代理故障、D2 本人回退。A2 补主备 GET/HEAD 只读切换、写不重放、恢复后原账号状态及密码可用。完整目标故障矩阵、正式界面和两人团队联合演练仍未执行。 |

## 2. Java 配置、专用真库与 12 项矩阵

复用 D2 的隔离 `mysqld`（`127.0.0.1:13328`），新建专库 **`face_d2_app_r08`**。不碰 `face_d2_app`、D2-C 原撤销记录、系统 MySQL `3306`、P1 `13308`，也不复用原库凭据。仅 A2 获准后按 D2 SOP §2–3、§5 初始化；同连接设置 `@r00_expected_schema='face_d2_app_r08'`，复用获准的基线投影、`V4_001`～`V4_022` 及撤销检查点激活，不改冻结 SQL。新建专用迁移账号和独立 `face_d2_r08` 应用账号（`@127.0.0.1`）；应用仅目标库四项 DML + 全局 `USAGE`，迁移权限不给应用。`partial_revokes=OFF` 时 `GRANT` 的 schema 下划线按 MySQL 语义转义；实际核对 `SHOW GRANTS`、`READY` 水位、InnoDB 和约束。只读检验 `@@server_uuid`、`@@datadir`、`REPEATABLE-READ`、UTC、`read_only=0`、`super_read_only=0`，且看不到 `population_miniterm`。记录 R08 首尾专库数据摘要，D2 原表不作试验目标。

| 配置 | A/B 一致性或实例归属 |
| --- | --- |
| 同一 JDBC schema/UUID/datadir、`DURABLE_DB_REQUIRED`、Redis/replica 禁用、三项固定版本 | 都使用同一受守卫的主库和阶段专属推理配置。推理版本 `r02-bundle-v1` / `r02-bgr112-sface-minifas80-v1` / `r02-policy-v1`；1500/5000 ms 保持不变。 |
| `jwtSecret`、`templateKeyVersion`、`templateMasterKey`、`templatePreviousKeys`、`rateLimitKey`、`consentVersion` | 每阶段显式向两 JVM 注入同一份测试配置，旧模板密钥列表可显式为空；各用途不同密钥，密钥值只在内存/获准仓外注入流程中流转。 |
| `nodeId`、`instanceId`、`proofKey`、PID、业务端口 | 两节点互异。`nodeId` 在初始化 `S2TraceContext` 前设为 `s2.instanceId`，同时设 `population.instance-id`；运行期核对两者和 READY 行。按各自新鲜 nonce 核验 `D2-HARNESS-V1`；`configDigest` 仍绑定 D2 环境，节点名字/端口不是摘要公式的一部分。未显式传 nodeId 的 D2/R07 调用保留原 READY 格式。 |
| Hikari / 推理计时 | 每 JVM 独立；例：`maxConcurrentT2=4`，余量 `4`，每节点池 `>= 2×4+4=12`，总预算 24 再加探针、维护及其他既有连接。只读 stdin `{"op":"pool"}` 返回 `active/idle/pending/total/max`；各实例独立签名 `/_d2/timing-summary` 只记录脱敏计时。`{"op":"spills"}` 仍为 R07 观察项。 |

阶段 A（A1 的 E1 只用 H2；A2 重跑的 MySQL 矩阵才是真库）：合成推理替身可受屏障暂停，预创建当轮合成账号与角色，自定义库只服务本轮。按同一矩阵记录：

| 项 | 断言 |
| --- | --- |
| 1–2 | A 签发 `ENROLL`/`LOGIN`，B 消费，均成功。 |
| 3 | A/B 各并发消费同一个 `ENROLL` 或 `LOGIN`：`200/409`，T1 已是 `CONSUMED` 且推理还未放行、仅一种处理进入推理、只记一条成功审计。 |
| 4–5 | A 登记后 B 查 `ACTIVE`；A 更新后 B 查到新版本且保留原 `enrolledAt`。 |
| 6 | A 推理暂停，B 分别先提交模板更新或撤销；恢复 A 后旧模板不发 JWT、没有成功登录审计，返回 `401 FACE_AUTH_FAILED`。 |
| 7–8 | A 签发的人脸 JWT 在 B 可用；B 登出落库 `jwt_revocation.instance_id=B.nodeId`，A/B 都拒绝旧 JWT。 |
| 9 | 分别停用账号与角色：正确密码和仍有效的 Bearer 调用（`/api/auth/me`、FAPI-01）返回 403；公开人脸登录返回 `401 FACE_AUTH_FAILED` 并不签发会话。第 8 项已撤销 JWT 仍返回 401。按已确认的冻结生产行为断言。 |
| 10 | A/B 共享账号和 IP 限频，429、`Retry-After`、库内限频记录与挑战 `ISSUED` 状态相符。 |
| 11–12 | 健康确认 Redis 禁用、持久撤销库在主库；密码及 RBAC：`/api/persons` 200，实际审批只读路由 `/api/approvals/pending` 403，匿名 401。 |

记录两个 PID/端口/nodeId，采样有界并发时两池、活跃连接、InnoDB 事务/锁等待/死锁累计；计时仅作预创建合成账号的描述性对比，不设假阈值或宣称无枚举风险。阶段 B 必须另建合成账号、停止 A 的两 JVM 并核对无在途事务；不得复用合成替身接受的账号/人脸模板。然后以 **320×240 程序生成无脸 JPEG** 经过两节点验证正式模型的 `422 NO_FACE`、模板不创建、密码/状态正常及故障回退，记录两节点实际命中和脱敏计时。不得把正式模型 422 当人脸成功证据。两阶段无真人、无摄像头。

## 3. 目标 Linux 入口与资源约束

沿用 [R07-A3 的运行约束](r07-a3-linux-ingress-evidence.md)：Nginx `1.30.8`（OpenSSL `3.5.9`），固定 `docker.io/library/nginx@sha256:0616b208d25086f7a903e993626c56193787307fec4423bf7d3ce77194d2b1c5`；观察器复用 `docker.io/library/python@sha256:807598ca5fc229ee3c3df79960185d05138befcd43ebc337d0a0ac3d19612285`；正式模型容器现有镜像 `sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d` 与 [P2-C 清单](p2-c-runtime-verification-evidence.md)相符。不用可变 tag。分别检查 A3 可写层基线、tmpfs/inotify（含正对照）、Swap 和日志收尾。

| 边界 | A2 预检与实跑 |
| --- | --- |
| 入口 | [R08 新模板](../../../config/nginx/face-auth-https-linux-r08-dual-isolated.conf.template)，容器 `8443` 仅映射至宿主 `127.0.0.1:18443`；在批准的 SSH 通道把它映射到本机回环。沿用 A3 一次性证书、显式 CA、TLS 1.2/1.3、`-e` 指定 tmpfs 日志路径、非 root / 只读根 / 降权 / 具名 tmpfs 与容器标签。 |
| 路由 | 7 条人脸入口，multipart 限 3 MiB，关闭请求和响应缓冲，所有人脸入口均不重试；常规 `/api/` 10 MiB，只有普通 GET/HEAD 最多 2 次/5 秒；所有写一次派发。`/_d1/`、`/_d2/`、`/internal/`、`/diag/`、`/actuator/` 均拦截。代理覆写外部转发头，结构化八字段日志按 socket 标识节点。 |
| 方案 A：首选 | 严格 Tailscale `100.105.79.96` 与现有 [SSH 校验入口](../../../scripts/windows/get-walker-azure-ssh.ps1)，`-R /tmp/yixun-r08a-<runId>/upstreams/u1.sock:127.0.0.1:<APort>` 和 `u2.sock` 对应 B。独占目录 `0700`，两 UDS 所有者为非 root 运维 UID；以相同 UID/GID 的 Nginx 容器只读挂载该目录。宿主没有新 TCP 反向监听。先核实 OpenSSH 能力及 sshd 当前 StreamLocal 策略，实测两个 socket 正确监听、分别指向批准 PID/端口；Windows 现有 `OpenSSH_for_Windows_9.5p2` 版本线，不以客户端版本推定转发已可用。 |
| 方案 B：条件备选 | 只有只读证据确认 StreamLocal 不受支持且本轮授权覆盖 B 才可用。两个 `-R` 仅绑定 Azure `127.0.0.1:18181/18182`，发布前后核对 `ss` 无 `0.0.0.0`/`::`。本轮专属非 root Python 桥接器在宿主只接受两个 UDS 并转至这两个回环端口，用有界内存直传，无磁盘队列、不重试、退出移除本轮 socket。没有 `--network host` 或 `host-gateway`；不修改 sshd、ACL、NSG、防火墙或系统包。B 方案编排与原生 `unix:` 容器联通尚未实跑；A2 审批后按渲染规格接入，无法证明边界时停。 |
| 预算 | Ubuntu 宿主上次盘点约 4 GiB、可用 3.21 GiB、根盘可用 18 GiB、Swap 0；本轮不采新值。Python 1536 MiB + Nginx 256 MiB + 观察器 64 MiB + 可选桥 64 MiB = 峰值预算 1920 MiB。启动须满足 `MemAvailable≥2304 MiB`、根盘可用≥4 GiB、`SwapTotal=0`。容器 `memory-swap=memory`，逐项检查 cgroup 限额，桥接器预算无法强制或资源临界即停，禁止改 VM 或打开 Swap。 |

本机 `az` CLI 未找到，流程不依赖它，不自行安装；持久化 DB/两 JVM 在 Windows，本轮目标是跨主机入口串联，不把它说成两个异地 Java 进程。Nginx 使用 `active-active` 观察 A/B 确实分流，使用 `active-backup` 在一次前置探针确认主已不可达后，验证写仍不切备，普通 GET/HEAD 可切换。一次派发与端到端 HTTP 结果分开记录。

## 4. 未知结果闸门

生产恢复路径固定为 `%LOCALAPPDATA%\yixun\r08-dual-recovery\face_d2_app_r08.json`。仅获准 A2 时创建专用空目录，校验 Windows Known Folder 与环境路径一致，拒绝重解析点、链接、旁文件、备用路径和旧 D2 文件。对受控 POST 在派发前以 `wx` 暂存、刷盘、同目录原子替换 `UNKNOWN` 标记；只保存 schema、方法对应步骤/路径、脱敏实例标识、一次性相关 ID、可选代理追踪号和状态。证明密钥仅保留原始随机秘密的 SHA-256 指纹用于绑定，不保存秘密本身。断连、超时、取消或不明确错误不重放，不删除标记；只接纳同一次真实请求的确定业务结果，或按下表复核。

| 路由 | 解除 `UNKNOWN` 需满足的事实 |
| --- | --- |
| `DIRECT_NODE` | 该目标的签名 `FINISHED`，且本人状态及 R08 库只读核实。原实例或原证明不可得时不能用另一节点补签，本次流程保持阻塞并报 Gem。 |
| `PROXIED_DUAL`（绑定顺序 `u1.sock=A`、`u2.sock=B`） | 从同一业务请求的 Nginx 生成响应头取 `X-Trace-Id`，和本轮拥有的 access log 唯一 POST 条目、唯一 socket 对账，再用该节点的签名 `FINISHED`；或两节点均签名 `FINISHED`；或确认两个原 JVM 已退出、该 schema 活跃 InnoDB 事务为 0。三种路径均须另查本人及专库状态。 |

`FINISHED` 只代表处理结束，不代表成功；未命中的节点可能返回 `UNKNOWN`，不许当作第二个 `FINISHED`。没有可信代理追踪号时不按时间猜；只有单节点确认且不能证实唯一命中时继续锁定。透过入口的健康读可协助排查，但不能解除写锁。必要的重新认证须在不产生冲突写的受控窗口完成；未拿到既有会话时不得以重登试探清除 `UNKNOWN`，请先核验两节点/事务并交 Gem 决定只读取证方案。不得自动重放挑战、直接操作模板补偿或绕锁；Nginx 不提供模块 D Bridge 的同连接实例证明。

## 5. A2 SOP 与准入

1. **授权后才执行**：walker 提供运行批准、时间窗口和 A/B 方案权限；Gem 冻结 SHA、复核保护路径、备份归属及端口/挂载清单。明确授权范围仅新 schema、双 JVM、专属 SSH 隧道与带标记容器、正式推理现有容器受控启停、无脸程序合成帧；不操作真实图像或摄像头，不停 VM、不自动公网降级。若无法核实恢复状态、指纹、库身份或宿主资源，停在预检。
2. **阶段 A 真库矩阵（获准后）**：按 §2 创建并激活新库；从内存或批准的凭据注入流程仅向本轮进程传入 `FACE_R08_MYSQL84_DB_URL`（`jdbc:mysql://127.0.0.1:13328/face_d2_app_r08?createDatabaseIfNotExist=false&connectionTimeZone=UTC&forceConnectionTimeZoneToSession=true`）、`FACE_R08_MYSQL84_DB_USERNAME`、`FACE_R08_MYSQL84_DB_PASSWORD`、`FACE_R08_MYSQL84_EXPECTED_SCHEMA`、`FACE_R08_MYSQL84_EXPECTED_SERVER_UUID`、`FACE_R08_MYSQL84_EXPECTED_DATADIR`。不要通过命令行传口令，不使用共享历史库。用测试类显式选入：

   ```powershell
   mvn.cmd -o '-Djdk.httpclient.disableRetryConnect=true' '-Dpopulation.datasource.replica.enabled=false' '-Dpopulation.redis.enabled=false' '-Dface.r08.mysql84.required=true' '-Dtest=FaceR08DualInstanceMySql84IT' test
   ```

   另行使用 `FACE_R08_MYSQL84_OBSERVER_USERNAME` / `FACE_R08_MYSQL84_OBSERVER_PASSWORD`：非应用账号、`face_d2_` 前缀、仅回环、目标库只读，单独按授权授予观测 InnoDB 元数据的 `PROCESS` 权限。只输出 R08 账号的连接、事务和锁等待计数，并区分 MySQL 实例级死锁累计值；应用账号仍只有专库 DML。记录隔离守卫、成功/拒绝矩阵、两个进程、池及只读库观测。这个 IT 直连两个 Java 节点，代理证据由获准 A2 的入口步骤单独采集。先停 A 阶段资源并核对无在途，再进入 B。
3. **阶段 B 正式推理（获准后）**：按 D2 SOP §3 的测试 classpath 与 stdin 启动方式拉起两个 `IsolatedMySqlBusinessHarnessMain`；命令同时显式加 `-Dface.r08.mysql84.required=true`，使用独立 `nodeId`、业务端口、证明密钥，`hikariMaxPoolSize=12`，按 §2 注入同一阶段共享密钥。只用已批准正式容器和 `127.0.0.1:18870→8870`，核对四条内部健康探针、原冻结镜像/资产、就绪 PID/端口和签名。按 §3 配置反向隧道及 Nginx，由固定 Linux 镜像运行真正的 `nginx -t`，再查 TLS/线程/套接字。每个 HTTP 写都先委托 §4 的持久化闸门登记；以 access log 及实例签名核对 A/B 都被命中，区分无脸模型拒绝、代理 502/504 和应用 503。不可只传 `--run-r08-a2` 试图启用 A1 工具；当前脚本明确拒绝该开关，待独立获准的 A2 编排落地。
4. **渲染与 A/B 确认**：在仓库根将两份渲染输出交给本轮拥有的仓外运行目录。以下命令只渲染，不连接实机；把输出保存为无 BOM UTF-8，用该 SHA 的固定 Linux 镜像实际检查，不复用 Windows 映射副本。

   ```powershell
   node --input-type=module -e "import {renderR08Config as render} from './scripts/ops/r08a/r08-config.mjs'; process.stdout.write(render({mode:process.argv[1]}))" active-active
   node --input-type=module -e "import {renderR08Config as render} from './scripts/ops/r08a/r08-config.mjs'; process.stdout.write(render({mode:process.argv[1]}))" active-backup
   ```

   用 `describeTransport({runId, javaAPort, javaBPort})` 生成 `sshArgs`，把它放在 SSH 校验脚本返回的严格选项之后、目标之前。把两个 socket 路径、节点签名与实际 `$upstream_addr` 对账。若活跃实例的写结果不明，先 `bindTrace`（确有同请求响应头时）并按 §4 取证；口令、Cookie、JWT、挑战内容或私有推理 token 一律不进日志。同时采两 JVM 池和 A3 不落盘计数。单独记录真实代理 502/504 和正式 Java 推理不可达 503；只有满足 Gate 原始验收条件才送审变更状态。
5. **收尾**：先停新派发、如实记录未知结果；优雅停本轮 Nginx、观察器、桥接、两 JVM，再退 SSH，正式推理恢复启动前状态，独立 MySQL 核实当轮 schema 无活动事务后停机。核对所有 PID/端口/临时目录/运行标签、容器和模型回执；只清理本轮归属资源，本机临时文件移入回收站；保留专库、固定恢复文件与脱敏证据。D2 库和历史回执保持原样。报告记录实际 SHA、UTC、观察手段与未跑项，不记未观测结果为零。

## 6. A1 离线验证

离线工具输出 `liveRun=NOT_RUN`，默认不执行子进程、网络或磁盘写入。持久化测试只用仓外一次性合成目录，Windows Nginx `-t` 使用回环地址映射的语法副本，不启动 worker；Linux 原生 `unix:` 配置和跨主机运行留待 A2。正式恢复路径没有被测试访问。

```powershell
mvn.cmd -o '-Djdk.httpclient.disableRetryConnect=true' '-Dpopulation.datasource.replica.enabled=false' '-Dpopulation.redis.enabled=false' '-Dtest=FaceR08IsolationGuardTest,FaceR08DualInstanceConsistencyTest,FaceP2D2IsolationGuardTest,FaceP1MySql84TestDbTest,FaceR06DualJvmTest' test
node --test scripts/ops/r08a/r08a.test.mjs
node scripts/ops/verify-r08a-dual-instance.mjs
node --check scripts/ops/verify-r08a-dual-instance.mjs
node --check scripts/ops/r08a/r08-config.mjs
node --check scripts/ops/r08a/dual-recovery.mjs
node --check scripts/ops/r08a/r08a.test.mjs
node --test scripts/ops/r07a/linux-a3.test.mjs
node scripts/ops/verify-r07a3-linux-ingress.mjs
```

| 实测（2026-12-10） | 退出码 | 结果与等级 |
| --- | --- | --- |
| 定向 Maven 最终复验 | 0 | **136 通过 / 0 失败 / 0 错误 / 0 跳过**：R08 双 JVM 矩阵 1（内含 12 项），R08 守卫 4，D2 守卫 37，P1 数据库守卫 93，R06 双 JVM 1；E0/E1。`*MySql84IT` 只编译，默认测试没有执行；新测试与 Harness 仅位于 `target/test-classes`。编译器既有弃用告警未影响通过；本次 JaCoCo 未生成覆盖率报告。 |
| R08 Node 专项 | 0 | **13 通过 / 0 失败 / 0 跳过**，含 Windows 映射后双活/主备 `nginx -t` 两种配置；E0/E1。 |
| R08 默认驱动＋四份脚本语法 | 0 | 自检 `liveRun=NOT_RUN`，4/4 语法通过；E0。测试用 `--run-r08-a2` 得到预期退出 1、`R08A2_AUTHORIZATION_REQUIRED`，没有实机操作。 |
| R07-A3 Node 回归 | 0 | **19 通过 / 0 失败 / 0 跳过**；E0/E1。 |
| R07-A3 默认自检 | 0 | 7 项、`azure=NOT_RUN`；E0。 |
| Git 与静态边界 | 0 | `git status --short --branch`、`git rev-parse HEAD`、`git diff --cached --name-only`、`git diff --check`、保护路径 `git diff --exit-code`；暂存区为空，Markdown 引用完整，文档无明文凭据/私钥/JWT 格式命中；常用目标端口和测试动态监听、子 JVM 均已释放；E0。 |

E1 实测 A `r08-37066edfa3ce4d7ba870c65374c7be25-A`（PID `13736`、HTTP `2257`），B 同前缀 `-B`（PID `42340`、HTTP `2258`），共享 H2 TCP `2178`、推理替身 HTTP `2181`，均绑定回环。两池 `max=12`；4 个并发读取/节点时，三次轮询 `active/pending=0/0`、`idle/total` 分别为 `1/1 → 2/2 → 3/3`。这是有界并发读取时刻的快照，看不到的峰值不作断言，不能作为 4 路 T2 或真实 MySQL 池压通过。描述性时序：预置未登记账号 N=2，P50/max `20/20 ms`；不存在账号 N=2，`17/18 ms`。两者都为冻结合同 `401 FACE_AUTH_FAILED`；样本量不足以作侧信道结论。

过程保留：Node 首跑因测试把 R08 显式写出的 `proxy_next_upstream off` 与 A3 从 server 继承的相同行为作逐字比较（12 通过/1 失败）；调整比对有效指令后通过，并核实 Harness 的签名输出是小写十六进制。Maven 首跑 135 通过/1 失败：合成客户端漏传 Harness 的一次性操作 ID，首次 POST 返回 400；补齐测试端的独立 UUID，未改生产逻辑或放宽断言。R08 专用 MySQL、Azure/Nginx 原生套接字、目标组合容量、正式模型及故障回执维持 `NOT_RUN`。
