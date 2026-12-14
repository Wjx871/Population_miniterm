# 邑循 · 人脸认证 F0 施工契约包（R00）

状态：**R00 静态/E1 契约包已验收（2026-12-06）；2026-12-07 决策同步：公共接口契约正式按原 v0.2 全部内容冻结为 v1.0（`CP-01` E0 PASS），团队协作边界已校正；`G0` 仍未整体放行（尚缺真实隔离环境、MySQL 8.4 基线 E2 与真实模型许可实核）**。本文保留 R00 基准日静态事实与回归记录，并同步最新冻结与责任归属。

## §1 基线核验、分支治理与既有回归（CP-00）

| 引用 | 核验值及权限 |
| --- | --- |
| `origin/integration/20261116-yixun` | `ad388e2f9e8c376cd035712597f607ee72cece22`；远端及本地引用一致，团队只读 |
| `origin/snapshot/20261103-pre-course-upgrade-backend` | `d6b0b87b74af7a413214d7da9dd30b075cec882b`；远端及本地引用一致，永久只读 |
| `personal/walker/face-auth/integration` | 本地指向团队基准；本轮不得在其上施工或整合 |
| `personal/walker/face-auth/r00` | 本地签出且 HEAD 与基准一致；各轮命名 `personal/walker/face-auth/r00`～`r09` |

施工 Agent 不提交、不推送、不切换、创建、合并或删除分支，不改 Git 配置，不清理本地现场。仅允许本文与两份夹具；现有 `.gitignore`、`scripts/windows/start_all.bat`、`.agent-teams/`、被忽略的 `AGENTS.md`、`GEMINI.md`、`专业工程实训/` 保留。指挥 Agent 独立复核后负责施工分支提交及精确推送；王家兴负责团队整合确认，不以本记录代替授权。

以下行号对应基准 SHA，核验等级 E0。Java 路径以 `src/main/java/com/wjx871/population/` 为根，XML 以 `src/main/resources/mapper/` 为根。

| 路径、定位 | 已确认事实与后续约束 |
| --- | --- |
| `auth/AuthController.java:17–39`（`login/me/logout`） | `/api/auth` 下 POST login、GET me、POST logout；后二者要求认证。登录、本人信息分别返回 `ApiResponse<LoginVO>`、`ApiResponse<UserVO>`。 |
| `auth/AuthService.java:35–62,64–87,89–139`（`login/loadUser/loadUserById/logout/toAuthenticatedUser`） | 密码登录检查密码、账号和角色，执行签发前存储检查与签发后水位验证，再更新最后登录和写审计；用户加载查角色、权限与数据范围。退出解析当前 Bearer、校验主体并按 jti/失效时间撤销，撤销完成后才尝试写 LOGOUT 审计。 |
| `auth/AuthMapper.java:9–20`、`AuthMapper.xml:25–51,53–83` | `selectByUsername/selectByUserId` 读 `sys_user` JOIN `sys_role`，权限使用 `sys_role_permission` 等；`updateLastLogin` 写 `sys_user`。审计另走 `OperationLogMapper.xml:4–12` 写 `operation_log`。分轮任务包的 `system_user` 为笔误；`SystemUser` 是 Java 实体。 |
| `auth/SystemUser.java:10`、`LoginDTO.java:5–14`、`LoginVO.java:3`、`UserVO.java:8–26` | 实体含密码散列、账号/角色状态；登录输入 username/password 非空。输出复用 token/tokenType/expiresIn/user；UserVO 含岗位权限、地区与数据范围等，不暴露密码散列。 |
| `common/ApiResponse.java:9–32`、`BusinessException.java:5–15`、`GlobalExceptionHandler.java:36–99,119` | 包络 `int code/message/data/timestamp`；业务异常携带 HTTP 状态，fail 的 data 为 null；FaceError 只由人脸局部处理产生，包括 413 与安全过滤器非 FaceError 的兼容。 |
| `security/SecurityConfig.java:25–46` | 现仅放行既有登录/健康等明确路径，`/api/**` 其余需认证；无状态、JWT 过滤链、BCrypt。未来仅增加两个明确的 POST 公共路径，不放开前缀。 |
| `security/JwtService.java:22,47–78`、`JwtAuthenticationFilter.java:37–76`、`AuthenticatedUser.java:10–27,43–60` | JWT 带 jti/签发/过期时间；过滤器先查撤销再加载当前主体，过期/撤销/无效返回身份失败，存储故障可返回 503；权限与角色不以客户端声明决定。 |
| `security/TokenRevocationService.java:73–124,126–232,235–342` | 存在本地、严格共享 Redis、持久化 DB 三种模式；严格模式遇存储故障失败关闭，持久化模式以可信 DB 水位/撤销记录为权威，Redis 只作加速。本地模式不等价于跨实例立即撤销。 |
| `audit/OperationLogService.java:19–59`、`OperationLogMapper.xml:4–12` | `record` 是独立事务、尽力审计；`recordTransactional` 要求调用方事务且写入异常向上传播，现会写 IP/UA，不能原样套用到只允许脱敏人脸审计的路径。落库字段含 user_id、operation_type/result/time、module_name、request_path/method、error_message、ip_address、user_agent、detail；log_id/time 由数据库生成。 |
| `src/main/resources/application.properties:16,48,58–59,75,110–116`；`dataops/ReplicaReadAspect.java:14–30`、`DataSourceConfiguration.java:18–47`、`ReadWriteDataSource.java:31–48` | 副本可选，默认关闭，默认主库；`@ReplicaRead` 显式选副本，连接故障回主，持久撤销执行器显式回主。全局 multipart 单件/总量默认 10 MB，人脸须独立收紧且不修改全局。JWT 默认 SINGLE_INSTANCE_LOCAL，Redis 默认关闭。政策 Python 适配默认关闭，配置有 MOCK/HTTP 方式、地址、独立超时；人脸服务仿其配置风格，独立运行。 |
| `doc/database/population_miniterm.sql:24–35,52–70,307–325`；`doc/database/migrations/V4_001_system_auth_rbac.sql:1–8,83–103` | 初始 SQL 才是 `sys_user.user_id`、`sys_role.role_id`、`operation_log.log_id` 的建表来源：均是有符号 `BIGINT` 自增主键；`operation_log.user_id` 为可空 BIGINT 外键。V4_001 增量扩认证/审计字段，不重建这三个主键。 |
| `doc/database/migrations/`；`V4_020_jwt_revocation.sql:6,29–69,267–304` | 基准整目录 V4_001～V4_021 连号，最高 `V4_021_floating_statistics_index.sql`。V4_020 由连接选择 schema，无硬编码 USE，以 procedure + SIGNAL 拦截不合法目标/结构，再执行增量 DDL。 |
| `doc/api/auth-rbac-api.md:48`；`doc/api/backend-api-index.md:7,19` | **差异单 D-01，待 F3/R05 张锦源同步**：第 48 行说无黑名单、旧 token 到期前可用；实现已主动撤销并由过滤链拦截，实际持久性/跨实例范围取决于模式。索引仍引用该说明，原密码登录、退出路径未变。不能据旧说明推导实现，也不可由 R00 改 API 文档。 |
| `doc/deployment/deployment-guide.md`、`doc/deployment/backend-v1-deployment.md`、`services/ocr/{README.md,Dockerfile,app.py}`（Dockerfile:1–10，app.py:104–112） | 部署手册位于 doc/deployment；已有独立 Python 服务在 services/ocr，容器有独立端口与健康/识别路由。候选人脸服务独立放 services/face-auth，不复用 OCR 对外/provider 行为，也不改 OCR、RAG。 |
| `frontend/src/api/auth.js:3–8`、`api/request.js:7–25,43–84`、`stores/user.js:8–75`、`router/routes.js:10–15`、`router/index.js:24–30`（均在 frontend/src） | baseURL 默认 /api，调用传 /auth/login 等相对路径。现请求拦截器有 token 就加 Bearer，FormData 移除默认 Content-Type；响应体 code=401 和 HTTP 401 均清会话、提示并跳 /login。Pinia + 按标签页 sessionStorage（population_user_v2）保存登录态；路由守卫根据现有登录态及权限处理跳转。待张蕊联调公共人脸例外，见 §2。 |

施工输入来自 `专业工程实训/第二阶段/` 下《邑循第二阶段_人脸认证功能设计说明书_v1.1.md》（§7–9/11，范围与 AC），《邑循第二阶段_人脸认证前后端接口契约_v0.2.md》（§2–15，公共草案），《邑循第二阶段_个人后端总体开发路线图与检查点_v1.1.md》（§3 F0、§5、§7.2，门禁与证据）和《邑循第二阶段_个人后端Agent分轮施工任务包_v1.0.md》（§2、§3 R00，轮次授权）。四者均只读。返工复核用脚本对照基准提交及工作区逐一检查本文的 38 处文件引用（58 个行号范围，含文内简写和下方 E2 引用），文件均存在、引用均未越界。

### 既有回归（基准提交）

2026-12-06（Asia/Shanghai），Windows 11 x64（Maven 报告系统版本 10.0），Oracle JDK 21.0.7 LTS、Maven 3.9.16、项目编译目标 Java 17、Spring Boot 3.5.3。用 `git archive --format=zip --output=<临时目录>/baseline.zip ad388e2f9e8c376cd035712597f607ee72cece22` 导出，再用 Expand-Archive 解包，在临时副本离线执行，保留工作区原有 target。H2 内存与 Redis 替身；副本显式禁用，真实 Redis 开关 `population.redis.enabled` 默认关闭，未发现环境覆盖。下面实际命令的 `population.cache.enabled` 参数不是 Redis 开关，不以它作为隔离证据。

```powershell
java -version
mvn -version
mvn -o test "-Dtest=AuthRbacIntegrationTest,Phase11TokenRevocationTest,DurableAuthFilterAndWatermarkTest,TokenRevocationServiceConsistencyTest,S5A1StrictRevocationHttpIntegrationTest,ExportDataScopeAuditIntegrationTest" "-Dpopulation.datasource.replica.enabled=false" "-Dpopulation.cache.enabled=false"
```

| 测试 | 通过 | 失败 | 错误 | 跳过 |
| --- | ---: | ---: | ---: | ---: |
| AuthRbacIntegrationTest | 19 | 0 | 0 | 0 |
| ExportDataScopeAuditIntegrationTest | 18 | 0 | 0 | 0 |
| DurableAuthFilterAndWatermarkTest | 7 | 0 | 0 | 0 |
| Phase11TokenRevocationTest | 6 | 0 | 0 | 0 |
| S5A1StrictRevocationHttpIntegrationTest | 23 | 0 | 0 | 0 |
| TokenRevocationServiceConsistencyTest | 18 | 0 | 0 | 0 |
| **E1 合计，Maven 退出 0 / BUILD SUCCESS** | **91** | **0** | **0** | **0** |

**第二次复测（2026-12-06，R00 独立验收返工）**：同一基准 SHA 重新导出到独立临时副本，沿用上述 Windows 11、JDK 21.0.7、Maven 3.9.16 环境。使用有效的 Redis 开关（与副本开关都显式关闭），离线运行同一组测试：

```powershell
mvn -o test "-Dtest=AuthRbacIntegrationTest,Phase11TokenRevocationTest,DurableAuthFilterAndWatermarkTest,TokenRevocationServiceConsistencyTest,S5A1StrictRevocationHttpIntegrationTest,ExportDataScopeAuditIntegrationTest" "-Dpopulation.datasource.replica.enabled=false" "-Dpopulation.redis.enabled=false"
```

E1 实测：Maven 退出码 **0**（BUILD SUCCESS），**91 通过 / 0 失败 / 0 错误 / 0 跳过**；上表六类的通过数逐项不变。

证据与离线复现：在本机任取一个空的临时目录，按上述基准 SHA 导出源码 ZIP 并用 Expand-Archive 解包到 `baseline/`，进入副本目录执行列出的 Maven 命令（需本机已有依赖缓存）。可将输出重定向到副本外的 `e1-maven.log`，各类测试报告位于副本的 `target/surefire-reports/`。本地临时日志及测试报告不纳入 Git。上述结果覆盖现有密码认证、UserVO/RBAC、导出数据范围与撤销；不计作真实持久化/MySQL 并发或人脸验证。

E2：`DurableRevocationMySql84IT`（:129–171）及 `DurableAuthStep2MySql84IT`（:73–81,177–231）需要受控 loopback 专用 `issue64_test_…` 库、独立账号、非默认端口（`ISSUE64_MYSQL84_DB_URL/USERNAME/PASSWORD`，后一类另有 JVM 属性路径）。本轮无已部署隔离库，状态 **BLOCKED**；未执行，未连接，不将未执行记作跳过。由张锦源自主规划并搭建独立隔离 MySQL 8.4 环境后运行（严禁连接团队共享数据库）。

## §2 公共接口契约 v1.0 冻结跟踪（CP-01）

**2026-12-07 已冻结为公共接口契约 v1.0（沿用原 v0.2 全部路径、字段、状态、错误码、上传与前端交互语义，确认无异议；无需继续等待张蕊接口确认）。** 下表保留 §15 九项核对结果，区分“已冻结接口契约”与“仍待 PoC/真机实测的参数及未来团队集成事项”。

| §15 | 已冻结的 v1.0 契约语义 | 后续实测 / 团队集成备注 |
| --- | --- | --- |
| 1 | 七个路径/方法/Bearer，复用 ApiResponse/LoginVO，见下表。 | 已按 v1.0 冻结。 |
| 2 | FaceStatus 状态/能力、Unix 毫秒、同意版本/文本后端下发；TTL 与 retry 秒。 | 字段契约已冻结；同意文本/留存周期按配置项管理，最终团队集成时对齐。 |
| 3 | JSON/multipart 保留字段和有序重复 `frames`；FAPI-04 用 POST，不保留旧 PUT。 | 契约已冻结；Nginx/Servlet 上传与全链路不落盘由张锦源在自主隔离环境实测。 |
| 4 | 物理左右、上传非镜像；Mock 可调 6/500/8，640×480、200 KiB/帧、3 MiB/请求；三阶段。 | 传输与配置契约已冻结；阈值与默认采样参数不硬编码，待真机及 PoC 实测后锁定。 |
| 5 | 登记/更新确认和本地重拍，120 s 候选；过期或提交失败重取挑战；登录自动提交，结果不明则刷新状态。 | 交互与状态语义已冻结；TTL 与前端超时保持配置化，真机联调复核。 |
| 6 | REAUTH_FAILED 为 422，公开 FACE_AUTH_FAILED 为 401，本人真实 JWT 401 才走原拦截规则；限频与非 JSON 容错。 | 错误码与 HTTP 状态映射已按 v1.0 冻结；R07 与张蕊按 M01～M14 真机联调验证。 |
| 7 | 撤销一步密码复验；SYSTEM_ADMIN 仅本人查状态/清理遗留；FR-10 管理他人模板后续再议，不纳入本阶段 AC。 | 本阶段范围已冻结；FR-10 明确列为后续扩展。 |
| 8 | 技术上已核对团队 SHA、撤销实现；HTTPS 真机代理与隔离测试环境由张锦源自主规划实施。 | R07 与张蕊开展真机联调；最终团队合并仍需王家兴确认。 |
| 9 | 同意说明/阈值/采样均保持配置化，不作前端硬编码。 | 算法阈值与采样参数待 PoC 独立验证后冻结；共享库留存策略在团队集成时协同。 |

| FAPI | 方法及路径 | 请求 → 成功 data |
| --- | --- | --- |
| 01 | GET /api/me/face/status | Bearer → FaceStatus；推理关闭仍读真实状态 |
| 02 | POST /api/me/face/reauth | Bearer JSON purpose(ENROLL/UPDATE), currentPassword, consentAccepted=true, consentVersion → FaceChallenge |
| 03 | POST /api/me/face/enroll | Bearer multipart challengeId、frames → ACTIVE FaceStatus |
| 04 | POST /api/me/face/template/update | Bearer multipart challengeId、frames → 新版本 FaceStatus，失败保留旧模板 |
| 05 | POST /api/me/face/revoke | Bearer JSON currentPassword → FaceStatus；无挑战/推理，撤销不注销 |
| 06 | POST /api/auth/face/challenge | 公开 JSON username → LOGIN FaceChallenge；结构、动作分布、TTL 和限频不依赖账号状态 |
| 07 | POST /api/auth/face/login | 公开 multipart challengeId、username、frames → 原 LoginVO |

- `FaceStatus`：status=NOT_ENROLLED/ACTIVE/REVOKED、enrolledAt/updatedAt/revokedAt、templateVersion（不透明，撤销后 null）、roleRestricted/faceServiceAvailable/canEnroll/canUpdate/canRevoke 与 consent{version,text}。失效事件时间语义沿已冻结的 v1.0（同原 v0.2）；读取失败不能冒充未登记。
- `FaceChallenge`：challengeId、purpose、action、expiresAt（毫秒）、expiresIn（秒）、capturePolicy{targetFrames,captureIntervalMs,maxFrames,maxWidth,maxHeight,maxFrameBytes,maxRequestBytes}；`FaceError`：errorCode、可选 retryAfterSeconds。代理错误可能无 JSON，安全过滤异常可无 data。
- 依挑战下发的容量与节奏，正脸→自身物理方向转头→回正。初始各两帧，间隔 500 ms；可调时前两段各 floor(targetFrames/3)，余数留末段；坏策略停止上传。采集引导不构成活体结论。未提交且有效时重拍只释放旧帧；上传仅用有序重复 frames，不在浏览器持久化，不自动重发。登记/更新上传前内存预览并明确确认；登录完成动作后自动提交。
- Axios 用相对路径避免 /api 重复；FormData 自带 boundary。公开接口禁带旧 Bearer；两条 Axios 401 分支都须识别 FAPI-07 的 401 FACE_AUTH_FAILED 并交组件处理，不清会话、不重弹。本人 jwt 401（可能 data:null）照旧退出；本人密码错为 422 REAUTH_FAILED，清空输入并保留会话。处理 413/502/504 非 JSON、断网、结果不明与限频 Retry-After；上传超时后先查本人状态/版本，登录重取挑战或改密码登录。

| Mock | 待联调结果（均非实测） | Mock | 待联调结果（均非实测） |
| --- | --- | --- | --- |
| M01 | 首登：未登记 → 复验 → ACTIVE 含时间 | M08 | 撤销成功不退出，422 密码错不删除 |
| M02 | 未提交重拍沿用挑战并释放帧 | M09 | 503、非 JSON 502/504 和断网，密码回退，状态/撤销可独立尝试 |
| M03 | 410/422 → 新复验，不改变原状态 | M10 | 管理员本人查询/清理遗留，禁止登记/更新/人脸登录 |
| M04 | 人脸登录返回原 LoginVO，用原 store/路由权限 | M11 | 409 挑战/模板冲突或超时不重发，刷新状态 |
| M05 | 公开 401 统一提示，不退出 | M12 | 429 按限频提示；本人真实 401 走现有处理 |
| M06 | 四类视觉 422，同类请求统一，新挑战/密码回退 | M13 | 旧 JWT 退出后不可访问，模板不变 |
| M07 | POST 更新成功换版本，失败保留旧版 | M14 | 6/500/8 再模拟 8/750/8，正确三阶段，不超上限 |

## §3 Java / Python 私有推理协议（CP-02）

本节为 R00 私有施工候选。仅 Java 可通过受信任的回环、容器私网或隔离内网访问 Python，禁止公网/浏览器直连。各端点使用独立头 `X-Face-Internal-Token`（由隔离环境注入、常量时间比对、禁止重定向与转发浏览器 Authorization）。鉴权失败以私有 HTTP 401 直接拒绝，不读取上传体，不回显请求或密钥；Java 统一当推理不可用。服务不接触主库、用户表、参考模板或最终相似度。

| 端点 | 成功/故障返回 |
| --- | --- |
| GET /internal/v1/health | 200 `{"status":"UP"}`，进程响应即可，不验证模型，不曝敏感信息。 |
| GET /internal/v1/ready | 200 `{"status":"READY"}`；模型文件未找到/哈希不符、CPU Runtime 初始化失败，或策略/模型/预处理版本不一致，均 503 `{"status":"NOT_READY"}`。启动异常不得放行 ready，不向探针返回失败原因详情。 |
| POST /internal/v1/face/analyze | 有序 `multipart/form-data`；200 PASS 或映射表中的 REJECT。 |

仅接受以下 part；文本 UTF-8 编码，字符受限于配套 Schema，大小限制按 ASCII 字节等同计算。所有文本必须恰好一次，禁止其他未声明字段，含重复元字段时也作为 400。拒绝 username、userId、jwt/authorization、template/referenceEmbedding、role/roleCode、clientLiveness/clientScore/landmarks、imageUrl/filePath 等；文件名忽略，禁止用于磁盘路径。禁止 base64 JSON，提高带宽和解码边界的可预期性。

| part | 必填与约束 |
| --- | --- |
| requestId | UUID 或短追踪 ID，1–64 ASCII 字符；只用于相关性，不当授权凭证。 |
| purpose | ENROLL / UPDATE / LOGIN。 |
| expectedAction | TURN_LEFT / TURN_RIGHT，取自服务端挑战。 |
| policyVersion / modelBundleVersion / preprocessVersion | 1–64 ASCII 字符，每字段均必填；精确版本匹配，否则拒绝，不做自动降级。 |
| frames | 重复命名 frames 的 JPEG 文件 part，保持上传顺序，3 ≤ N ≤ maxFrames（默认 8）；每帧 ≤204800 B，解码宽、高分别 ≤640、480，总请求含 multipart 开销 ≤3145728 B。 |

候选 Java 连接 1.5 s、读取 5 s，无自动重试。收体前通过有界并发信号量，耗尽失败关闭；按实际接收字节在流式读取中截断，包括无 Content-Length 的请求，检查帧数、MIME、JPEG 魔数、解码成功和像素边界（解码前验证 JPEG 头尺寸，解码后再验）。Python 使用有界内存字节流，不使用会转存到磁盘的 `SpooledTemporaryFile`；同一约束也须覆盖 Java Servlet、网关请求缓冲和故障/取消路径，R07/R08 真实验证。没有浏览器输入可绕过视觉或大小检查。

200 JSON 为 `status=PASS`、requestId、modelVersion、preprocessVersion、policyVersion、selectedFrameIndex（从 0 起，必须小于本次 N）、embedding、qualitySummary、livenessSummary、elapsedMs（非负整数毫秒）。modelVersion 是已加载完整 bundle 的标识，必须等于请求 modelBundleVersion。质量摘要仅 `singleFace:true, qualityGatePassed:true`，活体摘要仅 `activePassed:true, passivePassed:true, continuityPassed:true`。embedding 必须是 128 维有限 JSON 数字、非零、L2 范数含端点在 [0.999, 1.001]；不得自行将坏向量归一化后接受，也不得向公网或日志转发内部结果。

REJECT 为 `{status:"REJECT",requestId?,errorCode}`。正常已解析 ID 回显且匹配，视觉/版本/就绪/内部拒绝必须带可信 ID，解析前失败的 400/413 可以缺省。**非 PASS 不得出现 embedding，包含 null 也非法**。Java/Python 都检查包络和版本语义；Java 校验请求/响应 ID、版本、帧下标和 HTTP/status/errorCode 一致。遇未知码、坏 JSON、重复键、NaN/Infinity、非 128 维、零向量、未归一化、版本错配或传输异常都失败关闭，公开统一 503 FACE_SERVICE_UNAVAILABLE。禁止回传原始响应或阈值。

| Python errorCode | 私有 HTTP | Java 公开 FaceError / HTTP |
| --- | --- | --- |
| NO_FACE | 422 | NO_FACE / 422 |
| MULTI_FACE | 422 | MULTI_FACE / 422 |
| LOW_QUALITY | 422 | LOW_QUALITY / 422 |
| LIVENESS_FAILED | 422 | LIVENESS_FAILED / 422 |
| INVALID_REQUEST | 400 | INVALID_REQUEST / 400 |
| PAYLOAD_TOO_LARGE | 413 | PAYLOAD_TOO_LARGE / 413 |
| VERSION_MISMATCH | 409 | FACE_SERVICE_UNAVAILABLE / 503 |
| SERVICE_NOT_READY | 503 | FACE_SERVICE_UNAVAILABLE / 503 |
| INTERNAL_ERROR | 500 | FACE_SERVICE_UNAVAILABLE / 503 |

对所有有效且格式合法的登录挑战，四类视觉错误及通用服务错误同样判定和映射，避免通过视觉得知账号状态。视觉成功后才由 Java 作账号/模板/相似度判断，并对所有账号相关失败统一 401 FACE_AUTH_FAILED。

两端共同消费 [Draft 2020-12 Schema](fixtures/internal-face-analyze.schema.json) 与 [合同夹具](fixtures/internal-face-analyze-contract.json)。先验包络/元字段类型、枚举与额外属性，后验上下文和向量数值；multipart/JPEG 的实际帧顺序、字节、像素、魔数和边界须在传输层另验。夹具用合成单位向量和帧摘要，不包含原图或模型特征；合同测试必须拒绝结构及语义负例。JSON 非有限数值字符串与非法原始字面量测试分开；要关闭允许裸 NaN/Infinity 的宽松解析行为。

**R00 校验（退出码 0）**：在仓库根目录用 PowerShell here-string 经 stdin 运行 `@'…'@ | python -`（Python 3.12.4、jsonschema 4.19.2），`json.load(..., parse_constant=..., object_pairs_hook=...)` 严格解析，`Draft202012Validator.check_schema` 和各 `$defs` 验结构，自定义断言验长度/范数/回显/帧下标/HTTP 映射，并与本文表逐项比对。E0 Schema/协议通过；E1 合成语义验证通过。临时校验脚本未写入仓库，未运行 Java/Python 生产适配器、真实 multipart 或模型。

| 用例 | 数量及结果 |
| --- | --- |
| 探针 | health 200 1 例、ready 200 1 例；notReady 503 4 例（模型缺失、哈希不符、CPU 初始化失败、版本不符） |
| analyze PASS | ENROLL / UPDATE / LOGIN 共 3 例；每个为数学单位向量 e₀（首元素 1.0，其余 0.0），128 维、L2=1.000000 |
| 合法拒绝 | 9 个错误码，含另测 400/413 在无法读取 requestId 时缺省的 2 个变体，都无 embedding |
| 非法请求/响应 | 25 个非法请求、18 个非法响应均被拒绝；非法响应含 9 个 Schema、9 个语义用例，其中 3 个带裸 NaN/±Infinity 的原始解析子例也全部拒绝 |

## §4 增量 DDL、事务竞态、安全与隐私（CP-03）

迁移编号 **V4_022_face_auth_core.sql**（基准最高 021）；本模块迁移与独立隔离 MySQL 8.4 验证由张锦源自主规划与实施（赵书亚不作为本模块开发与独立验证的前置依赖；仅在最终合入团队共享库或团队总集成时与相关成员核对并行占号与共享库执行授权，王家兴另行确认团队合并）。R00 阶段记录完整候选 SQL（R03 已落盘为 `doc/database/migrations/V4_022_face_auth_core.sql`），沿用 020 的预检方式，由运行者选择目标 schema，无 USE。默认拒绝错库、非目标版本及不匹配的既有同名表。

迁移执行器须在执行任何语句前核验目标实例指纹、权限、V4_021 完成的迁移记录或实际结构以及目标备份，再在执行迁移的同一连接将 `@r00_expected_schema` 设置为获准的 schema 名。若四表中有已存在的表，先逐表比对 `SHOW CREATE TABLE` 与已审核 DDL（列/类型、生成表达式、键、CHECK、FK、排序规则）；仅完全匹配的重跑或中断续跑才在同一连接显式设 `@r00_verified_existing = 1`。执行器遇错即停，不用 `--force`；完成后再核对四表结构，确认唯一约束、撤销清空与挑战并发（E2）。

```sql
-- Set @r00_expected_schema to the authorized schema in this session; self challenges require user_id (P1).
DROP PROCEDURE IF EXISTS v4_022_face_auth_preflight;
DELIMITER $$
CREATE PROCEDURE v4_022_face_auth_preflight()
BEGIN
    DECLARE existing_tables INT DEFAULT 0;
    IF DATABASE() IS NULL OR @r00_expected_schema IS NULL
       OR BINARY DATABASE() <> BINARY @r00_expected_schema
       OR VERSION() NOT LIKE '8.4.%' OR @@session.foreign_key_checks <> 1 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'face migration: unauthorized schema or incompatible server';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.tables
          WHERE table_schema = DATABASE() AND table_name = 'sys_user' AND engine = 'InnoDB'
    ) OR NOT EXISTS (
        SELECT 1 FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'sys_user' AND column_name = 'user_id'
            AND column_type = 'bigint' AND column_key = 'PRI' AND is_nullable = 'NO'
    ) OR (SELECT COUNT(*) FROM information_schema.statistics
          WHERE table_schema = DATABASE() AND table_name = 'sys_user' AND index_name = 'PRIMARY') <> 1
       OR NOT EXISTS (
        SELECT 1 FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'sys_role'
            AND column_name = 'role_code'
    ) OR (SELECT COUNT(*) FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'operation_log'
            AND column_name IN ('user_id','module_name','operation_type','operation_result','detail')) <> 5 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'face migration: auth/audit baseline mismatch';
    END IF;
    SELECT COUNT(*) INTO existing_tables FROM information_schema.tables
      WHERE table_schema = DATABASE()
        AND table_name IN ('face_template','face_consent_record','face_challenge','face_rate_limit');
    IF existing_tables <> 0 AND COALESCE(@r00_verified_existing, 0) <> 1 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'face migration: review existing table definitions first';
    END IF;
END$$
DELIMITER ;
CALL v4_022_face_auth_preflight();
DROP PROCEDURE v4_022_face_auth_preflight;
SET @r00_verified_existing = NULL;

CREATE TABLE IF NOT EXISTS face_template (
    template_id BIGINT NOT NULL AUTO_INCREMENT,
    user_id BIGINT NOT NULL,
    template_version CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    row_version BIGINT UNSIGNED NOT NULL DEFAULT 0,
    status ENUM('ACTIVE','REVOKED') NOT NULL,
    active_user_id BIGINT GENERATED ALWAYS AS
      (CASE WHEN status = 'ACTIVE' THEN user_id ELSE NULL END) STORED,
    embedding_ciphertext VARBINARY(512) NULL,
    aes_nonce VARBINARY(12) NULL,
    aes_tag VARBINARY(16) NULL,
    key_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    aad_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    model_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    preprocess_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    policy_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    consent_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    enrolled_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    revoked_at DATETIME(3) NULL,
    PRIMARY KEY (template_id),
    UNIQUE KEY uk_face_template_active_user (active_user_id),
    UNIQUE KEY uk_face_template_version (template_version),
    KEY idx_face_template_user_history (user_id, revoked_at, template_id),
    KEY idx_face_template_retention (status, revoked_at, template_id),
    CONSTRAINT fk_face_template_user FOREIGN KEY (user_id) REFERENCES sys_user(user_id),
    CONSTRAINT ck_face_template_payload CHECK (
      (status = 'ACTIVE' AND revoked_at IS NULL
        AND embedding_ciphertext IS NOT NULL AND OCTET_LENGTH(embedding_ciphertext) = 512
        AND aes_nonce IS NOT NULL AND OCTET_LENGTH(aes_nonce) = 12
        AND aes_tag IS NOT NULL AND OCTET_LENGTH(aes_tag) = 16)
      OR
      (status = 'REVOKED' AND revoked_at IS NOT NULL
        AND embedding_ciphertext IS NULL AND aes_nonce IS NULL AND aes_tag IS NULL)
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS face_consent_record (
    consent_id BIGINT NOT NULL AUTO_INCREMENT,
    user_id BIGINT NOT NULL,
    purpose ENUM('ENROLL','UPDATE') NOT NULL,
    consent_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    accepted_at DATETIME(3) NOT NULL,
    revoked_at DATETIME(3) NULL,
    client_ip_hash BINARY(32) NULL,
    PRIMARY KEY (consent_id),
    KEY idx_face_consent_user (user_id, revoked_at, consent_id),
    KEY idx_face_consent_retention (revoked_at, consent_id),
    CONSTRAINT fk_face_consent_user FOREIGN KEY (user_id) REFERENCES sys_user(user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS face_challenge (
    challenge_id_hash BINARY(32) NOT NULL,
    purpose ENUM('ENROLL','UPDATE','LOGIN') NOT NULL,
    user_id BIGINT NULL,
    normalized_username VARCHAR(50) COLLATE utf8mb4_unicode_ci NULL,
    session_jti_sha256 BINARY(32) NULL,
    expected_template_version CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    accepted_consent_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    action ENUM('TURN_LEFT','TURN_RIGHT') NOT NULL,
    capture_policy_json JSON NOT NULL,
    status ENUM('ISSUED','CONSUMED','EXPIRED') NOT NULL DEFAULT 'ISSUED',
    issued_at DATETIME(3) NOT NULL,
    expires_at DATETIME(3) NOT NULL,
    consumed_at DATETIME(3) NULL,
    PRIMARY KEY (challenge_id_hash),
    KEY idx_face_challenge_status_expiry (status, expires_at, challenge_id_hash),
    KEY idx_face_challenge_purge (expires_at, challenge_id_hash),
    KEY idx_face_challenge_user (user_id),
    CONSTRAINT fk_face_challenge_user FOREIGN KEY (user_id) REFERENCES sys_user(user_id),
    CONSTRAINT ck_face_challenge_time CHECK (expires_at > issued_at AND
      ((status = 'CONSUMED' AND consumed_at IS NOT NULL) OR
       (status IN ('ISSUED','EXPIRED') AND consumed_at IS NULL))),
    CONSTRAINT ck_face_challenge_bindings CHECK (
      (purpose = 'LOGIN' AND normalized_username IS NOT NULL AND session_jti_sha256 IS NULL
                         AND accepted_consent_version IS NULL)
       OR
      (purpose IN ('ENROLL','UPDATE') AND user_id IS NOT NULL
                         AND normalized_username IS NULL AND session_jti_sha256 IS NOT NULL
                         AND accepted_consent_version IS NOT NULL AND
        ((purpose = 'ENROLL' AND expected_template_version IS NULL) OR
         (purpose = 'UPDATE' AND expected_template_version IS NOT NULL)))
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS face_rate_limit (
    scope_key VARBINARY(96) NOT NULL,
    window_start DATETIME(3) NOT NULL,
    window_ends_at DATETIME(3) NOT NULL,
    attempt_count INT UNSIGNED NOT NULL,
    locked_until DATETIME(3) NULL,
    expires_at DATETIME(3) NOT NULL,
    PRIMARY KEY (scope_key),
    KEY idx_face_rate_limit_expiry (expires_at, scope_key),
    CONSTRAINT ck_face_rate_limit_time CHECK (window_ends_at > window_start
      AND expires_at >= window_ends_at
      AND (locked_until IS NULL OR expires_at >= locked_until))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

- **迁移路线**：新库从既有基础 SQL 加适用的 V4_001～021（遵循各迁移前置和部署清单），已有库从实核 V4_021 升级。两者都先在专用库过预检、验主外键/生成列/撤销字段，记录首次、同构重跑、构造错库和异构同名表失败、受控断点续跑。MySQL DDL 可隐式提交，多表不可假定同一事务回滚。失败先关闭人脸登记/更新/登录，状态和本人撤销仍保留可用路径，再复核已落库对象、经审核编号前向修复或恢复兼容的应用版本。严禁为回滚回退别人迁移、删库或恢复已撤销向量。MySQL 参考：[生成列](https://dev.mysql.com/doc/refman/8.4/en/create-table-generated-columns.html)、[约束](https://dev.mysql.com/doc/refman/8.4/en/create-table-check-constraints.html)、[事务隔离与读锁](https://dev.mysql.com/doc/refman/8.4/en/innodb-transaction-isolation-levels.html)。
- **主库与时间**：所有人脸 Mapper、Service 禁用 `@ReplicaRead`，入口不得继承副本上下文；账号、角色、模板、同意、挑战、限频及持久撤销水位均走主库。保留既有密码路径的撤销模式兼容，目标隔离双实例需验证持久化主库模式。连接和主库会话使用 UTC，比较以数据库 `NOW(3)` 同一时基，外部转换 epoch 毫秒。本人状态区分有效、最新历史撤销和从未登记。
- **挑战/清理**：用至少 128 bit 密码学随机不透明字符值，只存 SHA-256，避免原值出现在数据库或日志。本人挑战必须关联有效 user_id、当前 jti SHA-256、用途、同意快照及模板预期状态或版本；登录挑战绑定同密码登录账号解析一致的用户名。真实密码登录只 trim，账号表用 utf8mb4_unicode_ci，需在隔离 MySQL 验证同库等价输入不会绕过用户名限频。用户名只短时保存于登录挑战；未知账号 user_id 为空。清理由单调度者按状态/过期索引短批将已过期 ISSUED 改为 EXPIRED，再按 `expires_at` 小批清理含已消费行；建议初始每分钟 500 条批量、留存窗口待确认。清理不复活挑战；保存足够短窗口区分 410 和 409，已清理挑战用无绑定细节的 409。
- **限频/同意**：候选为 MySQL 固定窗口 + 有界冷却，无 Redis 依赖；scope_key 为维度名 + 账号 ID 或规范用户名/IP 的域分离 HMAC（使用独立限频密钥，IP 只采可信代理来源）。维度为 REAUTH_USER、REVOKE_USER、LOGIN_CHALLENGE_IP/USER、LOGIN_ATTEMPT_IP/USER，登录用户维度不依赖存在性；两维按 scope_key 固定顺序原子 upsert/锁定再计数，冷却不随拒绝无限向后延长。429 返回剩余秒数；限频存储故障失败关闭且不影响密码登录。过期索引清理时不得删除仍在窗口或锁定的行。同意由复验取当前版本与显式勾选，挑战存接受版本；T2 锁模板后按同意记录顺序写成功登记/更新的同意凭证，撤销同事务标记此用途未撤回记录。IP 仅允许可选短期 HMAC，不保存原 IP；新版同意不阻止撤销，无另行收集原图。窗口、具体阈值、回收时间由张锦源与团队评审。

### T1 → HTTP → T2

外层编排无 `@Transactional`，T1/T2 通过独立 Bean 的事务代理（REQUIRES_NEW）或 TransactionTemplate，避免同类 self-invocation。每段独立提交；下游不补偿为 ISSUED。挑战签发（含公开路径）和清理均用独立短事务。

1. **T1**：验证格式/容量/主库限频。校验用户绑定、主会话及目的；登录只校验用户名绑定和挑战合法性，不按账号存在性提前返回。条件示例：

   ```sql
   UPDATE face_challenge
     SET status = 'CONSUMED', consumed_at = NOW(3)
   WHERE challenge_id_hash = ? AND status = 'ISSUED'
     AND purpose = ? AND expires_at > NOW(3)
     AND ((purpose = 'LOGIN' AND normalized_username = ?)
          OR (purpose IN ('ENROLL','UPDATE') AND user_id = ? AND session_jti_sha256 = ?));
   ```

   影响行数必须等于 1；同事务读取刚消费行的 immutable action、策略、版本和绑定作为后续输入。合法过期为 410，未知/消费过/绑定不符统一 409，不能先透露他人挑战是否到期。不因可预期业务错误回滚已发生的限频计数（返回业务结果并提交，再在外层映射）；存储失败则停止流程。T1 成功提交后再发 HTTP，数据库连接和锁已释放；任何推理、写库、签发或客户端失败均不可回滚挑战。
2. **无事务 HTTP**：只发私有白名单字段；按 1.5 s/5 s 候选连接/读取边界、不重试、不持 DB 连接。视觉不通过依 §3 公开映射，不进成功写库分支；失败审计放在事务释放后以通用类别记录。
3. **T2**：统一顺序，`sys_user(user_id) FOR UPDATE → sys_role(role_id) FOR SHARE → face_template(active_user_id) FOR UPDATE → face_consent_record → 限频（如需结果计数）→ audit`。多用户操作按 user_id 递增；禁止反向，加锁后使用当前读，不能用 RR 的普通 JOIN 替代。锁用户防停用/改绑，必须再锁独立角色行才能防角色被直接停用、改码；所有涉及两者的写路径遵守同一锁顺序。模板不存在也必须先锁用户，唯一生成键兜底。R06 用两个连接做先提交、锁间等待和死锁失败用例；事务错误失败关闭，不重新消费同一挑战。

| T2 操作 | 检查、写入与线性化 |
| --- | --- |
| FAPI-03 登记 | 按序锁定账号/角色/模板，复核已启用、非 SYSTEM_ADMIN、JWT 未撤销且未过期、同意仍为最新且当前没有 ACTIVE。生成新 UUID 模板版本、加密并插入，同事务凭证与审计。唯一冲突/状态竞态为 409 TEMPLATE_CONFLICT。 |
| FAPI-04 更新 | 检查账号/角色/会话/同意，行锁内 ACTIVE 的模板版本须等于挑战 expected_template_version；以 `status='ACTIVE' AND template_version=? AND row_version=?` CAS 更新密文、nonce、tag、版本、updated_at 及 row_version，保留 enrolled_at。影响行数非 1 返回 409；失败回滚 T2，旧模板保留，T1 仍已消费。 |
| FAPI-05 撤销 | 本人限频 + 当前密码复验，锁用户后核对被复验的密码散列仍是当前散列和会话仍有效。允许 SYSTEM_ADMIN 本人清理遗留。通过后短事务原子置 REVOKED、清空密文/nonce/tag、递增 row_version 并设 revoked_at，同事务撤回同意并写审计。已撤销保留原 revoked_at，从未登记仍 NOT_ENROLLED。无挑战、无 HTTP，不注销已签发会话。 |
| FAPI-07 登录 | 锁用户/角色/当前模板，复核启用、非 SYSTEM_ADMIN、挑战用户绑定未变化、ACTIVE 模板版本与挑战快照一致，且模型/预处理/策略允许比较；不得用更新后的版本替代快照。进而用 AAD 解密并比对余弦阈值。通过后在持锁区复用 `requireLoginStore()` → `createIssuedToken(user)` → `verifyIssuedTokenNotSuperseded(issuedAt)`，更新 last_login 并写成功审计；token 暂存在进程，**只有事务成功提交才构造对外成功结果**。签发、敏感状态变化以持锁事务提交为线性化边界，回滚或提交不明不得返回 JWT。 |

若撤销、更新、禁用、用户升为 SYSTEM_ADMIN 或独立角色停用在 T2 取得相关锁前提交，T2 当前读必须见到新状态：按冲突语义失败或统一拒绝登录。若 T2 先持锁并提交，后续模板撤销不会使本次合法 JWT 倒退失效，账号/角色或 JWT 的后续失效仍由原过滤链判定。**撤销水位与 JWT 检查是独立权威读**，不是用户行锁事务的一部分：`DurableRevocationTxExecutor.java:91–105` 挂起外层事务执行主库权威读（锁可能仍持有、需额外连接）；容量预算要为撤销读预留连接，验证并发时不枯竭。登记/更新至少拒绝在最终检查前已可见的会话撤销；logout 或水位跨过最后检查的竞态必须按原过滤链处理，R06 明确边界并验证，不把二次检查称作与撤销原子。目标故障场景检查权威读失败时拒绝签发。

**防枚举**：FAPI-06 合法用户名均走统一挑战行、随机动作分布、TTL、限频和对外响应；必要的基准查找只影响内部绑定快照，无用户/无模板同样可走到 FAPI-07 的 T1 与视觉 HTTP。视觉通过后才在 T2 区分，未知、未登记、撤销、禁用、管理员、版本变化、匹配失败统一 401 FACE_AUTH_FAILED。缺模板/受限路径仍执行固定成本的同算法哑 AES-GCM 解密和 128 维比较（使用独立临时哑向量和假密文，结果永不参与放行），避免明显早退；使用一致的查询形态、序列与审计策略。DB 命中、锁等待、账号解密结果等仍会产生时序差异，R06 需报告多分布/冷暖和限制，不能声称消除所有侧信道。

### 密钥、审计与保留

- **加密**：候选明文格式为 128 个 little-endian IEEE-754 float32（512 B；经双端有限值、维数和范数验证），AES-256-GCM，96-bit `SecureRandom` 新 nonce（每次写入及密钥轮换都重新生成），128-bit tag 独立列，密文不拼附 tag。环境变量 `FACE_TEMPLATE_MASTER_KEY` 注入版本化 32 B 密钥引用/值，不写配置、日志或仓库；存 `key_version`。AAD 使用已标版本的无歧义字段顺序及长度前缀，至少绑定 aadVersion、userId、templateVersion、keyVersion、modelVersion、preprocessVersion、policyVersion。主密钥缺失、无效、版本不匹配时实际人脸登记/更新/登录关闭；状态查询、密码登录、无需解密的本人撤销独立。轮换用新密钥写入，限期双读旧版本；后台按同用户顺序锁与 CAS 重加密、更新 key_version/nonce/tag，拒绝重用 nonce，不把已撤销数据重建；待备份窗口与撤销验证完成再退旧钥。
- **审计**：候选 FACE_REAUTH_SUCCESS/FAILED、FACE_ENROLL_SUCCESS/FAILED、FACE_UPDATE_SUCCESS/FAILED、FACE_REVOKE_SUCCESS/FAILED、FACE_LOGIN_SUCCESS/FAILED、FACE_RATE_LIMITED/FACE_SERVICE_ERROR；事件只带固定模块 FACE_AUTH、操作类型/结果/时间、内部必要用户 ID（未知公开登录留空）和通用失败类别。成功状态变化及签发审计加入 T2；不得用会挂起 T2 且吞写入异常的既有 `record()`，也不原样用会保存原 IP/UA 的通用方法。未来依旧 Mapper 字段约束写事务审计，成功审计异常回滚 T2；失败审计在释放锁后处理，不对外暴露账号分支。禁止原图、视频、明文向量、可核验密文、真实 JWT/密码、challengeId、用户名、模型得分、密钥、完整 IP/UA 或内部响应写入人脸日志。
- **保留与删除**：撤销立即清在线模板的可复核字节，只留必要时间与状态元数据；全链路原图/帧/向量只在有界内存处理，关联 TTL 后解除引用，包括失败/取消/超时。独立隔离测试环境的备份、binlog、审计、同意记录和撤销元数据保留与清理策略由张锦源按最小留存原则制定与执行，涉及团队共享数据库或课程最终交付存储时再与团队/校方协同；备份独立权限、加密、可追溯到期销毁，恢复先重放撤销与密钥生效状态，重新核验前保持人脸关闭。不能把字段清空当成备份即时擦除。算法余弦阈值、质量/活体/连续性门限、固定窗口阈值、冷却和具体备份天数、终版同意文案仍待实测冻结，见 §5–6。

## §5 隔离环境、模型许可与 PoC-01/02 评测准入（CP-04）

真实功能配置默认 `face.auth.enabled=false`。本机开发工作区只允许 E0、E1；严禁在本机下载或运行模型权重，不采集/写入真实人脸。以下隔离环境（独立 MySQL 8.4、隔离 CPU 推理主机/容器、Nginx HTTPS 代理）均由张锦源自主规划与实施（赵书亚非前置依赖；严禁未经授权触碰团队共享库或共享环境），**目前尚待实际部署并补齐模型许可审核与志愿者样本授权**。

| 隔离资源 | 候选配置与部署要求 | 状态与责任方 |
| --- | --- | --- |
| CPU/内存 | CPU-only，候选 4 vCPU / 8 GiB，服务初始 1 worker、每进程推理 intra-op 2/inter-op 1、最多 2 在途，按模型/RSS/排队 P95 复核；明确主机型号、指令集、Runtime/OpenCV 及镜像。 | 待部署；张锦源自主准备隔离 Linux CPU 环境并实测后定并发与 RSS 门限。 |
| Java / Python 网络 | Java 应用走测试 HTTPS（自主配置 Nginx 代理）；Python 候选 TCP 8870 仅隔离容器网络或回环，不映射公网；模型只读挂载，探针、受控 token、代理上传边界和不落盘验证。 | 张锦源自主规划内网、端口及 HTTPS 代理与证书；R07 与张蕊开展真机联调。 |
| MySQL | 仅专用 MySQL 8.4 独立 schema、独立最小权限账号/迁移账号、测试密钥，记录 RR/RC、CPU、版本、实际连接池与数据库指纹。 | 待张锦源自主搭建隔离 MySQL 8.4 实例并留档；严禁复用或修改团队共享业务库及凭据。 |
| 帐号/样本 | 普通授权测试账号 A/B；另有 SYSTEM_ADMIN 遗留模板本人清理场景（隔离设置），不使用真实居民资料/证件照。授权志愿者明示知情同意，说明目的、访问者、范围、退出和期限；不跨用途复用，默认不留帧，授权例外记录受控位置、到期清理及验证。 | 张锦源建测试场景、数据台账与到期清理验证；张蕊参与摄像头联调；涉及团队共享存储或对外演示范围时协同确认。 |

### 模型资产登记模板

下列 URL 只作来源线索，未审核许可、未下载、未启用。张锦源为每个**具体文件/提交**填表，团队与校方复核评测、部署、再分发与转换权利；无法核验的资产不得下载/启用，也不得用非官方转换件替代证据。候选格式或上游默认变化不自动改锁定版本。

| 候选 | 来源 URL | 源码许可/证据 | 权重许可/证据 | 训练数据适用范围/证据 | 转换、SHA-256/字节、预处理版本 |
| --- | --- | --- | --- | --- | --- |
| YuNet 2023mar | [OpenCV Zoo YuNet](https://github.com/opencv/opencv_zoo/blob/main/models/face_detection_yunet/README.md) | 待核具体目录/版本 | 待核指定 ONNX | 待核数据集与课程/部署范围 | 候选使用原 ONNX；待填发布提交、源/成品 SHA-256、文件大小、输入尺寸/色序和 preprocessVersion。 |
| SFace 2021dec | [OpenCV Zoo SFace](https://github.com/opencv/opencv_zoo/blob/main/models/face_recognition_sface/demo.py) | 待核库与示例分别适用条款 | 待核指定 ONNX | 待核来源、限制和部署用途 | 候选使用原 ONNX；待填 SHA-256/字节、五点对齐与色序/归一化版本。 |
| MiniFASNet V1SE / V2 ONNX（首选，分别登记） | [Minivision 参考仓库](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/master/README_EN.md) | 待核训练/推理/转换代码 | 待核两份原权重与转换权 | 待核两份训练来源、适用限制 | 待锁上游提交、原权重、转换脚本/工具和版本/opset、输入输出对照、源/成品 SHA-256/字节、裁剪/色序/归一化/融合版本。 |
| anti-spoof-mn3（条件备选） | [Open Model Zoo 模型页](https://github.com/openvinotoolkit/open_model_zoo/blob/master/models/public/anti-spoof-mn3/README.md) | 待核上游源码与工具条款 | 待核所选产物及转换权 | 公开页面指向 CelebA-Spoof；适用范围待核 | 待锁来源提交、原格式/目标格式/转换版本、等价性、源/成品 SHA-256/字节、预处理版本；不得直接套不同格式的输入预处理。 |

每行补：权利人/许可证文本位置与版本、使用和再分发限制、来源访问日、批准人/日期、资产只读路径与复查记录。首选许可存疑或在锁定门限下经合理校准仍无法达标时，才走备选的独立审批；仍不满足则 F1 BLOCKED。

### PoC-01/02 实测登记模板（本轮未执行）

数据分 **校准集**（调参，记录改动）和 **独立验证集**（按参与者隔离，冻结之后一次评测）；不能把同一参与者的相关帧当作独立样本。登记、真实匹配、异人比较和呈现攻击分别记录分母；失败保留，不事后删难样本。替代模型或阈值变化必须版本化、重新冻结并使用独立评测。以下横线为待填，不代表 0。

| 字段 | PoC-01 检测/质量/五点对齐/SFace 128 维 | PoC-02 MiniFASNet 被动 PAD + 动作/连续性 |
| --- | --- | --- |
| 运行标识 | commit/镜像/模型哈希/bundle/preprocess/policy/阈值版本/日期：— | 同左，另记 PAD、主动动作、身份连续性判定配置：— |
| 校准集 | 人数、会话数、设备、光照、眼镜、真实/异人比较、拒绝/失败数：— | 人数、会话、设备、光照、眼镜、真人及打印照/手机静态照按介质尝试数、左右动作与掉帧：— |
| 独立验证集 | 独立参与者、会话、设备/摄像头、光照、眼镜、真实/异人尝试数和分母：— | 独立参与者与会话、设备、真人呈现、打印照/手机静态照各介质数和分母、错误动作/换人尝试：— |
| 匹配器 FMR/FNMR | 非匹配误受数/非匹配比较数；同人误拒数/同人比较数：— | 记录固定 PoC-01 匹配基线及失败原因，区分 PAD 阻断前后的分母：— |
| 端到端 FAR/FRR | 标记 PoC-01 视觉链路范围，端到端结果用 PoC-02/联调数据，不用 FMR/FNMR 代填。 | 非法登录成功/非法尝试总数；合法拒绝/合法尝试总数，按一致口径分失败阶段：— |
| PAD APCER/BPCER | 不适用被动活体指标，保留视觉质量失败分布。 | 各攻击介质误判为真人/该介质攻击呈现数；真实误判为攻击/真实呈现数；分别列被动、动作、连续性及合并结果：— |
| 延迟 P50/P95（毫秒） | 完整交互、上传+后端、检测/对齐/识别单模型各 n/P50/P95 或不适用理由：— | 完整交互、上传+后端、主动/被动及全部门禁各 n/P50/P95；成功/失败和冷/热分列：— |
| 资源预算 | 主机/核数/线程/并发、CPU 平均/峰值、RSS 峰值、冷启动/热启动、加载和排队耗时：— | 同左，补服务限流、超时、故障/拒绝率及证据：— |
| 证据/问题/清理 | 脱敏汇总、配置与命令、失败/未评测原因、同意与清理登记位置：— | 同左；按介质和动作回溯失败，证据不含图片、向量、令牌或凭据：— |

**待确认候选目标（均非已测结果）**：正常样本通过率 ≥90%；独立课程样本未观察到异人误受或打印/手机静态照误过；完整交互 2～5 秒。候选测量始于摄像头已就绪、用户发起采样（包含引导/动作/提交/返回），止于最终结果可见；不含打开页面或等待摄像头授权，登记/更新人工确认、登录挑战 RTT 是否计入分别确认。上传后端另从发请求到收到结果，模型微基准单独计，不得把后两项当完整交互。明确样本量、各分母、触发路径、区间估计与计时起止；小样本零观察错误不代表总体错误率为零。指标、阈值、参数和预算在独立验证之前冻结。

## §6 R00 检查点自检台账（CP-00～CP-04）

共用记录（路线图 §7.2）：F0-A～E / R00；团队基线与快照见 §1；施工分支 `personal/walker/face-auth/r00`；未整合，个人集成 commit 留空。执行环境、测试命令、数字与证据见 §1、§3；仅新增本文和两份夹具，现有 API 文档差异登记在 D-01，未改原文。施工自检日期 2026-12-06；指挥 Agent 独立复核（gem，2026-12-06）：**R00 阶段交付物独立验收通过（PASS，限 R00 设计/静态/E1 范围；G0 仍未整体放行）**——已独立复核 38 处源码/行号（经第 1 轮返工消除 3 处越界行号）、严格 JSON / Draft 2020-12 Schema 与 9 项错误映射一致性全绿（1/1/4/3/9 正例，25/25 非法请求、18/18 非法响应全拒）、脱敏扫描通过、并在本机离线独立复跑 6 项既有认证/RBAC/撤销测试（`-Dpopulation.datasource.replica.enabled=false -Dpopulation.redis.enabled=false`）实测 91 通过 / 0 失败 / 0 错误 / 0 跳过。

| 检查点 / 范围 | 当前状态（2026-12-07 同步） | 已确认 / 证据 | 剩余实质限制与解除条件 |
| --- | --- | --- | --- |
| CP-00 / F0-A，现有认证、RBAC、数据范围、登出、AC-17/18 基准相关 | IN_PROGRESS | E0 引用/源码/差异核对 PASS；E1 91 项 PASS。 | E2 隔离基线未执行；张锦源搭建独立隔离 MySQL 8.4 后执行既有两项 `MySql84IT` 并留档。 |
| CP-01 / F0-B，FAPI-01～07、M01～14、FR-10 范围 | PASS（E0，v1.0 契约冻结） | 2026-12-07 确认原 v0.2 契约无异议，按既有内容正式冻结为公共接口契约 v1.0；§15 九项与配置化参数策略已落盘。 | 契约已冻结，不再等待张蕊接口确认；阈值/采样参数待 PoC 实测冻结，R07 与张蕊按 v1.0 联调；最终团队合并仍待王家兴确认。 |
| CP-02 / F0-C，私有推理协议及错误/降级、AC-15/16 相关 | PASS（R00 静态/合成） | 文档和两份夹具，E0/E1 合成校验；真实适配器和部署不纳入本状态。 | 读取超时/并发预算待隔离 CPU 实测；不落盘和 HTTPS 在后续真实环境验证。 |
| CP-03 / F0-D，FR-02～06/08/09、模板/限频/竞态和安全 | IN_PROGRESS | E0 完整 DDL、锁序、密钥、审计和保留策略已落盘；本模块迁移与独立库验证已明确由张锦源自主实施。 | 尚未在独立 MySQL 8.4 上执行 E2 DDL/锁竞态复核（含 `ck_face_challenge_bindings` 是否加严 `user_id IS NOT NULL` 裁定）；团队共享库编号与正式留存周期在最终集成时协同。 |
| CP-04 / F0-E，真实模型及隔离样本准入 | BLOCKED | E0 履历模板、隔离清单、PoC-01/02 指标方案。 | 尚未落地独立隔离 CPU 主机/MySQL 8.4/HTTPS 代理，尚未完成 4 份真实模型资产许可与哈希核查表，尚未建立授权志愿者样本台账与冻结指标。 |

恢复/回滚：R00 未写库、未提交，不改变运行行为；中止时保留现有工作区，按回收站规则仅处置本轮三个文件。后续真实阶段出现故障时优先停用人脸真实功能、保留密码登录与本人查询/撤销，按 §4 前向修复，不回退他人迁移。

**G0 尚未整体放行。** 公共接口 v1.0 冻结阻塞与“等待赵书亚前置审批”均已解除；但因隔离 MySQL 8.4 基线 IT（CP-00 E2）、真实库 DDL 复核（CP-03 E2）、隔离运行环境及真实模型许可/志愿者授权准入（CP-04）尚未实际执行，G0 仍保持 `BLOCKED`。最终团队合并仍须王家兴独立确认。
