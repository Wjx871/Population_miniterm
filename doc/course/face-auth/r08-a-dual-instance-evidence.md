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

## 7. R08-A2 实机验收（2026-12-10，E2 PASS）

> 本节为 R08-A2 获准实机验收追加记录；上述 §1–§6（A1 离线准备与准入基线）逐字保留未改。本次验收为无真人、无摄像头隔离验证（使用 320×240 程序生成无脸 JPEG 与隔离合成账号），**不自行提升正式 CP 或 Gate 状态**；正式口径仍维持 **13/28 PASS（46.4%）**、`CP-40/42/43` `IN_PROGRESS`、`CP-33/34` `BLOCKED`、`CP-44` `NOT_STARTED`、G2 `PASS` / G0/G1/G3 `BLOCKED` / G4/G5 `NOT_STARTED`，待小 g 远端独立复核裁定。

### 7.1 冻结提交演进、离线复核与仓外回执总账

A2 仅在同分支 `personal/walker/face-auth/r08-a-dual-instance`（派生自 A1 结项基线 `de844bcfb53b741aa3d81f71bd9dc1472aedb7e2`）落地测试/驱动层编排与恢复工具，未触碰任何生产业务源码、迁移 SQL、正式模型/阈值或受保护分支：

- `f64e8b7893c1c22262e0fde34e1c2729570d14be`（R08-A2.1 离线编排冻结）：补齐阶段 A 运行级持久化恢复日志 `FaceR08StageARecovery`（`%LOCALAPPDATA%\yixun\r08-stage-a-recovery\face_d2_app_r08-stage-a.json`）、节点共享配置摘要 `sharedConfigDigest`（保留旧 D2 `configDigest` 与无 `nodeId` `READY` 不变）、已知长度 HTML `413` 零派发恢复分支与主备 `502` 停机单节点恢复分支、专库初始化/观察模块 `r08-mysql.mjs`、Azure 远端代理 `r08-remote-agent.py` 与阶段 B 编排 `r08-stage-b.mjs`。离线复核全绿：Maven `139/0/0/0`（E1，6 个测试/控制类仅位于 `target/test-classes`）、`r08a.test.mjs` `17/0/0`、`test_r08_remote_agent.py` `36/0/1`（Windows 跳过 Linux 内核 inotify）、`linux-a3.test.mjs` `19/0/0`、`verify-r08a-dual-instance.mjs` 默认离线 PASS 且无授权 `--run-r08-a2` 退出 1（`R08A2_AUTHORIZATION_REQUIRED`）。
- 阶段 B 实机过程中仅对测试驱动/恢复适配层做了 4 次最小修补（均未改 Nginx 策略、生产代码或测试断言门槛），每轮均保留失败回执并重新冻结推送：
  1. `d1daac92d5deaa039d509908b7f32ec5f6369598`：`r08-remote-agent.py` `preflight()` 改用 `formal_view()` 返回正式容器 `image` 字段（修复 `R08A2_EDGE_PREFLIGHT_IDENTITY`）。
  2. `a5f881a6efbc021fff6f57c09fe8c8838a517f34`：`r08-stage-b.mjs` 优先使用 `JAVA_HOME\bin\java.exe` 直启子 JVM，避免 Windows Oracle `javapath` shim 派生二级进程导致 PID 不一致（修复 `R08A2_JVM_READY_IDENTITY`）。
  3. `db0479e914040c9362be8bb19e4e13e0141cf2f5`：`r08-remote-agent.py` 增加轻量只读 `access-log` RPC，`r08-stage-b.mjs` 将 `access(trace)` 轮询窗由 8 s 扩至 30 s 并在已知长度 `413` 响应到达时及早关闭写半边（修复 `LENGTH_413` 因 `lingering_close` 延迟落盘导致的 `R07A2_R08_EDGE_TRACE_MISSING`）。
  4. `7b6b237bcd2bcf54f488c4d22766f557003cf6b3`（阶段 B 最终冻结基线）：`dual-recovery.mjs` 在 `reconcileProxyReject` 中同时接受 Nginx `log_format escape=json` 对未选上游输出的原生空串哨兵 `""` 与 `"-"`（仍严格要求 `upstream` / `upstreamStatus` / `upstreamTime` 三字段完全一致，拒绝任何混用或非空上游值，Chunked 仍严格拒绝走零派发）；同步补充 `r08a.test.mjs` 断言并复跑离线全套回归（`r08a.test.mjs` `17/0/0`、`test_r08_remote_agent.py` `36/0/1`、`verify-r08a-dual-instance.mjs` E0 PASS、`linux-a3.test.mjs` `19/0/0`）。

所有仓外回执均保存在 `D:\tmp\yixun-r08-a2\`，历史失败回执完整保留未删：

| 回执文件 | 冻结基线 | 结论 / 失败码 | 清理错误 | 恢复态 | SHA-256 |
| --- | --- | --- | --- | --- | --- |
| `init-r08-db-b4741f4234538d6a.json`（1,838 B） | `f64e8b78` | **PASS（E2）** | `[]` | — | `cd639a54b62f3c7e80b4ecaa766e515ca7ef7d193cb6b7617657d6a7a95c3a75` |
| `run-stage-a-ccf11d5ae1bfd353.json`（5,589 B） | `f64e8b78` | **PASS（E2）** | `[]` | `COMPLETED` | `ff57aa14628b2d72759b2aebd29a23e9ed0519be3c509a82fae64f0c53d83057` |
| `run-stage-b-ac1fa7fdd4bdcc84.json`（1,931 B） | `f64e8b78` | FAIL `R08A2_EDGE_PREFLIGHT_IDENTITY` | `[]` | `EMPTY` | `5bd9c25727bd266f81eb4c05494cd3a352f7ecc388f26d5c162c48fd3e86380d` |
| `run-stage-b-7cf94157465565be.json`（5,730 B） | `d1daac92` | FAIL `R08A2_JVM_READY_IDENTITY` | `[]` | `EMPTY` | `1d9dc839ad2ce8fdc090457aa871d870d22a5c134b74516a4eececc0ae21159f` |
| `run-stage-b-72d3db2f169368d2.json`（43,855 B） | `a5f881a6` | FAIL `R07A2_R08_EDGE_TRACE_MISSING` | `[]` | `UNKNOWN` → SOP 核实结单 `RECONCILED` | `8bc767995abd1617c04597df81485756012808e21ec32517744236e89f08c3f8` |
| `run-stage-b-0ff8db2ef16f4f30.json`（386 B） | `db0479e9` | FAIL `R08_D2_PRESTART_IDENTITY`（前次被会话压缩强停遗留陈旧 `mysqld.pid` 41988；核实进程已退出且 13328 空闲后移回收站） | `[]` | `RECONCILED` | `77f9f239c35961878c1e1270c5a76d70800d6a9515390f0217f46a42d1c392db` |
| `run-stage-b-9457d6d4c56234c6.json`（43,837 B） | `db0479e9` | FAIL `R08_RECOVERY_PROXY_REJECT_UNVERIFIED` | `[]` | `UNKNOWN` → SOP 核实结单 `RECONCILED` | `8f04e5269d4da1f7ce19a5ef76ac7c4210ea8f328ffdcaeff6af5472604448a4` |
| `run-stage-b-dcffc398dea0b2db.json`（67,549 B） | `7b6b237b` | **PASS（E2）** | `[]` | `RECONCILED` | `8962cf7170b92a4b4ce991a922fb7dd188e138ad218a6b1fd6612839dea49845` |

### 7.2 专库初始化（`--init-r08-db`）

- 复用隔离 `mysqld 8.4.8`（`127.0.0.1:13328`，`UUID=da6700e2-f388-11f1-8000-080058000005`，`datadir=D:\tmp\yixun-d2-mysql84\data\`，`REPEATABLE-READ`，`+00:00`，`max_connections=151`），独立生成并 DPAPI 加密 R08 专库凭据（`%LOCALAPPDATA%\yixun\r08-local-secrets\mysql-r08-creds.dpapi.json`，与 D2 凭据互异）。
- 创建并验证 `face_d2_app_r08`（`utf8mb4_unicode_ci`）、三类隔离账号 `face_d2_r08_mig` / `face_d2_r08`（仅转义目标库四项 DML + 全局 `USAGE`）/ `face_d2_r08_obs`（仅全局 `PROCESS` + 目标库 `SELECT`）、冻结 9 张 InnoDB 表、`uk_face_template_active_user`、强化 `CHECK`（`ENFORCED=YES`）与 `GLOBAL_JWT_CUTOFF`（`READY`，正值 `1796880388000`）。
- 全程首尾核对原 D2 `face_d2_app` 摘要保持 `7a466703566da242acb30ec93347b722839e0ae2679743720f279bd6321cca77`（存量 1 条已撤销模板载荷全 NULL，15 条撤销记录，`unchanged=true`），未触碰系统 MySQL `3306`、P1 `13308` 或团队共享库。

### 7.3 阶段 A：双 OS JVM + 真实 MySQL 8.4.8 12 项一致性矩阵（`--run-stage-a`）

- 运行窗口：`2026-12-10T05:26:55.273Z` → `05:28:26.966Z`，冻结基线 `f64e8b78`，`FaceR08DualInstanceMySql84IT` 退出码 `0`（`tests=1, failures=0, errors=0, skipped=0`，内含 §2 全部 12 项跨节点矩阵 `01`–`12`）。
- 双独立 OS JVM 实测绑定：
  - 节点 A：`r08-bd9102f54ba94768bef4119c10fd9b52-A`（`instanceId=cb778e69-...`，PID `5216`，端口 `3271`）
  - 节点 B：`r08-bd9102f54ba94768bef4119c10fd9b52-B`（`instanceId=99b2ebd0-...`，PID `19936`，端口 `3273`）
  - 共享主库 `127.0.0.1:13328/face_d2_app_r08`、共享合成推理屏障替身 `127.0.0.1:3240`、共享 `configDigest=2ac60524...` 与 `sharedConfigDigest=93546084...`、`DURABLE_DB_REQUIRED`、`redis=false`、`replica=false`。
- 只读观测账号采样与 Hikari 快照（明确标注 `BOUNDED_READ_SNAPSHOTS_NOT_FOUR_T2_LOAD`，不冒充 4 路并发 T2 写压测）：
  - MySQL 观测：`before`（`appSessions=0, active=0, innodbTransactions=0, lockWaits=0, globalDeadlocks=0`）→ `bounded-reads`（每节点 4 个并发 GET，`appSessions=4, active=0, innodbTransactions=1, lockWaits=0, globalDeadlocks=0`）→ `after`（`appSessions=6, active=0, innodbTransactions=0, lockWaits=0, globalDeadlocks=0`）→ 停机净核（`verifiedZeroTransactions=true, verifiedZeroAppSessions=true`）。
  - Hikari（两节点 `max=12`）：`before` A=`1`/B=`2` → `bounded-reads` A=`2`/B=`2`（`active=0, pending=0`）→ `after` A=`3`/B=`3`（`active=0, pending=0`）。
  - 描述性登录时序（小样本，不作无侧信道结论）：预置未登记合成账号 `n=2, p50=24 ms, max=31 ms`；不存在账号 `n=2, p50=23 ms, max=25 ms`，均返回统一 `401 FACE_AUTH_FAILED`。
- 阶段 A 固定恢复日志 `face_d2_app_r08-stage-a.json` 在双 JVM 退出且真库零会话/零事务后清理当轮合成夹具并落盘 `COMPLETED`（`currentPhase="DONE"`）。

### 7.4 阶段 B：Linux Nginx（方案 A 原生 UDS）+ 双 JVM + 真库 + Azure 正式推理实机验收（`--run-stage-b`）

- 运行窗口：`2026-12-10T10:42:34.648Z` → `10:48:30.401Z`，冻结基线 `7b6b237bcd2bcf54f488c4d22766f557003cf6b3`，`result=PASS`、`evidenceLevel=E2`、`recoveryStatus=RECONCILED`、`cleanupErrors=[]`（共 75 条结构化记录）。
- **拓扑与宿主资源**：
  - Azure `yixun-face-auth`（`amd64`, `uid=1000, gid=1000`，strict Ed25519 over Tailscale `100.105.79.96:22`, `publicFallback=false`）：启动前 `MemAvailable=3,386,568,704 B`（≥ 2304 MiB）、`DiskFree=19,152,326,656 B`（≥ 4 GiB）、**`SwapTotal=0 B`**、`18443/8870` 空闲。
  - **方案 A 原生反向 StreamLocal 实测通过（未启用方案 B 中继）**：Windows OpenSSH `-R /tmp/yixun-r08a-dcffc398dea0b2db/upstreams/u1.sock:127.0.0.1:1199` 与 `u2.sock:127.0.0.1:12210`（目录 `0700`，socket 均为 `0600 1000:1000`），由 `--user 1000:1000` 的固定 Nginx 容器只读挂载 `/run/r08a/upstreams:ro`；前向隧道 `127.0.0.1:4044 → Azure 127.0.0.1:18443`；正式推理隧道 `127.0.0.1:18870 → Azure 127.0.0.1:8870`（探针 `[401, 404, 200, 200]`，`readOnlyProbeTransportRetries=0`）。
  - 固定镜像核验一致：`nginx@sha256:0616b208...`（容器原生 `nginx -t` 全通过，2 workers，只读根文件系统，`capDrop=ALL`，`no-new-privileges:true`，`memoryMax=256 MiB / swapMax=0 / cpu=1.0 / pidsMax=128`）、`python@sha256:807598ca...`（`memoryMax=64 MiB / swapMax=0 / cpu=0.25 / pidsMax=32`）、正式推理容器 `yixun-face-auth-p2-c`（`sha256:54d47d0d...`，5 项模型及 manifest 资产前后核对一致）。
  - 双本地 Java JVM（正常 Spring Profile，独立 DPAPI 专库 `face_d2_app_r08`）：节点 A `r08b-dcffc398dea0b2db-A`（PID `2752`, 端口 `1199`）与节点 B `r08b-dcffc398dea0b2db-B`（PID `24756`, 端口 `12210`），均 `hikariMaxPoolSize=12`、`DURABLE_DB_REQUIRED`、`redisEnabled=false`、共享 `configDigest=672c4dc7...` 与 `sharedConfigDigest=00652fcb...`、`r02-bundle-v1 / r02-bgr112-sface-minifas80-v1 / r02-policy-v1`、`D2-HARNESS-V1` 签名证明全通过。
- **TLS、双活分流、真实模型拒绝、限流超限与故障恢复实测矩阵**：
  - **严格 TLS**：`TLSv1.2` 与 `TLSv1.3` 通过；过期证书 `CERT_HAS_EXPIRED`、错误 SAN `ERR_TLS_CERT_ALTNAME_INVALID`、未知 CA `UNABLE_TO_VERIFY_LEAF_SIGNATURE` 均被拒绝。
  - **认证、RBAC、路由与方法边界**：普通账号 `r08b_viewer` 与管理员 `r08b_admin` 均 200 登录；管理员 `roleRestricted=true` 且 `reauth` 被拒 `403 FACE_FORBIDDEN`；共享 JWT 在两节点 `/api/auth/me` 均 200；`/api/persons` 200、`/api/approvals/pending` 403、匿名 `/api/persons` 401；5 个内部/诊断路由全部在 Nginx 侧 404（零派发）；`GET /api/auth/face/login` 在 Nginx 侧 405 + `Allow: POST`（零派发）。
  - **真实 Azure 正式模型推理（320×240 程序无脸 JPEG）**：`ENROLL` 3/6/8 帧与 `LOGIN` 3/6/8 帧（其中 6 帧为 Chunked 流式上传）共 6 次真实推理全部返回 `422 NO_FACE`，双节点均匀分流（`u1.sock=3, u2.sock=3`），挑战全部由 `ISSUED` 原子转 `CONSUMED` 且无模板落库；两次 3 帧重复提交均被控制器返回 `409 CHALLENGE_INVALID`（`u1.sock=1, u2.sock=1`）且未再次触发推理。
  - **超限 413 与双轨恢复**：
    - `LENGTH_413`（已知长度 `3,145,729 B`）：Nginx 侧 `413` 零派发（`u1=0, u2=0`，客户端 `330 ms`，Nginx `requestTime=1738 ms`），核实挑战仍 `ISSUED`、无模板后经 `EDGE_ZERO_DISPATCH` 恢复结单 `RECONCILED`。
    - `CHUNKED_413`（流式 `3,145,729 B`）：`413`（客户端 `4800 ms`，Nginx `4640 ms`，上游 `u2.sock` `4540 ms`，1 次受界派发），不走零派发，经 `u2.sock` 节点签名 `FINISHED` 证明（`SINGLE_SIGNED_FINISHED`）+ 只读核对挑战仍 `ISSUED` 与无模板后结单 `RECONCILED`；两项 413 均未触发 Python 推理。
  - **推理隧道断开 503 与密码业务独立**：停 `18870` 隧道后，`PYTHON_TUNNEL_503` 返回 `503 FACE_SERVICE_UNAVAILABLE`（`u2.sock`, `485 ms`），挑战已 `CONSUMED`，仅触发 1 次私有调用，经 `SINGLE_SIGNED_FINISHED` 恢复结单；故障期间原会话登出 200、密码重登 200、本人状态查 200、幂等撤销 200、再登出 200 全通过；恢复隧道后 4 项探针 `[401, 404, 200, 200]` 通过。
  - **主备切换与写不重放（`ACTIVE_BACKUP`）**：优雅停机主节点 A（PID `2752` 退出、端口释放、活跃事务 `0`）后切换 `active-backup`；`GET /api/health`（`2648 ms`）与 `HEAD /api/health`（`2651 ms`）均按预期故障转移（`upstream="u1.sock, u2.sock"`, `upstreamStatus="502, 200"`）；`POST /api/me/face/reauth` 返回 `502`（`2346 ms`）且绝不向 `u2.sock` 重放（`u1=1, u2=0`），经 `SINGLE_502_STOPPED_OWNER` 核实节点 A 退出且活跃事务为 0 后结单 `RECONCILED`；随后经存活节点 B 独立直连完成持久化登出（200 → 旧 JWT 401）。
- **分组耗时、双节点签名计时与不落盘观测**：
  - `STAGE_B_TOTALS`（端到端 / Nginx `requestTime` / Nginx `upstreamTime` 及分流计数）：
    - `business`（n=30）：客户端 P50/P95/max `495/2648/2651 ms`，Nginx 请求 `1003/2359/2396 ms`，上游 `227/2121/2162 ms`（`u1=14, u2=12`）。
    - `model_no_face`（n=6）：客户端 `743/873/873 ms`，Nginx 请求 `1397/1530/1530 ms`，上游 `380/512/512 ms`（`u1=3, u2=3`）。
    - `controller_reject`（n=2）：客户端 `549/554/554 ms`，Nginx 请求 `1199/1202/1202 ms`，上游 `179/189/189 ms`（`u1=1, u2=1`）。
    - `edge_413`（n=1）：客户端 `330 ms`，Nginx 请求 `1738 ms`，上游 `n=0`（`u1=0, u2=0`）。
    - `chunked_413`（n=1）：客户端 `4800 ms`，Nginx 请求 `4640 ms`，上游 `4540 ms`（`u1=0, u2=1`）。
    - `inference_unavailable`（n=1）：客户端 `485 ms`，Nginx 请求 `1150 ms`，上游 `181 ms`（`u1=0, u2=1`）。
    - `edge_primary_502`（n=1）：客户端 `2346 ms`，Nginx 请求 `3010 ms`，上游 `2110 ms`（`u1=1, u2=0`）。
  - 双节点签名 `/_d2/timing-summary`（超时预算 `5000 ms`，全部 `droppedCount=0, timeoutCount=0`）、连接池与 Servlet 落盘：
    - 节点 A：`sampleCount=3`（ENROLL 1 / LOGIN 2），P50 `201 ms` / P95 `326 ms` / max `326 ms`；Hikari `active=0, idle=2, pending=0, total=2, max=12`；Servlet `spills=0`。
    - 节点 B：`sampleCount=4`（ENROLL 3 / LOGIN 1，含 1 次断隧道失败调用），P50 `176 ms` / P95 `311 ms` / max `311 ms`；Hikari `active=0, idle=2, pending=0, total=2, max=12`；Servlet `spills=0`。
  - Linux 容器与推理隐私净核：
    - 三阶段（`TLS_EXPIRED` / `ACTIVE_ACTIVE` / `ACTIVE_BACKUP`）`inotify` 轮询 `2,366` / `35,214` / `5,234` 次，`fileEvents=0, peakFiles=0, finalFiles=0, maxUsedBytes=0`；`runtimeWritableLayerDelta=0`（仅白名单挂载占位项）；`swapZero=true`；Nginx 内存峰值 `8.44 MiB`（限额 256 MiB）、观测器峰值 `38.3 MiB`（限额 64 MiB）、`oomKills=0`、`errorLog=""`。
    - 正式推理容器 `yixun-face-auth-p2-c`：`docker diff=0, tmpEntries=0, logLines=126, logHits=0`，并已恢复 `exited`（`sameContainer=true, assetCount=5, port8870Free=true`）。
  - **收尾零残留复核**：Azure 宿主 `foreignBefore == foreignAfter`（容器/网络/卷/镜像/监听 5 项计数与 SHA-256 逐一相等），零 `r08a`/`r07a` 残留；本机 `8080/8766/8879/10093/13308/13328/18870/18443` 端口监听均为 `0`，无残留 `java.exe`/`ssh.exe`，D2 MySQL 优雅退出（`activeSessions=0, innodbTransactions=0`）。

### 7.5 过程异常与真实 SOP 恢复实录

阶段 B 两次触发真实持久化 `UNKNOWN` 锁（`run-stage-b-72d3db2f169368d2.json` 的 `operationId=7498a857-a401-4d27-9550-b1a233682068` 与 `run-stage-b-9457d6d4c56234c6.json` 的 `operationId=9cb24481-8cc8-4c12-a0bf-15cd9878a501`），均严格按 §4 SOP 处置（未删文件、未绕锁、未重放）：先确认两台旧 JVM PID 全部退出，再借只读观测账号直连 `face_d2_app_r08` 核实 `transactions=0, appSessions=0, templateCount=0, activeTemplateCount=0, d2.unchanged=true`，通过 `openDualRecovery().reconcile(...)` 走双节点停机零事务分支原子迁移为 `RECONCILED` 后才启动下一冻结基线复跑。

### 7.6 诚实 `NOT_RUN` 边界与检查点对账

- **本轮明确 `NOT_RUN`（不得宣称已覆盖）**：
  1. 4 路并发 T2 写峰值的真实 MySQL 连接池压测（阶段 A 池采样仅代表 4 路有界并发 GET 读时刻快照）；
  2. 正式模型下的有效模板登记/更新/登录成功路径、异人拒识矩阵与正式模型内部真实屏障竞态（阶段 B 全程无真人、无有效模板，仅测无脸 `422 NO_FACE`、拒绝/超限/断隧道与主备故障）；
  3. 两台异地独立宿主上的双 Java 实例与生产吞吐压测、以及若未来启用只读从库时的安全读强制走主库实测；
  4. 正式前端 Vue 页面真机联调（`CP-41`）、浏览器侧对象生命周期与内存不落盘、宿主 binlog/备份/转储审计及授权志愿者样本治理（`CP-04/11/12/32/43`）；
  5. 两人团队联合故障演练与全套目标故障矩阵（`CP-44`）。
- **检查点增量证据汇总（提交小 g 独立裁定，不自判 PASS）**：
  - `CP-42`（主要收口目标）：已完成阶段 A（真实 MySQL 8.4.8 专库 `face_d2_app_r08`、Redis 关闭、双独立 OS JVM 12 项一致性矩阵 + 只读观测）与阶段 B（Azure Linux Nginx 1.30.8 方案 A 原生 UDS 双活/主备串联双本地 JVM + 真库 + 正式推理），连同 P1 41/41 真库证据构成完整 E2 双实例一致性证据包（仍如实标注同机双 JVM 拓扑与有界读快照边界）。
  - `CP-33`：补齐专库 12 项跨节点竞态/更新/撤销/停用/限频矩阵与目标代理下统一无脸失败/重放拒接证据；剩余边界为正式模型成功路径下内部竞态与防枚举大样本边界。
  - `CP-40`：首次完成目标 Linux Nginx 容器 → 方案 A UDS → 双本地 Java → 独立 MySQL 8.4.8 → Azure 正式 Python 推理的真实串联、严格 TLS、已知长度/Chunked 413 区分与安全头实测；仍缺正式前端真机联调与真库材料草稿上传。
  - `CP-34`：补齐双 Java 节点经目标 Linux 代理在推理隧道断开时返回 503、挑战已消费、单次调用、密码登录/状态/幂等撤销/登出独立可用、以及真实 `UNKNOWN → RECONCILED` 持久化恢复闭环证据；仍缺有效模板在推理故障时的本人撤销复核及全项依赖矩阵对账。
  - `CP-43`：同轮实测 Linux Nginx 三阶段 `inotify=0 / runtimeWritableLayerDelta=0 / swapZero=true`、双 Java Servlet `spills=0`、正式 Python 容器 `diff=0 / tmpEntries=0 / logHits=0`；仍缺浏览器端、成功推理、宿主转储与样本保留治理。
  - `CP-44`：补齐目标 Linux Nginx 主备 `GET`/`HEAD` 自动切备、`POST` `502` 不重放与 `SINGLE_502_STOPPED_OWNER` 恢复、断隧道密码回退及存活性节点持久化登出证据；仍缺正式前端故障回退与两人团队联合演练。

## 8. 小 g 最终裁定与 R08-A 结项冻结（2026-12-10）

- **远端独立复核结论**：小 g 已完成 R08-A2（`personal/walker/face-auth/r08-a-dual-instance` @ `0cd81e1a565be41c8fde5f6bde995098026a6204`）远端独立复核，裁定 **R08-A2 `PASS`**，**R08-A 正式结项**。
- **新增正式检查点裁定**：
  - **`CP-42`**：`IN_PROGRESS` → **`PASS`**（认可专库 `face_d2_app_r08` 双 OS JVM 12 项一致性矩阵、无 Redis、目标 Linux Nginx 1.30.8 方案 A 原生 UDS 双活/主备串联与 P1 41/41 真实 MySQL 组合证据）。
  - **`CP-34`**：`BLOCKED` → **`PASS`**（认可 R06 / P1 / D2 / R07 / R08 组合证据；P1 已在真实 MySQL 8.4 中验证有效模板遇推理故障保持不变，以及故障期间本人撤销与敏感载荷清除，不要求重新开展真人登记）。
  - **`CP-44`**：`NOT_STARTED` → **`IN_PROGRESS`**（认可目标代理与真实依赖故障隔离、断隧道 `503` / 密码回退 / 持久化恢复与主备切备增量证据；两人真人联合演练仍待后续授权，暂不宣称 `PASS`）。
  - `CP-40`、`CP-43` 维持 `IN_PROGRESS`；`CP-33` 维持 `BLOCKED`；其余检查点与 Gate 状态不变。
- **裁定后最新正式状态**：
  - **正式通过数**：**`15 / 28 PASS（53.6%）`**
    - `PASS`（15）：`CP-00` / `01` / `02` / `03`、`CP-10` / `13`、`CP-20` / `21` / `22` / `23` / `24`、`CP-30` / `31` / `34`、`CP-42`
    - `IN_PROGRESS`（3）：`CP-40`、`CP-43`、`CP-44`
    - `BLOCKED`（5）：`CP-04`、`CP-11`、`CP-12`、`CP-32`、`CP-33`
    - `NOT_STARTED`（5）：`CP-41`、`CP-50`、`CP-51`、`CP-52`、`CP-53`
  - **阶段门禁（G0–G5）**：`G2 = PASS`；`G0 / G1 / G3 = BLOCKED`；`G4 / G5 = NOT_STARTED`。
- **分支冻结与后续**：本提交合入后冻结 `personal/walker/face-auth/r08-a-dual-instance`，不再追加新功能或测试代码；保留全部历史证据、前置失败回执及原状态记录。后续 `R08-B` 安全验收收口（`CP-33` / `CP-43` / `CP-44`）将从本最终裁定提交派生独立分支 `personal/walker/face-auth/r08-b-security-closure` 推进。
