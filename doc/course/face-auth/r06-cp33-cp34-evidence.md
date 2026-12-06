# R06 · 跨实例竞态、时序与故障隔离（CP-33、CP-34）

施工分支 `personal/walker/face-auth/r06`；基线 `622b46f22d74047cf718f290b25138b7d74af9ec`。按 walker 方案 2 保持公共 v0.2 与候选 V4_022；两个真实人脸开关默认均为 false，Mock 仍限定在 `face-mock`。本轮停在 R07 前。

| 检查点 | 本轮 E0/E1 | 保留门禁 |
|---|---|---|
| CP-33 / F3-D | **PASS**：事务边界、连接池预算、同步屏障竞态、真实双应用 JVM + 共享 H2、防枚举合同与描述性时序。 | **BLOCKED**：真实 MySQL 8.4 InnoDB E2/E3、真实推理与目标代理下的并发及侧信道评估。 |
| CP-34 / F3-E | **PASS**：失败关闭、密码与核心业务回归、局部错误语义、日志与审计脱敏、Mock 隔离。 | **BLOCKED**：同类故障在获准隔离数据库、代理和推理运行环境的验证。 |

**G3 保持 BLOCKED。** 目标 MySQL 8.4 / InnoDB 的 E2/E3、真实 Java/Python 推理、目标代理拓扑和真人评测仍未获准执行。公共 v1.0 冻结仍待张蕊和团队确认。本轮未连接本机或共享 MySQL，未下载或运行模型权重，未使用真人样本。

## 事务与连接池审核

- `FaceChallengeTxService` 的本人和公开 T1 消费均通过独立 Spring Bean 的 `REQUIRES_NEW`；单次条件更新成功后，在同一 T1 读取挑战快照并提交。外层 `FaceLifecycleService` 与 `FaceLoginService` 无事务，在进入远程调用时不持有数据库资源。T2 从外层调用独立代理，失败不会撤销 T1 的消费结果。
- 生命周期 T2 原先使用数据源默认隔离级别；显式改为 `READ_COMMITTED + REQUIRES_NEW`，与既有登录 T2 对齐。保持 `sys_user → sys_role → ACTIVE face_template`；MySQL 角色使用 `FOR SHARE`，H2 用 `FOR UPDATE`。登记与更新把 T2 内已有会话撤销核验移到取得模板锁之后，避免模板锁等待延长核验与落库之间的距离。撤销检查仍以独立权威查询为准；这里不承诺在撤销查询已完成后发生的独立登出能让已进行中的 T2 回滚。
- `DurableRevocationTxExecutor` 权威读取使用 `NOT_SUPPORTED`。挂起 T2 不归还其锁/连接，权威读取需要额外主库连接。上线按每实例 `maximum-pool-size >= 2 × maxConcurrentT2 + baseline` 预算，余量覆盖过滤链、密码登录、限频、独立审计和后台任务。需约束并发上限；确认真实库容量前不能把连接池设为测试下限直接上线。现有枚举配置名是 `DURABLE_DB_REQUIRED`，即本轮使用的跨进程共享持久化 DB 模式；没有引入 `SHARED_DURABLE_DB` 配置别名。
- 实测回环 HTTP 在响应闩锁处等待时，Hikari 主库活跃数 **0**，挑战从独立连接可见为 `CONSUMED`。在最大池容量 4 下，对不同用户和角色并行发起两个登录 T2，拦截两个权威 SQL 取到物理连接后同步采样：**4 条活跃连接**（两个挂起的 T2、两个权威读取），两请求均 200，随后活跃数归零。
- 同步屏障覆盖同挑战单消费，登录推理期间的撤销、更新、账号停用、角色停用、升管理员、水位推进，在签发先提交时撤销不追溯影响原会话；本人登记、更新被竞争写入、撤销、登出、升管理员或同意版本变化抢先时 T2 拒绝，T1 仍消费。三路 update/revoke/login 同时放行的结果与成功事务审计的顺序一致，未观察到死锁；并不据此推断真实 InnoDB 压力下的死锁率。
- FAPI-02 在 JWT 过滤通过后仍有一次服务内撤销检查。该检查遇权威撤销存储故障时原先落入通用 500；现映射局部 `503 FACE_SERVICE_UNAVAILABLE`，不返回挑战，未改全局 JWT 过滤或密码登录。

## 双 JVM 与故障边界

双 JVM 用例将随机生成的专用测试密钥通过进程管道传递。H2 TCP 与推理替身绑定 `127.0.0.1`；H2 在测试 JVM 内以独立类加载器初始化绑定配置，`-ifExists` 只允许连接既有的专用内存库，子进程在 Spring 建连前核对 JDBC 目标和数据库模式。应用各有独立 PID、端口与实例 ID。流程以闩锁控制，既检查状态码，也检查共享库提交和审计；测试结束对 PID 与四个监听均有退出断言。

定向通过的进程样本：A PID `41768` / 端口 `8938`，B PID `42084` / 端口 `8939`，H2 TCP `12238`，假推理 HTTP `12232`。A 签发挑战，A/B 并发实际 HTTP 提交，实测 A 200、B 409 `CHALLENGE_INVALID`；只有一个请求进入推理，推理放行前能读到 T1 `CONSUMED`，仅产生一条成功审计。A 人脸登录成功后，B `/api/auth/me` 200、B 登出 200、A 立即 `/api/auth/me` 401。A 推理被闩锁阻塞时，B 撤销 200 且模板字节已清空，再放行 A，A 返回 401 `FACE_AUTH_FAILED` 且无 JWT。A 对同一规范用户名的五次提交计入共享限频，随后 B 返回 429，`Retry-After` 为 60 秒，B 的挑战仍 `ISSUED`。这是两应用进程共享 H2 的结果，不等价于两应用进程共享 MySQL 8.4 的行锁或隔离验证。

合并回归再次通过同一组操作：A PID `41560` / 端口 `9893`，B PID `16728` / 端口 `9900`，H2 TCP `12297`，假推理 HTTP `9699`。退出断言后，用 `Get-Process` 和 `Get-NetTCPConnection -State Listen` 独立复查，两 PID 和四个监听均无残留。定向通过和首次定向失败亦完成同类复查。未来真库应复用这些业务场景并配置单独获准的 MySQL 8.4 夹具；现有 H2 入口刻意拒绝所有其他 JDBC 目标。

故障矩阵区分两类依赖。面对人脸开关、推理配置或模板密钥故障，原密码会话及 RBAC、状态查询、本人撤销保持独立。限频存储或密钥不可用时需要节流的路由（包括本人撤销）按契约关闭；状态仍可查询，`faceServiceAvailable` 的计算本身不探测限频。共享权威 JWT 撤销库故障会让原密码签发和受保护路由也按既有规则关闭，不将其误报为只影响人脸。原复验错误 422、已失效 JWT 401、公开人脸拒绝 401 `FACE_AUTH_FAILED` 及服务故障 503 保留各自语义。

审计检查全 `operation_log`：人脸事件保留固定位点、类型、结果与允许的内部用户 ID；检查非必要审计列为空，公开失败不附用户 ID。对合成密码、JWT、挑战、请求帧、内部 token、向量片段、加密字段及原始 IP/UA 等标记检查日志和人脸审计。既有普通密码审计仍按原契约保存自己的来源信息，不属于人脸审计字段白名单。

## 防枚举评估口径

使用同一应用上下文、隔离 H2、MockMvc、有序合成帧和固定合成推理 PASS。有效已登记分匹配/不匹配两组，停用拆分用户与角色两组；其余为未知、未登记、已撤销和 `SYSTEM_ADMIN` 遗留模板。首次样本是启动完成后每组首请求对，应用 JVM、连接池和数据库已完成启动；不是独立 JVM 的八次冷启动。预热后按固定旋转次序交错各组，每轮计时分别覆盖公开挑战与提交，不把限频表的测试重置算入请求耗时。每组记录 32 次；单位毫秒，P50/P95 使用最近秩。

断言公开响应结构、TTL、策略及限频行为，不把计时变成通过条件；随机挑战的两个合法动作来自共同签发器。合成成功组含真实 JWT 签发及成功审计，不能用来检验失败路径之间的计时一致性。哑解密和比对仅补齐固定密码学工作量，账号/模板索引命中、行锁与冷缓存、JVM JIT/GC、调度和实际网络/代理均可能保留可见差异。无真人/代理证据，不宣称消除侧信道。

| 账号组 | 首次 FAPI-06 / 07（每项 n=1） | FAPI-06 预热后 min / P50 / P95 / max | FAPI-07 预热后 min / P50 / P95 / max | 预热后动作 左 / 右 |
|---|---:|---:|---:|---:|
| 已登记匹配 | 31.748 / 55.349 | 7.226 / 8.685 / 12.017 / 42.362 | 10.772 / 14.155 / 16.393 / 16.406 | 10 / 22 |
| 已登记不匹配 | 6.117 / 17.753 | 7.252 / 9.618 / 14.938 / 17.926 | 12.054 / 15.091 / 18.929 / 25.191 | 19 / 13 |
| 未知 | 6.094 / 11.248 | 7.255 / 8.808 / 11.537 / 13.490 | 11.080 / 13.053 / 15.842 / 18.298 | 17 / 15 |
| 未登记 | 5.636 / 12.193 | 7.449 / 9.183 / 11.245 / 11.540 | 12.155 / 14.551 / 20.558 / 21.530 | 17 / 15 |
| 已撤销 | 6.054 / 12.331 | 6.700 / 8.685 / 11.734 / 12.394 | 11.782 / 14.019 / 18.326 / 21.712 | 15 / 17 |
| 账号停用 | 6.440 / 14.073 | 7.180 / 9.219 / 11.638 / 14.702 | 11.971 / 14.538 / 17.531 / 21.100 | 16 / 16 |
| 角色停用 | 6.417 / 15.122 | 7.140 / 9.012 / 11.636 / 11.928 | 11.928 / 14.384 / 18.117 / 18.907 | 19 / 13 |
| 管理员有遗留模板 | 7.053 / 14.156 | 7.164 / 9.208 / 12.617 / 13.088 | 10.497 / 14.397 / 17.524 / 17.710 | 18 / 14 |

本次观测中，七个最终拒绝组的 FAPI-07 暖样本 P50 为 13.053–15.091 ms，P95 为 15.842–20.558 ms；组间有差异。这是描述统计，32 次抽样的摇头方向计数也不用于统计等价性判定。

## 复现

Windows 11 amd64，Oracle JDK 21.0.7（项目编译目标 Java 17），Maven 3.9.16。应用、H2 TCP 和假推理只用回环；H2 TCP 在测试 JVM 内运行，两个应用是独立 Java OS 子进程。既有认证回归含同进程的 Redis 测试替身，无外部 Redis。临时日志及 `target/surefire-reports/` 不入库。

```powershell
./mvnw.cmd -o '-Djdk.httpclient.disableRetryConnect=true' '-Dpopulation.datasource.replica.enabled=false' '-Dpopulation.redis.enabled=false' '-Dtest=FaceR06DualJvmTest' test

$face = 'com/wjx871/population/faceauth/**/*Test'
$auth = 'AuthRbacIntegrationTest,Phase11TokenRevocationTest,DurableAuthFilterAndWatermarkTest,TokenRevocationServiceConsistencyTest,S5A1StrictRevocationHttpIntegrationTest,ExportDataScopeAuditIntegrationTest'
$core = 'Phase08PersonIdentityIntegrationTest,PersonRegionOwnershipAuditIntegrationTest,Phase08HouseholdMasterDataIntegrationTest,Issue15HouseholdDateBoundaryIntegrationTest,Phase12ApplicationReturnIntegrationTest,Issue62ApplicationApprovalRegionScopeIntegrationTest'
mvn -o '-Djdk.httpclient.disableRetryConnect=true' '-Dpopulation.datasource.replica.enabled=false' '-Dpopulation.redis.enabled=false' "-Dtest=$face,$auth,$core" test
git diff --check -- src doc
```

定向双 JVM 复测：退出码 0，1 通过、0 失败、0 错误、0 跳过（用例 38.81 秒）。开发时的首次定向运行在测试断言发现测试进程实例标识配置分属两处，两个子进程及端口已回收；补齐专用实例 ID 后复测通过。更早一次合并编译发现测试局部变量名遮挡 `java.util`，改名后消除，未执行测试。两项均未改动既有撤销实现。

合并回归：退出码 0，`BUILD SUCCESS`（5 分 28 秒），**386 通过 / 0 失败 / 0 错误 / 0 跳过**。JaCoCo 未生成执行数据报告，不记覆盖率指标。

| 分组 | 通过 | 明细 |
|---|---:|---|
| R06 新增 | 34 | `FaceR06TransactionRaceTest` 20；`FaceR06DualJvmTest` 1；`FaceR06AccountConsistencyTest` 3；`FaceR06FailureIsolationTest` 10。 |
| 既有人脸 | 196 | 含私有回环合同 45（断连、时限、畸形 JSON、NaN、版本不符、私有 401、提前 503 等）、Mock HTTP/守卫/情景 47、挑战与限频、加密、生命周期和登录。 |
| 既有认证、RBAC、撤销及审计 | 91 | `AuthRbacIntegrationTest` 19、`Phase11TokenRevocationTest` 6、`DurableAuthFilterAndWatermarkTest` 7、`TokenRevocationServiceConsistencyTest` 18、`S5A1StrictRevocationHttpIntegrationTest` 23、`ExportDataScopeAuditIntegrationTest` 18。 |
| 代表性核心业务 | 65 | 人员身份 6、归属与审计 1、户籍主数据 24、户籍日期约束 24、审批退回 8、审批区域范围 2。 |

E0：`git diff --check -- src doc`、授权路径和新增文件行尾检查、无已暂存差异以及分支基线检查均通过。修改 3 个已跟踪文件、新增 6 个文件，均在 R06 范围内；既有 `.gitignore`、`scripts/windows/start_all.bat`、`.agent-teams/` 保留。本轮未提交、推送、切分支或修改 Git 配置。
