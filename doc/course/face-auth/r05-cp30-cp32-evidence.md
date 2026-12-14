# R05 · 共用 JWT、公开挑战与 1:1 人脸登录（CP-30 至 CP-32）

日期：2026-12-06（北京时间）。施工分支 `personal/walker/face-auth/r05`，基线 `919a06b3023c0c6bf87d42913f975e0366fb12a6`。按 walker 方案 2 使用公共 v0.2 与候选 V4_022。两个业务开关默认均为 false。隔离 `face-mock` 保留七条路由；正常 Profile 不能通过请求参数或头进入 Mock。

| 检查点 | 本轮 E0/E1 | 仍需验证 |
|---|---|---|
| CP-30 / F3-A：共用签发 | 密码与人脸成功后复用权限、区域数据范围解析、撤销存储预检及水位、既有 JWT 与 `LoginVO`，沿用原登出。H2 验证受保护路由及回滚。 | 当前轮未运行实际共享撤销存储和双 JVM 屏障测试。 |
| CP-31 / F3-B：公开挑战 | 同一个签发器生成随机动作、TTL 和采集策略；按传输对端和规范化用户名独立限频。H2 测试对照账号状态和内部模板快照。 | 真实 MySQL 8.4 E2、目标代理拓扑和多分布时序评估 **BLOCKED**。 |
| CP-32 / F3-C：公开 1:1 登录 | H2/MockMvc + 合成推理替身核验 T1、无事务推理边界、T2 锁序与版本复核、比对及拒绝、提交后返回 JWT。已验收的私有 HTTP 合同纳入回归。 | 真实 Java/Python 推理链路、授权模型及样本、真实 MySQL/InnoDB 8.4 E2、R06 双 JVM 竞态与时序测试 **BLOCKED**。 |
| CP-01：公共接口冻结 | D-01 及两个接口说明已更新，仍按 v0.2 候选。 | 公共 v1.0 待张蕊与团队确认。 |

**G3 保持 BLOCKED。** 本轮没有连接本机 MySQL84、任何共享 MySQL 或真实推理服务，没有下载或运行模型。真实 E2 需获准隔离库及赵书亚确认 V4_022；真实推理需获准模型、样本和 CPU 环境。没有实测真人识别率，也未改变生产路由的上线状态。

## 共用签发与锁内提交

- 密码登录保留原前置校验、失败与成功审计、异常消息及客户端 IP 行为。`AuthService.issueVerifiedLogin` 使用原账号与角色条件、权限及区域树、撤销门禁和水位检查，并更新最近登录、构造原响应。原 `logout`、当前用户加载和 JWT 基础设施没有改动。D-01 按现有 `jti` 撤销方式修正说明。
- 人脸路径只锁按规范化用户名找到的单一账号，不查询其他账号的特征。`READ_COMMITTED` T2 依次锁用户、角色（MySQL `FOR SHARE` / H2 `FOR UPDATE`）和有效模板，再检查可用性、锁内账号和角色、挑战快照与三组算法版本。授权投影与签发在锁内完成。同事务写固定路径的 `FACE_LOGIN_SUCCESS`；提交完成后才返回 `LoginVO`。撤销存储、水位或审计异常不返回 JWT，T2 写入回滚，且不恢复已消费挑战。人脸成功更新 `last_login_time`，原始客户端 IP 不写入 `last_login_ip`。
- 比对使用有效模板 AES-GCM 解密及 128 维双精度余弦，默认阈值 `0.40` 为候选，未用真人数据校准。不合格路径执行同样的解密算法和 128 维余弦，使用进程启动时生成的独立临时哑密钥和合成单位向量，不落库且结果不放行。哑比对只对齐指定密码学工作量；数据库锁与行命中、异常路径、JVM 预热或网络仍可能产生时差，尚无分布测试证据。

## 挑战、限频及公开拒绝

- FAPI-06 与 FAPI-07 均在读取账号状态之前执行各自的双维限频。用户名按既有接口要求 trim；挑战绑定和 1:1 人脸匹配使用精确文本，避免数据库排序规则的同义拼写落入不同用户限频桶。前置用户名绑定查询不取账号信息，随后原子 UPDATE 仍约束挑战 ID、用途、用户名、有效期与状态；过期复核保持当前行锁读。对端地址来自 servlet `getRemoteAddr()`，不读取客户端转发头。
- FAPI-06 对未知、未登记、撤销、停用、受限和可用账号走同一随机签发路径；合格用户名与有效模板才有内部快照，快照不进入响应。测试比较结构、TTL、采集策略和合法动作值，不据此声称测得真实环境时延分布。
- FAPI-07 的 T1 先独立提交、释放事务和连接，再进入推理。视觉 422 先于 T2 账号准入；视觉通过后，不合格账号、快照或算法版本不合格、低相似度统一使用 `401 FACE_AUTH_FAILED`。拒绝审计不带用户 ID；成功审计只有内部用户 ID、固定类别及路径，不记录密码、原始 IP、UA、用户名、JWT、挑战、图像、向量或比分。明文参照向量在比较后清零，外层在成功或失败时清零私有推理特征。

## 复现

Windows 11 x64、Oracle JDK 21.0.7（项目 Java release 17）、Maven 3.9.16。测试使用 H2 内存库（MySQL 模式）、MockMvc、回环 Tomcat 和既有回环推理假 HTTP 服务；没有真实模型权重、真实 MySQL、Redis 或真人样本。

```powershell
$tests = 'FaceLoginChallengeIntegrationTest,FaceLoginIntegrationTest,FaceChallengeTxServiceTest'
mvn -o "-Djdk.httpclient.disableRetryConnect=true" "-Dpopulation.datasource.replica.enabled=false" "-Dpopulation.redis.enabled=false" "-Dtest=$tests" test

$tests = 'com/wjx871/population/faceauth/**/*Test,AuthRbacIntegrationTest,Phase11TokenRevocationTest,DurableAuthFilterAndWatermarkTest,TokenRevocationServiceConsistencyTest,S5A1StrictRevocationHttpIntegrationTest,ExportDataScopeAuditIntegrationTest'
mvn -o "-Djdk.httpclient.disableRetryConnect=true" "-Dpopulation.datasource.replica.enabled=false" "-Dpopulation.redis.enabled=false" "-Dtest=$tests" test
```

第一条（最终整理前定向运行）退出码 0：**51 通过 / 0 失败 / 0 错误 / 0 跳过**，包括公开挑战 13 项、公开登录 30 项、挑战事务 8 项。临时日志不入库，结果可按上述命令离线复现；本地明细在 `target/surefire-reports/`。

第二条（最终整组）退出码 0，`BUILD SUCCESS`：**287 通过 / 0 失败 / 0 错误 / 0 跳过**。其中人脸测试 196 项（比 R04 增加 53 项），既有认证、RBAC、撤销和数据范围审计基线 91 项。CP-30、CP-31、CP-32 的 E0/E1 均通过。

| 分组 | 测试类 | 通过 |
|---|---|---:|
| R05 | FaceAuthPropertiesTest | 6 |
| R05 | FaceLoginChallengeIntegrationTest | 13 |
| R05 | FaceLoginIntegrationTest | 30 |
| R05 | FaceLoginTxServiceTest | 3 |
| 人脸回归 | FaceChallengeTxServiceTest | 8 |
| 人脸回归 | FaceTemplateCryptoServiceTest | 6 |
| 人脸回归 | FaceAuthHttpIntegrationTest | 11 |
| 人脸回归 | FaceLifecycleIntegrationTest | 16 |
| 人脸回归 | FaceMockHttpIntegrationTest | 1 |
| 人脸回归 | FaceMockIsolationGuardTest | 17 |
| 人脸回归 | FaceMockShellTest | 29 |
| 人脸回归 | FaceRevokeWithoutInferenceTest | 1 |
| 人脸回归 | HttpFaceInferenceClientTest | 45 |
| 人脸回归 | FaceMultipartServletTest | 5 |
| 人脸回归 | FaceRateLimitIntegrationTest | 5 |
| 认证基线 | AuthRbacIntegrationTest | 19 |
| 认证基线 | ExportDataScopeAuditIntegrationTest | 18 |
| 认证基线 | DurableAuthFilterAndWatermarkTest | 7 |
| 认证基线 | Phase11TokenRevocationTest | 6 |
| 认证基线 | S5A1StrictRevocationHttpIntegrationTest | 23 |
| 认证基线 | TokenRevocationServiceConsistencyTest | 18 |

E0：`git diff --check -- src doc/api` 退出码 0；新增文件未见行尾空白。检查分支、基线、索引为空、授权路径、应用配置仅追加阈值、无人脸 `@ReplicaRead`。18 个已跟踪修改和 9 个新增文件均在 R05 范围内；原有 `.gitignore`、`scripts/windows/start_all.bat`、`.agent-teams/` 保留。没有提交、推送、切分支或修改 Git 配置。
