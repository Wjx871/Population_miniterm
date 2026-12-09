# P2-D3 人脸认证后端联调交付指南 v1.0

接入从 `face-mock` 开始：张蕊可先用冻结 API、合成数据和仓库内采集核心实现正式 Vue 页面，并核对 M01～M14。本指南冻结的是 **MVP 后端交付版本**；正式页面、HTTPS 和系统验收分别留在 R07、R08。本轮未启动 Azure、MySQL 或真实相机。

## 1. 交付基线与责任边界

| 项目 | 冻结记录 |
| --- | --- |
| 交付分支 | `personal/walker/face-auth/p2-d3-backend-handoff`；从验收分支 `personal/walker/face-auth/p2-d2-real-integration` 的 `ecb89d4d269a9d6670d68c9260f547f67afa5ce5` 派生。D2-C 实际运行源码冻结于 `6f19d4270d3c054f4bd4788c7462a12c0ba2ebc2`，后续 D2-B/C 提交记录证据。 |
| 权威公共契约 | [人脸认证 API v1.0](../../api/face-auth-api.md)、[认证与 RBAC](../../api/auth-rbac-api.md)。本指南是接入顺序和配置说明；路径、字段、状态码以这两份契约为准。 |
| 私有边界 | [F0 私有协议与测试夹具](f0-construction-contract.md)，Java 调 `POST /internal/v1/face/analyze`。D2 实测版本：模型包 `r02-bundle-v1`、预处理 `r02-bgr112-sface-minifas80-v1`、策略 `r02-policy-v1`。 |
| 已实现并验证 | 正式 FAPI-01～07、Python R02、密码/JWT/RBAC、登记/更新/撤销及载荷清除、A/B/C/D 隔离工具，覆盖离线、真实隔离基础设施和本人闭环，证据见 §7。 |
| 尚未验证 | 张蕊正式 Vue 页面和目标 Nginx HTTPS、目标拓扑的双实例和负载、多主体独立识别/PAD 及全链路数据保留边界；不将工作台结果等同于这些验证。 |

发现差异时，提供交付分支及 SHA、M 场景或 FAPI 编号、脱敏复现步骤、HTTP/业务码和预期结果；不要附口令、挑战原值、JWT、原图、HAR 或生物特征。张蕊与 walker 对齐影响和责任；涉及公共语义或采集协议的修订须双方书面确认、先更新权威契约再更新实现与对应测试。现版和历史回执不覆写，后续结论按新提交记录。小 g 已独立复核并签收 D3。正式 CP 为 **13/28 PASS（46.4%）**；CP-23、G2 **PASS**，G0/G1/G3 **BLOCKED**，G4/G5 **NOT_STARTED**。G2 是独立业务阶段验收，不放行真实数据、模型资产或部署；详见 [CP 复审与最终裁定](p2-d3-cp-evidence-review.md#7-小-g-最终裁定2026-12-09)。

## 2. Vue 接入顺序与错误处理

| 流程 | 顺序 |
| --- | --- |
| 首次登记／撤销后重新登记 | 原密码登录 → FAPI-01 读状态、能力位及同意文本和版本 → 用户主动同意 → FAPI-02（`ENROLL`）→ 按挑战采集与确认 → FAPI-03 → 确认 `ACTIVE`。 |
| 更新 | FAPI-01（`canUpdate`）→ 以当前同意版本走 FAPI-02（`UPDATE`）→ 采集与确认 → FAPI-04（POST）→ 核对 `templateVersion` 变更、`enrolledAt` 不变。更新失败不得在界面上把旧模板标记为失效。 |
| 人脸登录 | FAPI-06（仅用户名）→ 按当前挑战采集 → FAPI-07（同一规范化用户名）→ 成功才用现有 `LoginVO` 建会话 → 原 `/api/auth/me`、业务权限与 `/api/auth/logout`。 |
| 本人撤销 | FAPI-01（`canRevoke`）→ FAPI-05（当次密码，不取挑战）→ 核对 `REVOKED`。撤销会清除模板载荷和有效同意，不注销 JWT；`SYSTEM_ADMIN` 有遗留有效模板仍可清理本人模板。 |
| 密码回退 | 人脸关闭、不具备能力、拒绝相机、普通拒绝或推理不可用时，仍走原 `POST /api/auth/login`。不把人脸检查放在密码登录或登出的前置路径。 |

| 接口 | 请求概要 | 成功响应 `data` |
| --- | --- | --- |
| FAPI-01 `GET /api/me/face/status` | Bearer，无入参 | `FaceStatus` |
| FAPI-02 `POST /api/me/face/reauth` | Bearer，JSON：`purpose`（`ENROLL`/`UPDATE`）、`currentPassword`、`consentAccepted`、`consentVersion` | `FaceChallenge` |
| FAPI-03 `POST /api/me/face/enroll` | Bearer，multipart：`challengeId`、按序重复 JPEG `frames` | `FaceStatus` |
| FAPI-04 `POST /api/me/face/template/update` | Bearer，multipart 同 FAPI-03，用 UPDATE 挑战 | `FaceStatus` |
| FAPI-05 `POST /api/me/face/revoke` | Bearer，JSON：`currentPassword` | `FaceStatus` |
| FAPI-06 `POST /api/auth/face/challenge` | 公开，无 Bearer，JSON 仅 `username`，≤4 KiB | `FaceChallenge` |
| FAPI-07 `POST /api/auth/face/login` | 公开，无 Bearer，multipart 同 FAPI-03，另带 `username` | 原 `LoginVO`：`token`、`tokenType`、`expiresIn`、`user` |

- `FaceStatus`：按 `status`（`NOT_ENROLLED`、`ACTIVE`、`REVOKED`）和 `canEnroll/canUpdate/canRevoke` 渲染；处理 `roleRestricted`、`faceServiceAvailable`、`templateVersion` 及可空毫秒时间 `enrolledAt/updatedAt/revokedAt`。`faceServiceAvailable` 是业务可用配置标志，不代替实时探针。显示 `consent.text` 并用当次 `consent.version`，不默认勾选；密码原样提交、用后清空，不进 store。
- `FaceChallenge`：读取 `challengeId/purpose/action/expiresAt/expiresIn/capturePolicy`，保留顶层 `timestamp` 用于倒计时。策略包含 `targetFrames/captureIntervalMs/maxFrames/maxWidth/maxHeight/maxFrameBytes/maxRequestBytes`；不写死 `6/500/8`。登录用户名首尾按契约规范处理，保留大小写；用户名修改后换挑战。multipart 交由浏览器生成 boundary，不传 `frames[]`、`clientSummary`、`expectedAction`、查询串或其他诊断字段。冻结上传入口接受 3～8 帧、每帧最多 200 KiB、总请求（含边界）最多 3 MiB；尺寸由本次策略约束，候选为 640×480。
- 现有 [Axios 请求层](../../../frontend/src/api/request.js)默认追加 Bearer、解包 `data`，且将 401 作为全局退出；仅设置 `rawResponse` 不会绕开 HTTP 401 分支。R07 为 FAPI-06/07 使用不附 Bearer 且局部处理失败的请求实例，或在请求和响应拦截两侧明确分流。FAPI-02/06 保留整个 `ApiResponse`；FAPI-07 成功时复用 [现有 Pinia 登录态](../../../frontend/src/stores/user.js)的 `setLoginInfo`。公开失败不覆盖已有密码会话；取消、切换账号或密码登录成功后，忽略已失去归属的迟到人脸响应。

| HTTP / 情况 | 页面处理 |
| --- | --- |
| 400 `INVALID_REQUEST` / 413 `PAYLOAD_TOO_LARGE` | 检查字段和帧/请求预算；代理可能返回非 JSON 的 413。已提交时不再使用原挑战。 |
| 401 | 公开 FAPI-07 `FACE_AUTH_FAILED` 只提示本次认证失败，保留已有会话，不揭示账号状态；受保护接口的真实 JWT 401（可能 `data=null`）沿用全局会话失效。 |
| 403 `FACE_FORBIDDEN` | 说明当前操作受限并保留会话；用服务端能力位引导，不把 UI 隐藏当安全控制。 |
| 409 / 410 | `CHALLENGE_INVALID`、`CHALLENGE_EXPIRED`：结束本次并重新取挑战；`TEMPLATE_CONFLICT`：先用 FAPI-01 核对最新状态和能力，再决定是否重新复验；`CONSENT_CHANGED`：重查 FAPI-01，展示新内容并重新确认。 |
| 422 | `REAUTH_FAILED` 清密码输入但保留会话；`CONSENT_REQUIRED` 由用户重新确认；`NO_FACE/MULTI_FACE/LOW_QUALITY/LIVENESS_FAILED` 提示视觉失败。FAPI-07 视觉判定在账号/模板裁决之前，不能用 422 推断账号是否存在。 |
| 429 | 读取 `Retry-After` 或 `data.retryAfterSeconds`，告知等待时间，不自动重试。 |
| 明确返回 503 FACE_SERVICE_UNAVAILABLE | 提示人脸暂不可用，保留原密码入口和会话。不得复用已经提交的挑战；本人状态/撤销可按各自合同独立尝试。 |
| 超时、断网、代理非 JSON 502/504 或无法判断写入是否完成的 5xx | 若写请求已发出且没有确定结果，显示“结果未确认”，暂停同类写入，禁止重放。登记、更新、撤销先查 FAPI-01；查询只反映观察时状态，旧请求仍可能提交时继续等待或人工核对。FAPI-06 仅取挑战，失败可回退密码；重新尝试人脸登录须获取新挑战。 |

## 3. 采集模块与页面分工

公开入口是 [`frontend/src/modules/face-capture/index.js`](../../../frontend/src/modules/face-capture/index.js)，可通过 Vue 源码直接导入；`/core/index.js` 是工作台的本地映射。各模块的使用顺序：

1. **挑战与 FSM**：`validateCapturePolicy` 校验服务端策略；`deriveChallengeDeadline(expiresAt, serverTimestamp, receivedAtMs, challengeRttMs)` 用收到响应时的 `performance.now()` 和 RTT 创建单调截止时间。`createCaptureState` 与 `reduceCapture` 按挑战驱动正脸→指定物理方向→回正；由 UI 执行返回的副作用并过滤旧 `epoch`。
2. **取帧与引导**：`createCameraFrameSource` / `createVideoFrameSource` 管相机及视频帧，`createFrameScheduler` 管分析调度，`createPoseSmoother` 产出平滑引导；资产获准后才启用 `createMediaPipeWorkerAdapter`，取同源 Worker/WASM/模型。Mock 可用 `createSyntheticFrameSource` 与 `createSyntheticPoseAdapter` 或测试用临时程序帧，验证 UI 时无需相机或下载模型。镜像仅用于预览，方向按本人身体，上传始终非镜像；本地姿态/质量只引导采集。
3. **确认与上传**：登记、更新在 `CONFIRM` 显示内存正脸预览；`RECAPTURE` 只在原挑战未提交且未过期时重拍。按 [F0 冻结的采集语义](f0-construction-contract.md)正式 LOGIN 进入 `READY` 后单次推进提交；工作台真人另要求手动确认。用 `encodeFrozenFrameJpeg` 编码冻结帧、`buildFaceSubmitFormData({ challengeId, frames, username, policy })` 校验预算并构造提交。发出即标记不可复用，清预览和手持帧；结果或终止后释放挑战引用，结果不明也不重放。
4. **页面工作**：实现导航、同意与密码对话框、相机权限与预览、物理动作提示、倒计时、按钮禁用、确认/重拍、错误反馈和密码入口；在取消、过期、切后台、组件卸载和完成时关闭相机、调度、Worker 及预览 URL。禁止把帧、特征、口令、挑战写入持久存储或日志。模块 D 是隔离测试参考，不复制它的 Bridge、JWT 托管、测试步骤或安全恢复 UI 到正式页面。

## 4. 联调环境与恢复

| 环境 | 立即可用的用途 | 限制及准入 |
| --- | --- | --- |
| `face-mock` | 正式 Vue API/状态/错误/密码回退与 M01～M14；使用测试 classpath 的专用内存 H2 | 本机回环、两项开关、每次独立签名密钥、仅合成账号，不做真实推理或真实模板写入。 |
| D1 `ISOLATED_H2` | 正常 Java Profile + 内存 H2 + 回环 HTTP 合成推理，测试模块 D 真实业务代码、异人合成负例、实例证明和恢复 | [工作台 §5](p2-d4-test-console-guide.md#5-模块-d隔离业务链路)；在 `frontend/` 跑 `node tools/p2-d4-diagnostics/verify_business_console.mjs`。Harness 只在 test classpath；H2 与 Bridge 恢复记录均为本轮内存状态，不用于正式页面或精度结论。 |
| D2 `ISOLATED_MYSQL` | 正常 Java Profile + 独立 MySQL 8.4.8 + 正式 Python 模型服务，可验证真实持久化、撤销及私有链路 | [D2 启停、实例证明与恢复 SOP](p2-d2-real-integration-plan-and-sop.md)；仅批准的隔离库、私网、模型与操作者。D2-B 合成无真人，D2-C 仅批准的本人测试。不得连接共享库、默认 3306、P1 历史实例或普通业务实例。 |

在仓库根用 PowerShell 7 启动 Mock。空闲终端用 `Ctrl+C` 停止，退出该专用终端丢弃测试环境变量。开发时 Vue 通过 [Vite 同源 `/api` 代理](../../../frontend/vite.config.js)指向默认 `http://127.0.0.1:8080`（若通过 `SERVER_PORT` 改端口，同时设置 `VITE_BACKEND_TARGET`）；不要启用对外监听，也不要用组内通用启动器去连接共享数据库。

```powershell
$env:FACE_MOCK_SHELL_ENABLED = 'true'
$env:FACE_MOCK_DEDICATED_ISOLATION = 'true'
$env:FACE_MOCK_JWT_SECRET = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(48))
./mvnw.cmd -o test-compile spring-boot:run '-Dspring-boot.run.profiles=face-mock' '-Dspring-boot.run.useTestClasspath=true' '-Dspring-boot.run.arguments=--face.auth.mock-shell.scenario=M04'
```

若没有 Maven 本地缓存，先按课程环境准备依赖。切换场景应更换启动参数并重启。M04/M05/M13 用合成 `viewer`；M10 用隔离库已有合成管理员，均不得换成真实账号。以下是 [冻结场景表](../../api/face-auth-api.md#启动隔离联调)的页面观察点，非本轮新验收结果；HTTP 请求不能选择场景。

| 场景 | 可检查的页面结果 |
| --- | --- |
| M01 | 初始未登记，完成复验和登记后为 ACTIVE，展示登记/更新时间。 |
| M02 | 未提交先本地重拍，同一个挑战提交，不再索取密码。 |
| M03 | 登记返回 410；复验取得新挑战，原模板状态不变。用 M01 加 ENROLL 错误覆盖模拟 422。 |
| M04 | 公开挑战及人脸登录成功，复用 `LoginVO`、权限和原会话逻辑。 |
| M05 | 公开登录 401 `FACE_AUTH_FAILED`，已有会话可继续访问 `/api/auth/me`。 |
| M06 | 默认 `NO_FACE`，可覆盖 `MULTI_FACE/LOW_QUALITY/LIVENESS_FAILED`，都在页面局部处理。 |
| M07 | 更新换版本、保留原登记时间；可加 `--face.auth.mock-shell.errors.UPDATE=LIVENESS_FAILED` 验证旧版保留。 |
| M08 | ACTIVE 下错密码 422；正确撤销变为 REVOKED，JWT 仍可用。 |
| M09 | 挑战 503，状态仍可查、本人撤销可用；断网/代理非 JSON 502/504 由客户端或隔离代理模拟。 |
| M10 | 合成管理员的遗留 ACTIVE：`roleRestricted=true`，可本人撤销、不可登记或更新。 |
| M11 | 提交 409 `CHALLENGE_INVALID`；可覆盖 `TEMPLATE_CONFLICT` 验证重查状态。 |
| M12 | 复验 429 与等待时间；另用无效 JWT 访问本人接口核对真正 401。 |
| M13 | 原登出后旧 JWT 查询为 401，重新登录后模板仍在。 |
| M14 | 从响应读 `6/500/8`；另启 `--face.auth.mock-shell.target-frames=8 --face.auth.mock-shell.capture-interval-ms=750 --face.auth.mock-shell.max-frames=8` 复验 `8/750/8`；非法策略拒绝启动。 |

模块 D 仅信经同一回环连接验证的专用 Harness：H2 用 `D1-HARNESS-V1`，MySQL 用绑定实际配置摘要的 `D2-HARNESS-V1`；Profile 字符串、地址或通用健康响应不能放行。两者写入后结果不明都会锁住业务写入，刷新/重置无效。同实例只接受经验证的 `FINISHED`，表示已结束，不表示提交成功或回滚；清旧登录态后密码重登、查本人状态。**H2** 在 Bridge 进程内保留未确认状态，异常重启丢失记录须先停净旧测试实例再开新库。**MySQL** 按 SOP 持久化仓外恢复标记，保留并复用，不删除或换路径；发现旧实例 `PRIOR_INSTANCE_UNKNOWN`，先外部证实旧进程和事务已停止，再重登、查 FAPI-01 并手动确认。手动确认仅用于旧实例，不覆盖同实例的签名仲裁。停机回执分别说明本地已停止与远端结果是否未确认。

## 5. 客户端资产和使用准入

[锁版资产准入报告](p2-d2-client-guide-assets-admission.md)将 `@mediapipe/tasks-vision@0.10.35` 与官方 `Face Landmarker float16/1` 标为 **CONDITIONAL_PASS：仅本机回环、无相机合成验证**。资产已按流程准备时，从仓库根运行 `node frontend/tools/p2-d2-guide-assets/fetch_and_verify_assets.mjs --verify-only`，校验锁文件中的成员、字节与 SHA-256；从 [manifest.lock.json](../../../frontend/tools/p2-d2-guide-assets/manifest.lock.json)核对冻结来源。校验通过表示资产字节一致，不授予使用或分发权限。

- D2-C 对 **walker 本人** 的当轮书面准入单独覆盖锁版真机使用、合成业务账号、香港 Azure 私网 SSH 传输及脱敏保留。它不覆盖张蕊、其他同学、新一轮真人采集或学校网络/正式部署。
- 课程网络同源自托管也会向其他人交付 JS/WASM/模型副本，目前未放行；公开再分发与正式部署也未放行。交付分支不随附第三方 SDK、WASM、模型、运行密钥与授权材料原件。
- 张蕊现在可用 Mock 和程序合成帧开发 Vue，先完成状态机、方向显示、动态策略、上传格式及错误交互。R07 接入真实资产前，由负责人确认精确 SDK/WASM 构建及第三方组件许可/版权/NOTICE，核对锁版模型和元数据来源、训练权利链及用途边界，评估条款中的遥测；验证目标同源路径、CSP、无外联及受众权限。浏览器回环零外联证据不等于生产零遥测。书面放行后按批准渠道获取并验散列，不通过临时 CDN 或提交产物绕行。

## 6. 隔离联调与配置核对

[pom.xml](../../../pom.xml) 编译目标 Java 17、Spring Boot 3.5.3；[Maven Wrapper](../../../.mvn/wrapper/maven-wrapper.properties) 固定 Maven 3.9.16。本机 D3 核验为 Maven 3.9.16 / JDK 21.0.7；D2 已实测隔离 MySQL 8.4.8。配置以 [application.properties](../../../src/main/resources/application.properties) 为准；下表只提供键名和填写原则。

| Java 配置入口 | 注入原则 |
| --- | --- |
| `DB_URL`、`DB_USERNAME`、`DB_PASSWORD` | 仅指向获准主库，显式配置并核对 schema、实例 UUID、数据目录、UTC、事务隔离；不要沿用仓库的默认开发连接。隔离测试关闭 `REPLICA_ENABLED`、`REDIS_ENABLED` 等非必要依赖。 |
| `JWT_SECRET`、`JWT_REVOCATION_MODE` | JWT 用独立、至少 32 字节的随机签名材料。仓库开发默认 `SINGLE_INSTANCE_LOCAL`；D2 用 `DURABLE_DB_REQUIRED`，主库撤销异常失败关闭，不降级。目标部署需遵循生产撤销守卫。 |
| `FACE_AUTH_ENABLED`、`FACE_AUTH_SERVICE_AVAILABLE`、`FACE_AUTH_CONSENT_VERSION` | 前两项默认 `false`，只能在获准隔离环境显式设置。正式页面动态读取后端同意版本。保留候选阈值 `FACE_MATCH_THRESHOLD` 默认 `0.40`，不作为独立评估后的冻结结论。 |
| `FACE_TEMPLATE_KEY_VERSION`、`FACE_TEMPLATE_MASTER_KEY`、`FACE_TEMPLATE_PREVIOUS_KEYS` | 分开管理密钥标签与独立随机的 AES-256-GCM 材料（32 字节，标准 Base64 或 64 位 hex）；旧版本密钥按 `<旧版本>=<材料>` 逗号分隔注入，仅按批准流程用于读取。不能替换为个人既有密钥或与 JWT 共用。 |
| `FACE_RATE_LIMIT_KEY`、`FACE_INTERNAL_TOKEN` | 限频 HMAC 用独立随机 32 字节的标准 Base64；推理令牌另行生成，Java `FACE_INTERNAL_TOKEN` 与 Python `FACE_AUTH_INTERNAL_TOKEN` 须一致，只从受控进程配置或秘密存储注入，D2 SOP 要求 32～512 个可见 ASCII 字符。 |
| `FACE_INFERENCE_BASE_URL`、`FACE_INFERENCE_CONNECT_TIMEOUT_MS`、`FACE_INFERENCE_READ_TIMEOUT_MS` | 私有 HTTP(S) origin，不含路径、查询或凭证；默认连接 `1500 ms`、读取 `5000 ms`（含响应体）。JVM 在 `-jar` 前传 `-Djdk.httpclient.disableRetryConnect=true`，不开启全方法重试；客户端不跟随重定向，也不重放提交。 |
| `FACE_MODEL_BUNDLE_VERSION`、`FACE_PREPROCESS_VERSION`、`FACE_POLICY_VERSION` | 获准 D2 明确设置为 §1 的三个 R02 值，与 Python 的 `FACE_AUTH_MODEL_BUNDLE_VERSION`、`FACE_AUTH_PREPROCESS_VERSION`、`FACE_AUTH_POLICY_VERSION` 一致。正式属性文件的 `r04-candidate-*` 仍是默认占位。 |

**迁移与主库**：按审批准备基础 schema（系统账号、角色、权限、审计及既有迁移）后，按顺序应用 [V4_020 JWT 撤销](../../database/migrations/V4_020_jwt_revocation.sql)、[V4_021 统计索引](../../database/migrations/V4_021_floating_statistics_index.sql)、[V4_022 人脸表](../../database/migrations/V4_022_face_auth_core.sql)。不要在共享库试跑。V4_022 在同一连接显式传 `@r00_expected_schema`，检查外键和 InnoDB 基线；四表已经存在时先逐表核对才设置 `@r00_verified_existing=1`，脚本会清除此确认标记。维护账号与业务账号分开，D2 应用仅全局 `USAGE` 和目标 schema 的 `SELECT/INSERT/UPDATE/DELETE`，不授 DDL 或跨库权限。按 [隔离激活脚本](../../database/activate_jwt_revocation_checkpoint.sql)和审批流程初始化 `GLOBAL_JWT_CUTOFF` 为 `READY`，核验 `min_valid_iat_epoch_ms` 为正值且 `readiness_verified=1`，不得绕过或改为本地撤销。连接池每实例 `spring.datasource.hikari.maximum-pool-size >= 2 × 峰值并发 T2 + 其他主库流量余量`：T2 挂起仍持有连接，权威撤销再取一条；密码、过滤链、限频和审计都需余量。D2 实用 10，不视作目标拓扑容量承诺。

**启停与就绪**：先校验隔离主库及迁移；经批准才按 [P2-C 正式部署说明](../../../services/face-auth/deploy/p2-c/README.md)核验镜像 `sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d` 和四个 ONNX 加 manifest 的散列，运行既有只读模型、非 root、限额正式容器。D2 走批准的 Tailscale 私网，按 [SSH SOP](p2-d4-diagnostics-sop.md#walker-个人-windows-接入p2-ops1)核对 Ed25519 和 `StrictHostKeyChecking=yes`，仅 `127.0.0.1:18870 → 远端 127.0.0.1:8870`，无自动公网回退。先测正式 `/internal/v1/health` 无令牌 401、带令牌 200 `UP`，`/internal/v1/ready` 带令牌 200 `READY`；`/diag/v1/health` 为 404，防止误接诊断容器。正常交付构建可在仓库根用 Maven Wrapper 执行 `./mvnw.cmd -DskipTests package`；随后的正式 JVM 启动须从受控运行环境注入表中配置与私有客户端 JVM 参数。隔离联调仍按 [D2 SOP §3](p2-d2-real-integration-plan-and-sop.md#3-受控启动模板windows-powershell-517)启动隔离 Java，验 `/api/health` 的 `database=UP`、`revocationMode=DURABLE_DB_REQUIRED`、`revocationStoreStatus=DB_PRIMARY_UP`。停机先停接新写入并结算，在 Bridge/Java 退出后释放隧道，再按授权顺序还原容器和隔离库，确认监听与事务已结束。推理异常时关闭人脸能力，保留密码、本人查询和复验撤销；后两项需要主库，撤销还需独立限频密钥。

**内部请求**：Java 发送 `requestId/purpose/expectedAction`、三版本和有序 JPEG，用 `X-Face-Internal-Token` 鉴权，不传浏览器 JWT 或客户端姿态。响应 `modelVersion` 对应请求 `modelBundleVersion`；无效响应、连接异常或版本不合均失败关闭。私有端口及内部协议不得暴露给浏览器或公网；目标 Nginx HTTPS 尚未验收。

## 7. 验收证据索引

| 轮次 | 证据与边界 |
| --- | --- |
| R00～R06 | E0/E1：[R00](f0-construction-contract.md)、[R01](r01-cp10-cp11-evidence.md)、[R02](r02-cp12-cp13-evidence.md)、[R03](r03-cp20-cp22-evidence.md)、[R04](r04-cp23-cp24-evidence.md)、[R05](r05-cp30-cp32-evidence.md)、[R06](r06-cp33-cp34-evidence.md)。契约、代码、隔离测试和竞态/故障底账，不能把其中 H2 视为 MySQL。 |
| P1 | [MySQL 8.4 证据](p1-mysql84-e2-evidence.md)：E2 独立库，E3 同机双 JVM 与共享持久撤销；41 项真实 MySQL 集成测试通过，推理替身仍为合成。 |
| P2-C | [正式容器证据](p2-c-runtime-verification-evidence.md)：E2 锁版 CPU 容器、私有合同、合成拒绝、故障受控恢复与容器侧净核。 |
| P2-D.4／P2-F | [同帧校准](p2-d4-calibration-review.md)、[本人探索记录](p2-f-exploratory-self-test-review.md)、[B2 独立 PAD](p2-f-b2-passive-pad-self-test-review.md)：离线工作台和受限本人自测；D.4 本人左转六帧、右转未提交，P2-F 本人临时 1:1 不等于正式登录或独立活体验收。 |
| P2-OPS.2 | [启停 SOP](p2-d4-diagnostics-sop.md#walker-个人-windows-一键启停p2-ops2)、[专项回归](p2-d4-test-console-guide.md#41-p2-ops2-专项离线复核)：E0/E1 启停与恢复，初版另有隔离 Azure 无真人启停，不外推到后续版本。 |
| P2-F-R03 | [冻结规则/SOP](p2-d4-diagnostics-sop.md#p2-f-r03-冻结源码与启动规则)、[离线复核](p2-d4-test-console-guide.md#43-p2-f-r03-阶段一离线复核)：E0/E1，探索性姿态警告与门禁/身份结果解耦，严格模式保留。 |
| D1／D1-R01 | E1 `6402be9` / `9e6edbd`：[模块 D 指南](p2-d4-test-console-guide.md#5-模块-d隔离业务链路)、[Java 独立业务专项](../../../src/test/java/com/wjx871/population/faceauth/FaceP2D1BusinessFlowIntegrationTest.java)及 [Chrome 验证入口](../../../frontend/tools/p2-d4-diagnostics/verify_business_console.mjs)。D1 历史实测 Java 专项 7、既有认证/RBAC 333、Node 71、PowerShell 27 通过，Chrome 合成 14/14、5 项代理负例；R01 Java 专项 7、Node 79、PowerShell 27 通过，覆盖实例冒充和结果未确认恢复。 |
| D2-A | [离线准备](p2-d2-real-integration-plan-and-sop.md#1-d2-a-离线验收)：E0/E1，隔离守卫、版本证明、MySQL 恢复标记及运行模板；新增和回归 Java 135、Node 84，未连真实 MySQL 或 Azure。 |
| D2-B | [无真人样本串联](p2-d2-real-integration-plan-and-sop.md#5-d2-b-无真人样本串联记录)：E2 正式推理、MySQL 与 Java/Bridge 串联；几何合成帧被真实模型拒绝，断隧道失败关闭、原密码/JWT 路径正常；依赖有效模板的成功用例当轮未执行。 |
| D2-C | [本人业务闭环和终态净核](p2-d2-real-integration-plan-and-sop.md#6-d2-c-本人业务闭环)：E2/个人真人工程证据，14/14 是**业务步骤通过率**。观察到更新换版本、本人 1:1 登录、复验撤销后密文/nonce/tag 为 NULL、撤销后合法视觉输入到达后置 401、密码回退及持久撤销。不是模型识别准确率或活体指标。 |

D2-C 五次真人 Java→Python 私有 HTTP：P50 **1237 ms**，P95/最大 **2415 ms**，**0 次超时**；读取保持 **5000 ms**。这些数据来自单人少量试次，不作为负载或超时服务等级保证。D3 追加离线核验：既有 FaceMock 三个测试类共 48 项通过，0 失败、0 错误、0 跳过；另按 §4 的 Maven Wrapper 启动 M04，在临时回环端口实测公开挑战 HTTP/业务码 200、策略 6/500/8，测试结束释放监听。不新增实机或真人数据。

## 8. R07／R08 待办

- **R07 正式联调**：张蕊接入正式 Vue 和原用户 store，记录正式页面 M01～M14；补客户端资产准入，单独审批正式页面真人采集。部署并实测 Nginx HTTPS、同源 API、私有推理隔离，重复 multipart 帧保序、预算和非 JSON 413/502/504，确认既有上传不受影响。验证相机拒绝、功能关闭、密码回退、迟到响应及上传结果不明。
- **R08 系统联调与评测**：在目标拓扑验证双实例、跨实例挑战/限频/撤销及主库路由，并验证并发、连接池与故障隔离；核对全链路原图/特征不落盘、加密载荷的数据保留、binlog/备份、恢复和密钥退役边界。R08 可准备多主体独立识别与活体评测协议，样本与运行另行审批；评测及分母/失败留档按路线图 CP-50 正式复核，最终独立验收、清洁部署、个人交付和团队演示按 R09 条件收口。
