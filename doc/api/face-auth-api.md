# 人脸认证 API（R03，候选 v0.2）

接口以 [R00 施工契约](../course/face-auth/f0-construction-contract.md) §2 的公共 v0.2 候选为准，待张蕊与后端共同确认 v1.0。R03 默认关闭人脸真实能力，未接入推理或模板登记、更新、撤销、登录逻辑。原密码登录、登出与鉴权契约照常使用。

| 接口 | 身份与入参 | 正常 Profile | 隔离 `face-mock` |
|---|---|---|---|
| FAPI-01 `GET /api/me/face/status` | Bearer，无入参 | 查询本人主库模板状态 | 合成状态 |
| FAPI-02 `POST /api/me/face/reauth` | Bearer，JSON `{purpose,currentPassword,consentAccepted,consentVersion}` | 当前密码复验、共享限频、一次性挑战和脱敏审计；功能关闭时返回 503 | 复验合成账号，返回内存挑战 |
| FAPI-03 `POST /api/me/face/enroll` | Bearer，multipart | 合法请求 503 | 登记合成状态 |
| FAPI-04 `POST /api/me/face/template/update` | Bearer，multipart | 合法请求 503；未注册旧 PUT | 更新合成模板版本 |
| FAPI-05 `POST /api/me/face/revoke` | Bearer，JSON `{currentPassword}` | 合法请求 503 | 撤销合成状态，不退出 |
| FAPI-06 `POST /api/auth/face/challenge` | 公开，JSON `{username}` | 合法请求 503 | 统一签发合成登录挑战 |
| FAPI-07 `POST /api/auth/face/login` | 公开，multipart，加 `username` | 合法请求 503 | 仅允许隔离库的合成账号 `viewer` 取得既有 `LoginVO` |

正常 Profile 的五个未实现业务路由不写模板、不消费挑战、不签发 JWT。HTTP 头和查询参数不能启用 Mock。除两个公开 **POST** 外，本人路由继续要求原有 JWT；过期、撤销或缺失 JWT 仍按原认证链返回 401（可能 `data=null`）。公开登录的 `401 FACE_AUTH_FAILED` 只表示本次登录失败，前端不要因此全局退出。本人密码不对返回 `422 REAUTH_FAILED`，不撤销 JWT。错误使用既有 `{code,message,data,timestamp}` 包装；限频返回 `data.retryAfterSeconds` 和 `Retry-After`。请求格式错误 400，上传大小超限 413。

FAPI-01 只使用认证用户 ID；状态为 `NOT_ENROLLED`、`ACTIVE` 或 `REVOKED`。日期为 Unix 毫秒，未适用字段显式返回 null。仅 `SYSTEM_ADMIN` 受人脸登记和更新限制；只要已有 ACTIVE 模板，`canRevoke` 就为 true，包括服务停用和管理员遗留模板的场景。该字段表示契约规定的能力；R03 正常 Profile 的 FAPI-05 尚未实现。状态查询异常返回 503，不伪装成未登记。

FAPI-02 的 `purpose` 仅接受 `ENROLL` 或 `UPDATE`。密码原样比对，须显式接受当前同意版本。挑战默认有效 120 秒，绑定本人、当前 JWT 会话及用途；更新还快照当前模板版本。只有挑战摘要和同意版本写库；登记/更新成功的同意记录留待后续业务事务。复验成功本身不改变模板。

## 上传与采样

三条上传路由只接收 `multipart/form-data` 请求体，无查询参数。前端交由 `FormData` 生成 boundary。依次追加单值 `challengeId`、按采集顺序重复的 JPEG 文件 part `frames`；FAPI-07 另需单值 `username`。拒绝 `frames[]`、重复单值、未知字段、压缩请求和畸形 multipart。允许 3 至 8 帧，每帧最多 200 KiB，总请求（含边界）最多 3 MiB。R03 在内存校验媒体类型与 JPEG 魔数，尚不执行完整 JPEG 解码、像素尺寸或视觉核验。

挑战返回 `capturePolicy`，包括 `targetFrames`、`captureIntervalMs`、`maxFrames`、`maxWidth`、`maxHeight`、`maxFrameBytes` 和 `maxRequestBytes`。候选值 `6/500/8` 指目标 6 帧、间隔 500 ms、上限 8 帧；`8/750/8` 是另一联调用例。按正脸、规定动作、回正采集；显示可镜像，上传保持非镜像。重拍在未提交前可沿用挑战，提交后不要自动重放，失败或结果不明时按错误或重新查状态处理。策略启动校验拒绝目标小于 3、目标大于上限、上限大于 8 或间隔非正数。

## 启动隔离联调

从仓库根目录在 PowerShell 7 启动。仅在本机回环地址运行，使用测试 classpath 的独立内存 H2 和已有合成账号；每次启动生成专用签名密钥。这里无需任何真实数据库、Redis、Python 推理服务或模型。

```powershell
$env:FACE_MOCK_SHELL_ENABLED = 'true'
$env:FACE_MOCK_DEDICATED_ISOLATION = 'true'
$env:FACE_MOCK_JWT_SECRET = [Convert]::ToBase64String([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(48))
mvn -o test-compile spring-boot:run "-Dspring-boot.run.profiles=face-mock" "-Dspring-boot.run.useTestClasspath=true" "-Dspring-boot.run.arguments=--face.auth.mock-shell.scenario=M04"
```

启动守卫拒绝未双重启用、生产 Profile、非回环、非专用内存 H2、默认开发 JWT 密钥、真实人脸开关或外部业务依赖。请勿复用任何环境的业务签名密钥。Mock 提交、挑战及模板状态仅驻留进程内存，重启清空；Mock 登录成功的 JWT 只用于该隔离实例的合成账号，实际使用原 `/api/auth/me` 与 `/api/auth/logout` 验证联调。

通过启动参数配置服务端场景，例如 `--face.auth.mock-shell.scenario=M07`、`--face.auth.mock-shell.errors.UPDATE=LIVENESS_FAILED`。错误覆盖键为 `STATUS`、`REAUTH`、`ENROLL`、`UPDATE`、`REVOKE`、`LOGIN_CHALLENGE`、`LOGIN`；值为候选 §12 的错误码。429 可配置 `face.auth.mock-shell.retry-after-seconds`。M14 可附加 `--face.auth.mock-shell.target-frames=8 --face.auth.mock-shell.capture-interval-ms=750 --face.auth.mock-shell.max-frames=8` 核对策略更新。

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
