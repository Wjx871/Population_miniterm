# R08-C：Linux 转储加固与 Windows 隔离边界设计

> **定位**：E0 设计评审，实施与实测均为 `NOT_STARTED`，须另行授权。继承 [R08-B 最终裁定（§9）及实测证据（§8）](r08-b-security-closure-review-and-plan.md)：正式 **16/28 PASS**，`CP-43`、`CP-44` 均为 `IN_PROGRESS`，Gate 状态不变。本文件不调整任何检查点或门禁，不重跑 R08-B2.2 的 14 阶段。
> **派生基线**：`personal/walker/face-auth/r08-b-security-closure` @ `c4477e4b12b8b7f47ef94353f3dca9729152e04a`。R08-C 使用独立分支 `personal/walker/face-auth/r08-c-dump-hardening`。

## 1. 已知风险与适用范围

R08-B §8.4 是变更前的历史证据（归档提交 `478a8b2`），不是当前主机实时状态。隔离目标 Linux 的 Nginx master、两个 worker 和 Python Uvicorn 的 `RLIMIT_CORE` 软、硬限额均为 `unlimited`，`Dumpable=UNAVAILABLE`。宿主 `kernel.core_pattern` 通过管道交给处于 active 的 Apport，`fs.suid_dumpable=2`；两个宿主转储目录采样时均为 0 条目，Linux Swap 为 0。双 Windows JVM 的 `jvmHeapDumpDisabled=true` 只证明已核验的 OOM 堆转储选项，不能覆盖原生 core、交换文件或 WER。无观察残留不能证明异常发生时不会写盘。

本方案只面向明确获准、由项目控制的隔离 Linux 验证 VM，覆盖获准前提下的 P2-C 推理和 R08 临时 Nginx。宿主 sysctl 和 Apport 策略影响该 VM 上的全部进程；容器运行用户、只读根、最小权限、只读模型挂载、回环端口和严格私网主机校验继续生效。允许访问 Docker 控制面的运维账号属于宿主信任边界；容器内的配置无法约束宿主处理器或拥有宿主权限的操作者。共享宿主、团队业务服务、生产环境和真实数据均不进入本设计的变更或验证范围；发现共用资源或归属不明即停止。

## 2. Linux 容器与宿主两层控制

- **Python 容器**：未来在 [P2-C Compose](../../../services/face-auth/deploy/p2-c/docker-compose.yml) 的 `face-auth` 服务为 `ulimits.core` 配置整数 `soft: 0`、`hard: 0`。沿用 [部署边界](../../../services/face-auth/deploy/p2-c/README.md)，保持固定镜像、运行用户、只读模型、回环绑定、既有限额及日志口径。更新定义不改变已存在容器的配置；普通 stop/start 不能应用新限额。正式隔离容器须另获批准后按新定义重建，核对新 ID、镜像和启动时间，再以实际 Uvicorn PID 复核。
- **Nginx 容器**：未来在 [R08-A 启动构造](../../../scripts/ops/r08a/r08-remote-agent.py) 的 `nginx_command()` 所生成的 Nginx `docker container create` 参数中加入 `--ulimit core=0:0`，运行和配置测试容器用同一限额；不改变其他角色。实际验收分别核对 master 和所有预期 worker 的软、硬限额，并核对启动前后归属和进程集合。
- **Linux 宿主**：将 `kernel.core_pattern` 从管道模式改为非管道的禁写目标。候选为 `/dev/null`，须确认目标宿主及受检容器挂载命名空间均解析为预期字符设备，并在隔离环境证实不生成普通 core 文件；不得只把处理器替换成另一个管道，也不采用可能向进程工作目录写文件的普通路径。将 `fs.suid_dumpable` 设为 `0`，收紧受保护进程的转储策略；它不等于所有进程的 `Dumpable=0`。
- **Apport 独立处置**：单独盘点 Apport 的运行状态、启用方式、配置与启动时对 `core_pattern` 的覆盖来源，核对 `systemd-coredump.socket` 及是否存在其他收集器。经批准后停用本 VM 上的 Apport 收集和启动入口，防止服务启动、重启或更新后把设置改回管道；记录生效值与持久策略。停止 Apport 服务不等于已移除内核管道，改 sysctl 也不代表收集器已停止。现存转储不读取、不移动、不清理。

Linux 内核在 `core_pattern` 把转储交给管道处理器时会忽略 `RLIMIT_CORE`。只有容器内的 `0:0`，无法阻止宿主管道接收内存；只有宿主设置，也不能证明正在运行的服务取到了所需进程限额。两层都是准入要求。以实际 PID 的 `/proc/<pid>/limits` 为准，同时证明有效宿主策略；`Dumpable` 字段缺失时保留 `UNAVAILABLE`，不以 `CoreDumping` 或 `fs.suid_dumpable` 值替代。

## 3. Java/MySQL Linux 准入与 Windows 补偿控制

**将来若把 Java 或 MySQL 迁到 Linux**，先在各自实际宿主核实 `/proc/meminfo` 的 `SwapTotal=0`，并交叉核对 `/proc/swaps` 无活动设备；为进程配置相同的宿主控制与软、硬 `RLIMIT_CORE=0`。容器从创建配置取限额，使用宿主服务时由受控服务定义配置相应限制（如 `LimitCORE=0`），按实际启动身份分别读每个 JVM 与 `mysqld` 的 `/proc/<pid>/limits`；不能借用 Python/Nginx PID 或当前 Linux VM 的证据。Java 还须显式配置 `-XX:-HeapDumpOnOutOfMemoryError`，对运行中每个节点确认有效值为 false，保留“显式参数 + 有效值”两份依据。该选项只关闭 OOM 自动堆转储，核对没有另行启用自动堆转储或带敏感数据的故障诊断采集。Swap 非零、无法核实任一有效控制、服务或宿主归属不明时阻断目标环境准入，不能以压低 swappiness 或容器内存参数替代宿主零 Swap。R08-B 的 Windows Java/MySQL 证据不是 Linux 迁移验收。

**Windows 只用于隔离开发与合成验证**。R08-B 最终采样有 1 个 pagefile，分配 **12,800 MiB**、当时使用 95 MiB；WER LocalDumps 存在 **12 个应用项**，顶层 DumpType 未确认。这不能判定所有应用都在转储，也不能证明 Java/MySQL 或 OS 不转储。保留合成无脸样本、隔离合成账号和测试数据库、独立测试凭证、回环/受控私网、双 JVM 显式关闭 OOM 堆转储、禁采转储及敏感日志、限定访问、脱敏取证和当轮资源清场；不让真实数据、真实人脸、共享库或生产凭证进入这台开发机的验证链路。当前不改 pagefile、WER、注册表或重启 Windows；补偿控制不消除页交换和故障采集风险，Windows 现状不准作为生产或真实数据承载环境。

## 4. 复用既有只读审计与最小补验

| 对象 | 现有审计入口与边界 | 验收记录 |
| --- | --- | --- |
| Linux 宿主 | [R08-A `dump_audit`](../../../scripts/ops/r08a/r08-remote-agent.py) 可传唯一参数 `{hostOnly: true}`，由 `host_dump_view()` 读取有效 sysctl、Apport 与 systemd-coredump 的加载/活动状态、两个转储目录存在性与条目计数；不启动容器。 | 比较变更前后非管道模式、`suidDumpable=0`、收集器状态和目录计数；核对持久策略及获批重启后的读回。宿主模式为 `NO_PROCESSES`，不能证明进程限额。 |
| Nginx | 同一 `dump_audit` 无参数模式，只用于当前已运行、归属明确且未进入清理的 R08 run；`dump_process_limits()` 读取 master 和已配置的一或两个 worker，并复查 PID 集合一致性。 | 每个 PID 的 core soft/hard 都为 `0`。现有 `hardeningRequired` 在非零限额、管道、非零 Dumpable 或收集器活动时为 true；只有限额全零、非管道、Dumpable 全零且收集器不活动才返回 false。保留三态结果；字段缺失时不改判据，若无法补齐所需证据，记录未闭合。 |
| Python | [R07-A `readDumpLimits()`](../../../scripts/ops/r07a/real-azure.mjs) 通过只读 `dump-limits` 阶段绑定在运行中的容器 ID、启动时间和宿主 PID，核验归属、镜像、用户、命令、监听及读前后 PID；返回 Uvicorn 实际限额、Dumpable、宿主模式分类及 suid 值。 | soft/hard 为 `0`、非管道分类、`suidDumpable=0`；由宿主审计补上具体目标和收集器状态。该入口不单独证明所有子进程、服务状态、目录或持久化配置。 |
| Windows / Java | [R08-B `readWindowsDumpAudit(runPowerShell)`](../../../scripts/ops/r08b/windows-dump-audit.mjs) 复用 [R07-A `ps()`](../../../scripts/ops/r07a/real-runtime.mjs) 仅读 CIM 与注册表摘要；[R08-B `real-adapter.mjs`](../../../scripts/ops/r08b/real-adapter.mjs) 在 `PREFLIGHT` 记录 Windows 和 Linux 宿主，在 `A-Pre` 记录 `RUNNING_DUMP`，双 JVM 回执另有 `jvmHeapDumpDisabled`。 | Windows 仅保留状态、计数、MiB 及已知顶层 DumpType；缺值不推断每个应用的有效策略。Linux Java/MySQL 审核需绑定各自实际 PID；Windows 查询不能代验。 |

复用表中的只读采样能力，按批准后的独立最小窗口取证，不通过整套 `real-adapter` 流程取读数。特别是 `initAzure()` 的默认路径会启动正式容器及 SSH 隧道，不能当作只读入口。复用 Python 查询须处于获批的归属上下文；容器重建后以新的同轮身份锚定，不放松归属或 SSH 校验，也不把它当成原容器。读取失败、归属变化或输出缺失留作异常，禁止将其记作零；目录计数只代表采样点。

**另行批准的合成崩溃对照**：配置复核通过后，可在已获准的隔离 Linux VM，用一次性容器和无业务内容的最小进程触发一次预期原生崩溃。选择无端口、无网络、无模型、无凭证、无业务或宿主数据挂载、低资源且不自动重启的容器，确认归属和有效 `0:0` 后再触发；正式推理、Nginx、Java、MySQL 服务均不作为崩溃目标。不跑 JVM OOM，不引入真人、生产或共享资源。仅记录信号/退出结果、限额、宿主有效策略、容器可写目录和宿主收集器的条目计数差量及本轮相关事件摘要。异常、归属不明或发现新转储时停测、限制访问并保留脱敏异常记录，按授权处置，不读取或转移转储内容。清场只收回明确归属的测试容器及其临时资源。一次合成对照只验证所测路径，不证明其他崩溃路径或生产部署。

## 5. 变更前准入、分步执行及回滚

1. **建立同轮基线**：记录 VM/主机身份、授权范围、维护窗口与影响进程；确认无进行中测试，无共享、生产或归属不明服务。仅取证必要字段：实时与持久化 sysctl 及来源顺序，Apport/相关单元的状态、启用和触发方式，目录计数、Swap，现有 Compose 版本与镜像 ID、容器 ID/状态/启动时间/端口、资源与挂载策略、既有健康探针结果。保留旧定义和受限配置回退材料；不包含密钥内容、环境变量、完整 inspect 或渲染 Compose、请求体或向量。历史归档仅用于比对，不能替代即时基线。
2. **分别审批宿主和正式 Compose**：向 walker 与 Mabel 提交目标 VM、精确变更项、全宿主影响（包括失去故障转储诊断能力）、停机和潜在重启范围、验证项目及回滚步骤。取得二人对该 VM 的 sysctl/Apport 变更的明确授权，及对正式 Compose 停机重建的明确授权，逐项执行；未获授权的步骤保持 `NOT_STARTED`。持久化或 VM 重启也须在获批范围内。本 E0 文档不代替任一授权。
3. **分步变更和验收**：先离线审阅 Compose 和 Nginx 启动定义，只做不展开秘密的语法/静态核对；在批准后的窗口先将宿主修改及 Apport 策略逐项读回，再在一次性 Nginx 环境验证有效限额。只有宿主、临时容器核验通过且正式重建获批，才按旧状态记录停启需求，以同镜像、同资产、同权限与同回环绑定重建正式隔离容器。短时运行核对新 ID、实际 PID 限额、Swap、无额外监听、既有认证/健康和就绪探针，以及受影响链路的必要合成烟测；若验证范围涉及 Java 入口，只做代表性的失败关闭、密码及本人状态独立性检查。最后恢复批准的容器运行或停止状态，核实临时隧道、容器、网络、卷和监听已清场、外部资源与受保护路径未变化。重启或相关服务重载后再核对宿主策略未被覆盖；未进行时单列持久性未验证。不重跑 14 阶段。
4. **触发回滚与反查**：任何归属校验失败、策略未生效或被覆盖、探针回归、异常转储、外部资源变化均立即停止，并按受影响步骤逆序恢复。停止本轮探针、隧道及临时资源；将 Nginx 启动定义和 Compose 恢复到变更前版本，已重建的容器仅在获批范围用旧定义和固定镜像重建，记录恢复后的实际 ID，复核挂载、端口、健康探针及原运行/停止状态；恢复获批前的 Apport 配置和单元 active/启用状态、持久化 sysctl 来源及两项运行值，按来源顺序读回，防止服务动作再次覆盖。逐项与基线比较容器状态、宿主参数、服务状态和残留差量。若回滚会恢复已知转储风险，期间保持人脸数据路径关闭并继续隔离；无法确认恢复、归属不明或存在不应接触的文件时保留现场，标为 `BLOCKED` 并报告 walker、Mabel。

后续仅提交带时间点、范围、构建与容器身份、进程限额、宿主策略、探针结果及缺项的脱敏回执给独立复核。R08-C 转储验证不覆盖浏览器留存、生产备份、密钥处置或两人演练，不能据此推进 `CP-43`、`CP-44` 或任何 Gate。
