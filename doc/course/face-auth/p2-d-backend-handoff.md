# P2-D 后端交付与前端联调指南（草案）

供正式前端接入和 D2/D3 实机联调前核对。接口、字段和错误语义以[人脸 API v1.0](../../api/face-auth-api.md)、[认证与 RBAC](../../api/auth-rbac-api.md)和 [F0 施工契约](f0-construction-contract.md)为准。工作台模块 D 是本机隔离测试入口，不是产品页面或新增公开 API。本稿在 D2/D3 联调后再冻结。

正式功能仍默认关闭；正式 CP `12/28 PASS`，`G0–G3` 保持 `BLOCKED`。

## 调用顺序与状态

| 流程 | 顺序与边界 |
| --- | --- |
| 登记 | 密码登录取得 JWT → FAPI-01 查本人状态及最新同意说明 → 用户同意 → FAPI-02 `purpose=ENROLL` 复验 → 按挑战采集 → FAPI-03 提交 → FAPI-01 核对 `ACTIVE`。 |
| 更新 | FAPI-01 → FAPI-02 `purpose=UPDATE` → 按新挑战采集 → FAPI-04（`POST`）→ FAPI-01 核对 `templateVersion` 更换、`enrolledAt` 不变。失败时不覆盖有效模板。 |
| 人脸登录 | FAPI-06 按用户名取公开挑战 → 按挑战采集 → FAPI-07 使用同一规范化用户名提交 → 成功按既有 `LoginVO` 建立会话，再走 `/api/auth/me`、业务权限和 `/api/auth/logout`。两条公开请求都不附 Bearer。 |
| 撤销 | FAPI-01 → FAPI-05 复验密码并撤销 → FAPI-01 核对 `REVOKED`。撤销清除密文、nonce 和认证标签，撤回同意；不会注销 JWT。不依赖人脸开关、推理服务或模板密钥，仍需主库和独立限频密钥。 |
| 密码回退 | 人脸不可用或拒绝时仍用原 `POST /api/auth/login`；不得把人脸能力当作密码登录或本人撤销的前置条件。 |

以下仅展示契约字段。FAPI-02 使用当前状态返回的同意版本，不在前端写死；密码原样提交，示例中的尖括号内容均为占位。

```json
{"purpose":"ENROLL","currentPassword":"<用户当次输入>","consentAccepted":true,"consentVersion":"<FAPI-01 consent.version>"}
```

FAPI-06 请求仅包含 `{"username":"<本人输入>"}`。FAPI-02/06 的 `data` 包含 `challengeId`、`purpose`、`action`、`expiresAt`、`expiresIn`、`capturePolicy`；服务器时间取顶层 `timestamp`。例如一次成功挑战可含以下字段和值（策略数值只作示例）：

```json
{
  "code": 200, "message": "ok", "timestamp": 1783670400000,
  "data": {
    "challengeId": "<一次性挑战>", "purpose": "LOGIN", "action": "TURN_LEFT",
    "expiresAt": 1783670520000, "expiresIn": 120,
    "capturePolicy": {"targetFrames":6,"captureIntervalMs":500,"maxFrames":8,"maxWidth":640,"maxHeight":480,"maxFrameBytes":204800,"maxRequestBytes":3145728}
  }
}
```

FAPI-03/04/07 用 `FormData` 增加一个 `challengeId` 和按采集顺序重复的 JPEG `frames`；FAPI-07 再增加一个 `username`。由浏览器生成 `Content-Type` 和 boundary，不传 `frames[]`、`clientSummary`、`expectedAction`、`testType` 或调试字段。FAPI-05 只发送 `{"currentPassword":"<用户当次输入>"}`。错误按 `ApiResponse`（`code/message/data/timestamp`）读取，`data.errorCode` 如 `FACE_AUTH_FAILED` 用于局部交互；不依赖提示词解析。

| HTTP | 前端处理 |
| --- | --- |
| 400 / 413 | 输入或 multipart 不合法 / 数据过大；检查提交字段、帧数与编码预算，提交过则换挑战。 |
| 401 | FAPI-07 的 `FACE_AUTH_FAILED` 只影响本次登录；带 Bearer 的本人请求若收到真实鉴权 401，应用既有会话失效流程。 |
| 403 | 账号或权限不允许，保留会话，不绕开按钮或交换请求用途。 |
| 409 / 410 | 按 `CHALLENGE_INVALID`、`TEMPLATE_CONFLICT`、`CONSENT_CHANGED` 或 `CHALLENGE_EXPIRED` 刷新状态/说明，再取得新挑战。 |
| 422 | `REAUTH_FAILED` 保留有效 JWT；视觉拒绝按 `NO_FACE`、`MULTI_FACE`、`LOW_QUALITY`、`LIVENESS_FAILED` 提示，已提交则重开挑战。 |
| 429 | 使用 `Retry-After` 或 `data.retryAfterSeconds` 显示等待时间；不自动重试。 |
| 503 或代理非 JSON 502/504 | 作为服务不可用或提交结果未确认；不解析 HTML、不登出、不重放。登记和更新先查 FAPI-01；密码回退仍可使用。 |

Axios 配置按路由区分公开登录和受保护请求。请求拦截器不为公开挑战/登录添加 Bearer；响应拦截器只在应携带 JWT 的请求真正鉴权失败时清会话，不能因为 FAPI-07 的 401、FAPI-02/05 的 422 或上游网络失败清会话。成功人脸登录复用既有登录持久策略，登出后清除会话；模块 D 的 JWT 由本机 Bridge 按页面托管，与产品页面的会话机制独立。

## 采集与提交

入口为 [`frontend/src/modules/face-capture/`](../../../frontend/src/modules/face-capture/index.js)。由 `createCaptureState` 和 `reduceCapture` 管阶段、帧选择以及取消；用相机源、调度器、MediaPipe 适配和姿态平滑读帧；用 `encodeFrozenFrameJpeg` 编码冻结帧，最后 `buildFaceSubmitFormData` 按策略检查预算并构造协议请求。UI 负责显示提示和执行 FSM 副作用，不能重写服务端随机动作。

- 挑战到达后校验 `capturePolicy`，按服务端全部字段取值，不硬编码 `6/500/8`。用 `deriveChallengeDeadline` 结合 `expiresAt`、响应 `timestamp`、挑战 RTT 与 `performance.now()` 计算本地单调截止时间，定时提示过期。显示方向可适配镜像预览，上传保持非镜像。
- 登记与更新进入确认后可本地重拍，仍使用原未消费且未过期的挑战。正式前端的 LOGIN 可在 READY 后按 FSM 自动提交；工作台真人模式额外要求操作者手动开始并明确确认登录提交。无论哪种入口，开始提交时即丢弃挑战引用，不补传、不自动重跑。
- 超时、断网、代理错误均不能推断服务端未消费挑战。登记、更新先查 FAPI-01；登录重新走 FAPI-06，或按原密码流程回退。取消、超时、切后台要释放相机轨道与手持帧，原图、视频、向量和挑战原值不得持久化或写日志。

## 隔离联调与配置核对

### 第一类：`face-mock`

按[冻结 API 的隔离启动步骤和 M01～M14 场景表](../../api/face-auth-api.md#启动隔离联调)操作：双重隔离开关、test classpath 内存 H2、回环绑定和每次启动随机签名密钥。M01～M04 覆盖初始登记、重拍、挑战超时和 `LoginVO`，M05～M09 覆盖局部 401、视觉拒绝、更新、密码复验撤销和 503，M10～M14 覆盖管理员遗留模板撤销、冲突、限频、旧 JWT 和动态采集策略。场景只从受信任启动参数选定，HTTP 请求头或参数不能切换 Mock。这个 Profile 不执行真实人脸推理或正常 Profile 的模板写入。

### 第二类：正常 Profile + H2 + 回环合成推理

`IsolatedBusinessHarnessMain` 只在 Java 测试 classpath，绑定 `127.0.0.1`，每次使用独立内存 H2、合成账号和临时密钥。HTTP 请求经过真实 Tomcat、Spring Security、MyBatis、挑战事务、模板加密与 JWT 撤销。回环替身按私有 HTTP 契约工作，身份和拒绝只取决于合成输入或测试进程内控制；没有按浏览器请求头选择推理结果的入口。模块 D 仅支持这一类 `ISOLATED_H2`；独立的 `face-mock` 和 MySQL 联调不通过模块 D 的业务代理。运行方式见[工作台指南](p2-d4-test-console-guide.md#5-模块-d隔离业务链路)。

受信任的本机启动端向 Java 的 stdin 交付本轮合成口令与独立实例证明密钥，并将同一密钥和 `READY` 中的实例 ID、PID 交给 Bridge。Bridge 先在用于转发的同一条回环连接上核对带认证的实例证明，再发送口令、托管令牌或采集数据。仅凭端口、健康接口或 `ISOLATED_H2` 标签无法准入；连接或实例证明不符时，转发前返回 `BUSINESS_UPSTREAM_UNVERIFIED`。

业务写入发出后响应中断、超时或无法校验，Bridge 保留 `BUSINESS_RESULT_UNKNOWN` 并阻断业务写入和页面重置；刷新页面和新建 A/B/C 会话不会清除它。仍可查看健康、本人状态、固定 RBAC 检查和脱敏步骤，这些响应仅是观察。操作者可显式检查恢复。Bridge 先用一次性随机值核对连接上的实例身份，之后才在同一条连接上发送恢复查询所需的请求标识；只有同一可信 Java 测试实例为原请求提供可验证的终态才解除阻断。`UPSTREAM_FINISHED` 证明该请求已结束，不能证明成功、失败、回滚或挑战未消费；恢复后丢弃旧托管登录态，先用密码重登，再检查本人状态。原提交和挑战均不得重放。

未确认记录保存在 Bridge 内存，可在停机前导出脱敏摘要。本地 Bridge 停止和 Java 请求终态分别报告；局部停机或 Bridge 异常退出都不能证明旧请求未提交。无可信终态且恢复记录已丢失时，结束旧测试 Harness 后使用新的一次性 H2 实例。实例证明密钥、请求跟踪材料、挑战原值、JWT 和口令不进入页面导出或报告。

| 配置 | 正常隔离环境的填写原则 |
| --- | --- |
| `DB_URL`、`DB_USERNAME`、`DB_PASSWORD` | 只指向经批准的独立测试库；D1 用 harness 强制内存 H2。禁用非必要的 Redis、从库及外部依赖，不沿用开发机默认 MySQL 3306 或个人历史库。 |
| `JWT_SECRET`、`JWT_REVOCATION_MODE` | 独立随机签名材料（至少 32 字节）；按部署拓扑选择撤销模式。`DURABLE_DB_REQUIRED` 时每实例 `spring.datasource.hikari.maximum-pool-size >= 2 × 峰值并发 T2 + 其他主库流量余量`。T2 挂起时仍持有连接，权威撤销检查另取连接；余量覆盖过滤链、密码登录、限频和审计，实际 MySQL 压测后再定。 |
| `FACE_AUTH_ENABLED`、`FACE_AUTH_SERVICE_AVAILABLE`、`FACE_AUTH_CONSENT_VERSION` | 前两项默认 `false`，仅在明确批准的隔离环境启用；同意版本由后端签发、前端展示。匹配阈值为冻结候选，联调不改动。 |
| `FACE_TEMPLATE_KEY_VERSION`、`FACE_TEMPLATE_MASTER_KEY`、`FACE_TEMPLATE_PREVIOUS_KEYS` | 独立版本标签与 32 字节 AES 材料（标准 Base64 或 64 位十六进制）；旧版本密钥只用于读取。不能与业务 JWT 或限频密钥共用。 |
| `FACE_RATE_LIMIT_KEY`、`FACE_INTERNAL_TOKEN` | 各自独立的随机材料，令牌仅 Java 与私有推理端共享，不放入浏览器、工程配置或报告。 |
| `FACE_INFERENCE_BASE_URL`、`FACE_INFERENCE_CONNECT_TIMEOUT_MS`、`FACE_INFERENCE_READ_TIMEOUT_MS` | 只写获准私有 HTTP(S) 源地址，无路径、查询、凭证；连接默认 1500 ms，读取默认 5000 ms（含响应体）。JVM 必须以 `-Djdk.httpclient.disableRetryConnect=true` 启动，客户端不跟随重定向，不自动重发。 |
| `FACE_MODEL_BUNDLE_VERSION`、`FACE_PREPROCESS_VERSION`、`FACE_POLICY_VERSION` | D1/D2 预期依次 `r02-bundle-v1`、`r02-bgr112-sface-minifas80-v1`、`r02-policy-v1`，与服务实际配置严格一致。`application.properties` 中的 `r04-candidate-*` 是保留的默认占位。 |

有 MySQL 8.4 时才按审批执行 [V4_022](../../database/migrations/V4_022_face_auth_core.sql)：先核对选定 schema、启用外键检查、InnoDB `sys_user` 主键及角色和审计基线；同一连接显式设置 `@r00_expected_schema`。若目标四表已存在，先逐表确认定义，再由获准操作者设 `@r00_verified_existing=1`；迁移自行清除此确认标记。脚本无硬编码 `USE`，不能直接连团队共享库试跑。参考 [P1 隔离 MySQL 证据](p1-mysql84-e2-evidence.md)。

Java 将 `requestId`、`purpose`、`expectedAction`、三项版本和有序 `frames` 发往 `POST /internal/v1/face/analyze`，只使用 `X-Face-Internal-Token`，不转发客户端 JWT 或姿态摘要。响应 `modelVersion` 对齐请求 `modelBundleVersion`。不合法响应、版本冲突或连接故障均失败关闭，向外返回 `503 FACE_SERVICE_UNAVAILABLE`。D4 的端到端诊断 RTT 与私有推理纯耗时是两个量；D2 必须测真实业务 RTT 与超时风险，目前维持 5000 ms。

## 证据边界与 D2/D3 待办

- E0：冻结契约、默认关闭、源码/产物和配置隔离核对。E1：`face-mock`、合成数据下的正常 Java + H2 + 私有 HTTP 替身及模块 D 浏览器验收。D1 不用 H2 或合成替身代替真实模型与真实数据库评价。
- E2：[P1 MySQL 8.4](p1-mysql84-e2-evidence.md)和 [P2-C 隔离模型容器](p2-c-runtime-verification-evidence.md)分别证明数据库和模型侧范围。[D2-B 串联验收](p2-d2-real-integration-plan-and-sop.md#5-d2-b-无真人样本串联记录)验证了独立 MySQL、Java、Bridge 和正式模型联网工作及推理断连隔离；[D2-C 本人业务闭环](p2-d2-real-integration-plan-and-sop.md#6-d2-c-本人业务闭环)已完成单人手工 `D-01`–`D-14` 全链路与撤销净核（个人工程证据，不替代正式多主体独立评测）。

| D1 基线本机实测 | 结果 |
| --- | --- |
| 正常 Profile Java HTTP 新增专项（E1） | 7 通过、0 失败/错误/跳过，退出 0。`viewer` 和 `population` 各完成 14 步；覆盖私有请求版本、随机动作、无浏览器 JWT/诊断字段、版本失配失败关闭、挑战消费、失败更新保留旧模板、管理员限制及 503 时密码回退与本人撤销。 |
| 既有人脸、密码、JWT/RBAC Java 回归（E1） | 333 通过、0 失败/错误/跳过，退出 0。 |
| 工作台 Node 与 Windows 启停回归（E1） | 分别 71、27 通过；两组均退出 0、0 失败、0 跳过。 |
| Chrome 158.0.8127.108 工作台 E2E（E1） | 模块 D 14/14 步；异人合成登录 401 `FACE_AUTH_FAILED`，原 `/api/auth/me` 仍为 200；5 项代理负例通过，5 个本轮监听均释放。零相机调用、页面外联、令牌暴露、诊断上传字段、浏览器存储残留和页面异常。既有两条 A/B/C 浏览器回归均退出 0。 |
| 生产构建和保护路径（E0） | Vite 2,501 模块，扫描 169 个文件，无工作台或业务代理引用、`.wasm`、`.task`，临时构建目录已移入回收站。正常 Profile 生产代码、冻结推理/公共契约/迁移与历史证据无变更。 |

P2-D1-R01 隔离回归（E1）：Node 79 项、Windows PowerShell 5.1 启停 27 项、Java HTTP 专项 7 项均通过。Node 模拟 Bridge 至 Java 的登记响应丢失；Chrome 模拟浏览器未收到 Bridge 登录响应，并复验 14 步合成闭环、6 帧合成采集和 5 项代理边界。严格模式和自由模式 A/B/C Chrome 回归均通过。两类中断测试只覆盖各自链路，不将恢复检查记为原业务请求成功。

### 后续交付

- D2：按 [D2-A/B/C 计划与 SOP](p2-d2-real-integration-plan-and-sop.md) 使用隔离实例证明和固定恢复标记。D2-B 验证了 Java 的服务不可用 `503`、Bridge 的 `502 BUSINESS_RESULT_UNKNOWN` 以及同实例签名完成后的恢复；D2-C 由本人完成 `D-01`–`D-14` 真实完整闭环（含更新、1:1 登录、密码复验撤销清除载荷及撤销后 `401 FACE_AUTH_FAILED`）。5 次真人私有推理调用 P50 `1,237 ms`、P95/max `2,415 ms`、0 超时，读取超时维持 `5000 ms` 不调整。
- D3：与张蕊联调正式页面，重点核对局部 401、同意版本、服务下发策略、本地重拍、失效挑战、代理非 JSON、旧 JWT 拒绝、Nginx HTTPS 边界及功能关闭时原登录体验；同步消除本文档 §第二类 中仅限 H2 的历史过渡表述并在验收后冻结本指南，不前置放行正式 CP。
