# R03 · Java 底座与隔离 Mock 七路由证据（CP-20～CP-22）

记录日期：2026-12-06（北京时间）。施工分支 `personal/walker/face-auth/r03`，基线 `5ce2b08500ce09897af39c44e01cda262e1d7632`。团队基线仍为 `ad388e2f9e8c376cd035712597f607ee72cece22`；第一阶段只读快照仍为 `d6b0b87b74af7a413214d7da9dd30b075cec882b`。

本轮按 walker 授权以公共 v0.2 候选和候选 V4_022 施工。未连接本机 MySQL84 或其他 MySQL 实例，未调用共享库、Redis 或推理服务，未安装依赖，未改动 R00～R02 成果，也未提交、推送或切分支。默认 `face.auth.enabled=false`。

## 检查点与责任方

| 检查点／产物 | 状态 | 已验证 | 阻塞依赖／责任方 |
|---|---|---|---|
| CP-20 / F2-A，四表候选、H2 等价和 Mapper | E0/E1 PASS，E2 BLOCKED | [候选迁移](../../database/migrations/V4_022_face_auth_core.sql) 与 R00 §4 SQL 138 行一致；无 `USE`；H2 全量初始化、模板唯一性、CHECK 和挑战/限频 SQL 通过。 | 赵书亚确认迁移号与批准隔离 MySQL 8.4；届时验证新 schema 初始化、V4_021 升级、guard、受控重跑、生成列、CHECK 和 InnoDB 并发。 |
| CP-21 / F2-B，AES-256-GCM 和 FAPI-01 | E0/E1 PASS，E2 BLOCKED | 128 维向量严格校验、分离密文/nonce/tag、AAD 与轮换、防篡改；本人状态矩阵、L3 APPROVER 不受限、存储失败、服务关闭/管理员仍可见撤销能力。 | 同上，需核对真实 DATETIME(3) 的 UTC 约定、迁移部署和密钥管理。撤销真实写库不在本轮。 |
| CP-22 / F2-C，FAPI-02/T1/共享限频/Mock | E0/E1 PASS，E2 BLOCKED | H2 并发挑战单赢家、独立提交与清理；跨服务实例多维限频、冷却、故障关闭；正常五个壳返回 503；隔离 Mock、真实 JWT、原登出、真实本机 Tomcat 的上传传输。 | 未获准 MySQL 8.4 时，InnoDB 锁、回滚/并发时基、用户名排序规则等价以及清理负载保持 BLOCKED。前端实联调及部署代理链路另行验收。 |
| CP-01 / 公共 v1.0 冻结 | BLOCKED | [接口文档](../../api/face-auth-api.md) 明确使用公共 v0.2 候选。 | 张蕊与后端共同确认 v1.0；确认前不得称接口已冻结。 |

**不宣告 G2 PASS。** 本轮仅有真实状态/密码复验底座、可复用持久化组件和隔离联调壳；未实现正常 Profile 的登记、更新、撤销、公开挑战业务编排或人脸签发。

## 实现与验证边界

- MySQL 候选原样保留 `v4_022_face_auth_preflight`、`@r00_expected_schema` 和既有四表续跑的 `@r00_verified_existing = 1` 门禁。只在授权隔离库按 R00 §4 的预检、先验结构核对、前向修复方案执行，不回退团队迁移。R00 候选的本人挑战 CHECK 约束不单独强制 `user_id IS NOT NULL`；本轮签发和消费服务都要求合法本人 ID，这项 DDL 约束是否加严由赵书亚/团队在 E2 前复核。
- 人脸入口和服务不使用 `@ReplicaRead`，通过既有默认主库路由。后续调用入口不得放在副本路由上下文。挑战与限频 MySQL 使用主库 `UTC_TIMESTAMP(3)`；模板状态把 DATETIME(3) 解释为 UTC 本地时间，再转 Unix 毫秒。授权环境需核对主库会话 `time_zone='+00:00'` 与 JDBC 往返。未改既有全局 datasource URL。H2 的挑战使用 UTC 表达式；限频在各 SQL 语句之间统一使用 H2 自身时基，不宣称已经证明 MySQL 时区行为。
- 密钥配置：`FACE_TEMPLATE_KEY_VERSION` 与 `FACE_TEMPLATE_MASTER_KEY`（32 字节，标准 Base64 或 64 位十六进制）；`FACE_TEMPLATE_PREVIOUS_KEYS` 可显式加旧版 `版本=密钥` 多项，仅用于读取。AES-GCM 分离 512 B 密文、12 B 随机 nonce、16 B tag。AAD v1 按固定字段顺序用大端 32-bit 长度前缀编码；用户 ID 为大端 64-bit，其他字段为 UTF-8。密钥缺失或错误使相关加密操作失败关闭，不影响原密码登录。
- 限频使用另一独立的 32 字节 Base64 `FACE_RATE_LIMIT_KEY`，作用域均使用带域分离的 HMAC-SHA256；不保留明文 IP/用户名。候选 60 秒固定窗，允许次数为复验/撤销 5、登录挑战 IP/账号 30/10、登录尝试 IP/账号 20/5；首次超限冻结 60 秒（不早于窗口结尾），重复拒绝不延期。复验先独立保留一次额度，成功和错误密码都计数，无法绕过并发限额。多键按 HMAC 字节顺序处理。未来公开路由须使用可信来源 IP、与真实库排序规则一致的限频主体，并用 E2 排除等价账号输入绕过。
- 本人复验成功让挑战与脱敏审计同事务提交；挑战 T1 消费是独立短事务，同主体/会话/用途的已过期记录才返回 410。落库只存挑战摘要。本轮提供每批最多 500 的挑战标记及留存清理、限频过期清理入口，未启用操作正式表的后台任务；授权部署再指定单一调度者。后续 T2 才写入有效模板、正式同意凭证或撤销状态。
- 上传真实 Tomcat 测试使用本机回环、内存合成签名字节和专用临时目录：同一配置下普通上传确实写临时文件，三条人脸 POST 的有效请求、畸形请求和超过 3 MiB 的分块请求均未创建上传临时文件。三条人脸 POST 用有界原始流读取，禁用 Servlet 隐式 multipart 参数访问；全局 10 MB 配置未改。只证实媒体类型、JPEG 签名、帧序和传输边界，未证实代理层、完整 JPEG 解码、像素尺寸或模型行为。
- Mock 的状态/挑战在进程内存，启动守卫早于普通 Bean 拒绝生产 Profile、外部 DB、默认签名密钥、非回环和未独立启用的配置。Mock 登录使用独立密钥签发给 H2 合成账号，原 JWT 过滤和登出仍生效；不写人脸四表。M01～M14 含前端行为或代理故障的部分按接口文档复测，Java 只验证服务端观测点。

## 离线 Maven（E1）

Windows 11 x64；Oracle JDK 21.0.7（项目 Java release 17）；Apache Maven 3.9.16；Spring Boot 3.5.3；Tomcat 10.1.42。测试只用 H2 `MODE=MySQL`、MockMvc 和本机临时 Tomcat。未配置任何 MySQL 测试连接。

```powershell
$tests = 'com/wjx871/population/faceauth/**/*Test,AuthRbacIntegrationTest,Phase11TokenRevocationTest,DurableAuthFilterAndWatermarkTest,TokenRevocationServiceConsistencyTest,S5A1StrictRevocationHttpIntegrationTest,ExportDataScopeAuditIntegrationTest'
mvn -o "-Dpopulation.datasource.replica.enabled=false" "-Dpopulation.redis.enabled=false" "-Dtest=$tests" test
mvn -o "-Dpopulation.datasource.replica.enabled=false" "-Dpopulation.redis.enabled=false" "-Dtest=FaceTemplateCryptoServiceTest,FaceMockHttpIntegrationTest,FaceMockShellTest" test
```

整组退出码 0，`BUILD SUCCESS`，总计 **172 通过 / 0 失败 / 0 错误 / 0 跳过**。补充复测同为退出码 0，**35 通过 / 0 失败 / 0 错误 / 0 跳过**，覆盖 Hex 密钥轮换、隔离登出后重新登录及 Mock 场景。测试报告由 Surefire 在本地 `target/surefire-reports/` 生成，临时日志与测试令牌不入库。初次调试构建曾非零：并行写入期间读取了旧限频产物，另有请求断言未区分非法 query 和合法 Mock 头；完整重跑还发现 MockMvc 自动补入 UTF-8 charset，已对齐入口约定并复跑通过。

另按接口文档的启动命令进行本机冒烟，追加 `--server.port=0` 并禁用副本与 Redis。实际仅监听回环，加载专用 H2；公开 LOGIN 挑战返回 HTTP 200 和默认 `6/500/8`，核验退出码 0，临时进程已停止。

| 组 | 测试类 | 通过 | 失败/错误/跳过 |
|---|---|---:|---|
| R03 | FaceChallengeTxServiceTest | 8 | 0 / 0 / 0 |
| R03 | FaceTemplateCryptoServiceTest | 5 | 0 / 0 / 0 |
| R03 | FaceAuthHttpIntegrationTest | 11 | 0 / 0 / 0 |
| R03 | FaceMockHttpIntegrationTest | 1 | 0 / 0 / 0 |
| R03 | FaceMockIsolationGuardTest | 17 | 0 / 0 / 0 |
| R03 | FaceMockShellTest | 29 | 0 / 0 / 0 |
| R03 | FaceMultipartServletTest | 5 | 0 / 0 / 0 |
| R03 | FaceRateLimitIntegrationTest | 5 | 0 / 0 / 0 |
| **R03 合计** | | **81** | **0 / 0 / 0** |
| 基线 | AuthRbacIntegrationTest | 19 | 0 / 0 / 0 |
| 基线 | Phase11TokenRevocationTest | 6 | 0 / 0 / 0 |
| 基线 | DurableAuthFilterAndWatermarkTest | 7 | 0 / 0 / 0 |
| 基线 | TokenRevocationServiceConsistencyTest | 18 | 0 / 0 / 0 |
| 基线 | S5A1StrictRevocationHttpIntegrationTest | 23 | 0 / 0 / 0 |
| 基线 | ExportDataScopeAuditIntegrationTest | 18 | 0 / 0 / 0 |
| **基线合计** | | **91** | **0 / 0 / 0** |

## 静态核对（E0）

逐行比对候选 SQL 与 R00 原文，核对四表、无 `USE`、H2 schema 与应用配置仅追加、未使用副本注解；核对受保护路径与分支基线，`git diff --check -- src` 退出码 0。改动仅在 R03 授权清单。原有 `.gitignore`、`scripts/windows/start_all.bat`、`.agent-teams/` 保留。
