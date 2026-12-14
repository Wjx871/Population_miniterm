# 人脸认证 API（公共契约 v1.0，已冻结）

除下述 FAPI-06 资格前置修订外，接口以 [R00 施工契约](../course/face-auth/f0-construction-contract.md) §2 的公共契约 **v1.0（2026-12-07 按原 v0.2 全部路径、字段、状态与错误语义正式冻结）** 为准。正常 Profile 已接入本人生命周期、公开登录挑战和 1:1 人脸登录；复验、登记、更新以及公开登录默认关闭。原密码登录、登出与鉴权契约照常使用。

| 接口 | 身份与入参 | 正常 Profile | 隔离 `face-mock` |
|---|---|---|---|
| FAPI-01 `GET /api/me/face/status` | Bearer，无入参 | 查询本人主库模板状态 | 合成状态 |
| FAPI-02 `POST /api/me/face/reauth` | Bearer，JSON `{purpose,currentPassword,consentAccepted,consentVersion}` | 当前密码复验、共享限频、一次性挑战和脱敏审计；功能关闭时返回 503 | 复验合成账号，返回内存挑战 |
| FAPI-03 `POST /api/me/face/enroll` | Bearer，multipart | 消费 ENROLL 挑战，推理通过后写入唯一有效模板；不可用时 503 | 登记合成状态 |
| FAPI-04 `POST /api/me/face/template/update` | Bearer，multipart | 消费 UPDATE 挑战，推理通过后按版本更新；不可用时 503；未注册旧 PUT | 更新合成模板版本 |
| FAPI-05 `POST /api/me/face/revoke` | Bearer，JSON `{currentPassword}` | 本人复验后原子撤销、清除模板字节；不依赖开关、推理或模板密钥 | 撤销合成状态，不退出 |
| FAPI-06 `POST /api/auth/face/challenge` | 公开，JSON `{username}` | 双维限频后仅向合格账号签发 LOGIN 挑战；资格不足统一 401；不可用时 503 | 统一签发合成登录挑战 |
| FAPI-07 `POST /api/auth/face/login` | 公开，multipart，加 `username` | 消费 LOGIN 挑战，完成视觉门禁和同账号模板比对后返回原 `LoginVO`；不可用时 503 | 仅允许隔离库的合成账号 `viewer` 取得既有 `LoginVO` |

正常 Profile 未开启或服务不可用时，两条公开路由对合法请求返回 503，不签发或消费挑战，也不签发 JWT。HTTP 头和查询参数不能启用 Mock。本人路由继续要求原有 JWT；过期、撤销或缺失 JWT 仍按原认证链返回 401（可能 `data=null`）。公开登录的 `401 FACE_AUTH_FAILED` 只表示本次登录失败，前端不要因此全局退出。本人密码不对返回 `422 REAUTH_FAILED`，保留有效 JWT。错误使用既有 `{code,message,data,timestamp}` 包装；限频返回 `data.retryAfterSeconds` 和 `Retry-After`。请求格式错误 400，上传大小超限 413。

FAPI-01 只使用认证用户 ID；状态为 `NOT_ENROLLED`、`ACTIVE` 或 `REVOKED`。日期为 Unix 毫秒，未适用字段显式返回 null。仅 `SYSTEM_ADMIN` 受人脸登记和更新限制；只要已有 ACTIVE 模板，`canRevoke` 就为 true，包括服务停用和管理员遗留模板的场景。状态查询异常返回 503，不伪装成未登记。

FAPI-02 的 `purpose` 仅接受 `ENROLL` 或 `UPDATE`。密码原样比对，须显式接受当前同意版本。挑战默认有效 120 秒，绑定本人、当前 JWT 会话及用途；更新还快照当前模板版本。挑战只存摘要和绑定信息，复验成功本身不改变模板。

FAPI-03 每个账号最多一个 ACTIVE 模板；撤销后登记生成新的登记周期。FAPI-04 成功更新会替换密文、生成新的 `templateVersion`，并保留原 `enrolledAt`；并发或挑战版本不符返回 409。推理调用前挑战已经独立消费，推理或后续提交失败不会恢复挑战，原模板和同意记录保留。成功才提交模板、同意和脱敏审计。

FAPI-05 每次都要原样复验当前密码、通过本人共享限频并重新检查账号和会话；`SYSTEM_ADMIN` 可以清理本人遗留模板。撤销会在同一事务清空密文、nonce、认证标签，撤回有效同意。重复撤销保留首次 `revokedAt`；未登记仍为 NOT_ENROLLED。撤销不注销 JWT。查询、撤销在推理或模板密钥不可用时仍可单独使用；两者均需要主库，撤销另需独立限频密钥。

FAPI-06 接收单字段 JSON（上限 4 KiB），`username` 去除首尾空格后必须非空、最多 50 码点、无控制字符。按传输对端地址和规范化用户名双维限频；客户端转发头不参与。正常 Profile 仅向用户名精确匹配、账号和角色均启用、非 SYSTEM_ADMIN 且具有 ACTIVE 模板的账号签发挑战，绑定用户与模板版本。未知、未登记、撤销、停用、角色停用或受限等情况统一返回 HTTP 401，`data` 仅含 `errorCode=FACE_LOGIN_INELIGIBLE`，`message` 为“当前无法使用人脸登录，请使用密码登录。”。不签发挑战；前端保留账号输入与密码入口，不启动相机或姿态引导，不触发全局退出。

本次修订接受可区分当前是否具备登录资格的取舍，不披露具体拒绝原因。拒绝请求仍计入双维限频，超限优先返回 429。签发不保证登录成功，FAPI-07 仍一次性消费并复核最新资格及模板版本。

FAPI-07 沿用相同用户名规范和独立的登录尝试限频桶，要求挑战与提交的规范化用户名精确一致。过期挑战返回 410，其他用途、其他账号或已消费的挑战返回 409。服务先独立消费挑战，再进行推理；提交后的视觉拒绝、比对失败或系统错误需要重新获取挑战，不能重复使用。视觉错误 422 在账号判定之前返回。视觉通过后，未知或不符合准入条件的账号、失效的模板版本以及低相似度均返回同一 `401 FACE_AUTH_FAILED`。只有当前账号的有效模板才参与比对，匹配成功且事务提交后才返回原 `LoginVO`；复用 `/api/auth/me`、权限校验和 `/api/auth/logout`。成功更新最近登录时间，人脸路径不记录客户端原始 IP。

## 上传与采样

三条上传路由只接收 `multipart/form-data` 请求体，无查询参数。前端交由 `FormData` 生成 boundary。依次追加单值 `challengeId`、按采集顺序重复的 JPEG 文件 part `frames`；FAPI-07 另需单值 `username`。拒绝 `frames[]`、重复单值、未知字段、压缩请求和畸形 multipart。允许 3 至 8 帧，每帧最多 200 KiB，总请求（含边界）最多 3 MiB。Java 入口在内存校验媒体类型与 JPEG 魔数；完整解码、像素和视觉门禁由内网推理服务负责。

挑战返回 `capturePolicy`，包括 `targetFrames`、`captureIntervalMs`、`maxFrames`、`maxWidth`、`maxHeight`、`maxFrameBytes` 和 `maxRequestBytes`。候选值 `6/500/8` 指目标 6 帧、间隔 500 ms、上限 8 帧；`8/750/8` 是另一联调用例。按正脸、规定动作、回正采集；显示可镜像，上传保持非镜像。重拍在未提交前可沿用挑战，提交后不要自动重放，失败或结果不明时按错误或重新查状态处理。策略启动校验拒绝目标小于 3、目标大于上限、上限大于 8 或间隔非正数。

## 私有推理配置（仅获准环境）

保持 `face.auth.enabled` 和 `face.auth.service-available` 默认 false。登记、更新、复验和公开登录可用需要两个开关、有效的模板密钥，以及配置正确的私有客户端。共享限频另需独立的 `FACE_RATE_LIMIT_KEY`。客户端读取 `FACE_INFERENCE_BASE_URL`（HTTP(S) 源地址，不含路径、查询或凭证）、`FACE_INTERNAL_TOKEN`、`FACE_INFERENCE_CONNECT_TIMEOUT_MS`（默认 1500）、`FACE_INFERENCE_READ_TIMEOUT_MS`（默认 5000，含响应体）。`FACE_MODEL_BUNDLE_VERSION`、`FACE_PREPROCESS_VERSION`、`FACE_POLICY_VERSION` 要与推理端完全一致。余弦阈值 `FACE_MATCH_THRESHOLD`（默认 `0.40`，有效范围为开区间 `(0, 1)`）及默认版本号均为候选值，等待真实样本校准与冻结。

启用实际私有客户端时须在 JVM 启动参数加 `-Djdk.httpclient.disableRetryConnect=true`。JDK 按进程读取此开关；未设时客户端不可用，应用不在运行中修改全局属性。客户端不跟随重定向、不重放请求体，且不透传浏览器 JWT。隐藏响应内部 ID、模型分数和向量；不可识别的报文、版本错配、连接或推理不可用返回公开 503。批准使用真实库和模型前继续用下面的隔离 Mock。

使用 `security.jwt.revocation.mode=DURABLE_DB_REQUIRED` 时，T2 持有主库连接，权威 JWT 撤销查询会挂起 T2 另取一条主库连接。每实例按 `spring.datasource.hikari.maximum-pool-size >= 2 × 峰值并发 T2 + 其他主库流量余量` 规划，余量须覆盖密码登录、过滤链、限频、审计和后台任务。该预算以受外部约束的 T2 并发上限为前提；上线前须用隔离 MySQL 复测。等待私有推理 HTTP 时不占用 T1/T2 的主库连接。

## 启动隔离联调

从仓库根目录在 PowerShell 7 启动。仅在本机回环地址运行，使用测试 classpath 的独立内存 H2 和已有合成账号；每次启动生成专用签名密钥。这里无需任何真实数据库、Redis、Python 推理服务或模型。

```powershell
$env:FACE_MOCK_SHELL_ENABLED = 'true'
$env:FACE_MOCK_DEDICATED_ISOLATION = 'true'
$env:FACE_MOCK_JWT_SECRET = [Convert]::ToBase64String([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(48))
mvn -o test-compile spring-boot:run "-Dspring-boot.run.profiles=face-mock" "-Dspring-boot.run.useTestClasspath=true" "-Dspring-boot.run.arguments=--face.auth.mock-shell.scenario=M04"
```

启动守卫拒绝未双重启用、生产 Profile、非回环、非专用内存 H2、默认开发 JWT 密钥、真实人脸开关或外部业务依赖。请勿复用任何环境的业务签名密钥。Mock 提交、挑战及模板状态仅驻留进程内存，重启清空；Mock 登录成功的 JWT 只用于该隔离实例的合成账号，实际使用原 `/api/auth/me` 与 `/api/auth/logout` 验证联调。

通过启动参数配置服务端场景，例如 `--face.auth.mock-shell.scenario=M07`、`--face.auth.mock-shell.errors.UPDATE=LIVENESS_FAILED`。错误覆盖键为 `STATUS`、`REAUTH`、`ENROLL`、`UPDATE`、`REVOKE`、`LOGIN_CHALLENGE`、`LOGIN`；值为公共契约 v1.0（原 v0.2 §12）的错误码。429 可配置 `face.auth.mock-shell.retry-after-seconds`。M14 可附加 `--face.auth.mock-shell.target-frames=8 --face.auth.mock-shell.capture-interval-ms=750 --face.auth.mock-shell.max-frames=8` 核对策略更新。

| 场景 | 联调观察点 |
|---|---|
| M01 | 初始 NOT_ENROLLED，复验并提交后 ACTIVE，登记和更新时间有效。 |
| M02 | 提交前前端本地重拍，使用同一个挑战直接提交；服务端不用另收密码。 |
| M03 | 登记提交返回 410；重新复验发新挑战，模板保持原状。需模拟 422 时，用 M01 并覆盖 ENROLL 的错误码。 |
| M04 | 从公开挑战到人脸登录 `LoginVO`；复用原登录态和权限处理。 |
| M05 | 公开登录返回 401 `FACE_AUTH_FAILED`，不要触发全局退出。 |
| M06 | 默认 `NO_FACE`；可覆盖为 `MULTI_FACE`、`LOW_QUALITY`、`LIVENESS_FAILED`。 |
| M07 | 初始 ACTIVE；更新成功更换版本，保持登记时间。配置 UPDATE 错误可验证旧版本保留。 |
| M08 | 初始 ACTIVE；错误密码 422，正确撤销变为 REVOKED，会话仍有效。 |
| M09 | 登录挑战 503；本人状态可查且可模拟撤销。断网和代理非 JSON 502/504 从客户端或隔离代理模拟。 |
| M10 | 用已有合成管理员密码登录后查询遗留 ACTIVE，`roleRestricted=true`，仍可本人撤销。 |
| M11 | 提交默认 409 `CHALLENGE_INVALID`；可覆盖 `TEMPLATE_CONFLICT`，前端重查状态。 |
| M12 | 复验返回 429 和重试时间；另用无效 JWT 请求本人接口验证原 401。 |
| M13 | 用正常密码登录合成账号，调用原登出，再用旧令牌查状态得到 401。重新登录后内存模板仍在。 |
| M14 | 默认 `6/500/8`，再以 `8/750/8` 启动。前端从响应读取，非法策略服务端拒绝启动。 |
