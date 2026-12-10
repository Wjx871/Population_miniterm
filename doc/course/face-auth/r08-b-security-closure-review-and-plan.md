# R08-B：安全验收离线复审与最小补验方案（CP-33 / CP-43 / CP-44）

> **阶段定位**：R08-B 离线证据复审与最小必要补验方案（**E0 静态复审与设计规划**）。
> **施工分支**：`personal/walker/face-auth/r08-b-security-closure`，直接派生自已冻结的 `personal/walker/face-auth/r08-a-dual-instance` @ `2cce9127cf3a15984f2c3fcb7a25b40778cf30ce`。
> **执行边界**：本轮**不启动 Azure、MySQL 或摄像头**，**不修改生产源码、模型、阈值、数据库迁移及冻结契约**，**不新增冗余测试工具代码**，不合并或删除任何分支，不修改已冻结的 D3 交付分支（`personal/walker/face-auth/p2-d3-backend-handoff` @ `5ef2a86c10c108f66a8319ff76c37f75d8b1c961`）。所有实机补验项均标为 `NOT_RUN / PENDING_WALKER_AUTHORIZATION`，待 walker 另行授权后按最小范围执行。

---

## 1. 基线与最新正式裁定同步

小 g 已完成 R08-A2（`personal/walker/face-auth/r08-a-dual-instance` @ `0cd81e1a565be41c8fde5f6bde995098026a6204`）远端独立复核，裁定 **R08-A2 `PASS`**、**R08-A 正式结项**，最终裁定已记录于 [R08-A 证据文档 §8](r08-a-dual-instance-evidence.md#8-小-g-最终裁定与-r08-a-结项冻结2026-12-10) 并随提交 `2cce9127cf3a15984f2c3fcb7a25b40778cf30ce` 冻结分支。

| 维度 | 最新正式状态（2026-12-10，本轮不自提任何其他 CP） |
| --- | --- |
| 新增正式裁定 | `CP-42`：`IN_PROGRESS` → **`PASS`**；`CP-34`：`BLOCKED` → **`PASS`**（认可 R06/P1/D2/R07/R08 组合证据，P1 已验证真实 MySQL 中有效模板遇推理故障保持不变及故障期间本人撤销清载荷，不要求重做真人登记）；`CP-44`：`NOT_STARTED` → **`IN_PROGRESS`** |
| 正式通过数 | **`15 / 28 PASS（53.6%）`** |
| `PASS`（15） | `CP-00` / `01` / `02` / `03`、`CP-10` / `13`、`CP-20` / `21` / `22` / `23` / `24`、`CP-30` / `31` / `34`、`CP-42` |
| `IN_PROGRESS`（3） | `CP-40`、`CP-43`、`CP-44` |
| `BLOCKED`（5） | `CP-04`、`CP-11`、`CP-12`、`CP-32`、`CP-33` |
| `NOT_STARTED`（5） | `CP-41`、`CP-50`、`CP-51`、`CP-52`、`CP-53` |
| Gate（G0–G5） | **`G2 = PASS`**；`G0 / G1 / G3 = BLOCKED`；`G4 / G5 = NOT_STARTED` |

本轮收口优先级：**`CP-33`（优先收口） → `CP-43`（后端证据收口） → `CP-44`（故障证据收口与两人演练清单） → 后续正式前端与团队联调待办**。

---

## 2. CP-33 优先收口：既有证据复审、精确缺口与最小补验方案

### 2.1 既有核心证据映射（不再重复开发或全量重测事务竞态内核）

对照路线图 v1.2 `F3-D / CP-33` 原始验收条件（签发线性化点与最终短事务协调、挑战消费独立于网络调用、可控同步屏障复现推理期间变更与两实例重复消费、统一视觉/服务错误路径与账号相关失败统一 `401`、等价计算与描述性时序评估、不声称消除所有侧信道），现有三层证据已覆盖绝大部分内核要求：

| 既有证据来源 | 证据等级 | 已覆盖的 CP-33 原条件 | 不重复施工的原因 |
| --- | --- | --- | --- |
| [R06 竞态、时序与故障隔离](r06-cp33-cp34-evidence.md) | E0/E1 | 20 项同步屏障竞态（推理期间撤销/更新/停用/角色停用/升管理员/登出/水位推进与三路并发）、T1 独立提交时主库活跃连接=0、4 槽连接池双并发 T2+权威读峰值=4 归零、真实双 OS JVM（H2 TCP）与八组账号防枚举描述性时序（MockMvc/H2，预热后 32 次/组，7 个拒绝组 `FAPI-07` P50 `13.053–15.091 ms` / P95 `15.842–20.558 ms`）。 | 事务内核、锁序和 20 项同步屏障逻辑已冻结且无变更。 |
| [P1 独立 MySQL 8.4 验证](p1-mysql84-e2-evidence.md) | E2/E3 | 真实 MySQL 8.4.8（InnoDB）41/41：20 项同步屏障竞态实库复跑、JDBC `prepare` 实证 `READ_COMMITTED` 与 `sys_user FOR UPDATE → sys_role FOR SHARE → face_template FOR UPDATE` 真实加锁顺序、双独立 OS JVM 跨节点同挑战 `200/409`、推理期间跨节点撤销拦截、跨节点共享限频 `429 / Retry-After: 60` 与 `utf8mb4_unicode_ci` 大小写别名拦截。 | 真实 InnoDB 事务隔离、锁序与跨进程竞态内核已完成 41/41 实库验证。 |
| [R08-A2 双实例实机验收](r08-a-dual-instance-evidence.md#7-r08-a2-实机验收2026-12-10e2-pass) | E2 | 专库 `face_d2_app_r08` 阶段 A 双 OS JVM 12 项一致性矩阵（含 A/B 跨节点更新、撤销、停用账号/角色、共享限频与只读观测）；阶段 B 目标 Linux Nginx `1.30.8`（方案 A 原生 UDS）→ 双 Java → 真库 → Azure 正式 Python 无脸 `422 NO_FACE`、重放 `409`、断隧道 `503` 与主备 `502` 不重放。 | 双实例跨节点一致性已获小 g 裁定 `CP-42 PASS`。 |

### 2.2 生产源码静态复核与精确缺口定位

复核冻结生产源码 [`FaceLoginChallengeService.java`](../../../src/main/java/com/wjx871/population/faceauth/FaceLoginChallengeService.java)、[`FaceLoginService.java`](../../../src/main/java/com/wjx871/population/faceauth/FaceLoginService.java)、[`FaceLoginTxService.java`](../../../src/main/java/com/wjx871/population/faceauth/FaceLoginTxService.java) 及 [`FaceRateLimitService.java`](../../../src/main/java/com/wjx871/population/faceauth/ratelimit/FaceRateLimitService.java) 确认以下精确运行机制：

1. **执行顺序与前置/后置分界**：
   - `FAPI-06`（`FaceLoginChallengeService.issue`）：校验可用性 → 共享主库限频（`LOGIN_CHALLENGE_IP=30/60s`、`LOGIN_CHALLENGE_USER=10/60s`）→ 查询当前快照（未知/未登记/停用/受限统一将绑定置空）→ 经共同签发器落库 `face_challenge` 并返回一致结构、随机动作（`TURN_LEFT`/`TURN_RIGHT`）与 TTL。
   - `FAPI-07`（`FaceLoginService.login`）：纯内存有界 multipart 解析 → 校验可用性 → 共享主库限频（`LOGIN_ATTEMPT_IP=20/60s`、`LOGIN_ATTEMPT_USER=5/60s`）→ **T1 独立短事务**原子消费挑战并释放连接/锁 → **无事务私有 HTTP 推理** → **T2 独立短事务**（`FaceLoginTxService.finish`，按 `sys_user → sys_role → ACTIVE face_template` 加锁后判定 `eligible`；非 `eligible` 时调用 `crypto.decryptDummy()` 执行同算法 AES-256-GCM 解密 + 128 维余弦比较，不保留分数，统一抛 `401 FACE_AUTH_FAILED`）。
2. **单跳代理下 IP 限频事实**：`FaceLoginChallengeService.remoteAddress()` 严格使用 Servlet `request.getRemoteAddr()`，绝不信任客户端 `X-Forwarded-For` / `Forwarded`。在目标 Linux Nginx → 方案 A UDS → 本地 Java 单跳回环拓扑中，所有经代理进入的公开请求共享回环 `127.0.0.1` 的 IP 限频桶（`LOGIN_CHALLENGE_IP=30/60s`、`LOGIN_ATTEMPT_IP=20/60s`），而用户维度按规范化用户名分别计数（`LOGIN_CHALLENGE_USER=10/60s`、`LOGIN_ATTEMPT_USER=5/60s`）。
3. **CP-33 当前精确缺口（共 3 项，均不含事务内核重写）**：
   - **缺口 33-G1（目标 Linux HTTPS 入口下的多账号状态统一视觉/服务失败对照）**：R08-A2 阶段 B 仅针对单一普通未登记合成账号与管理员 `403` 验证了正式推理链路，尚未在目标 Linux HTTPS 入口下，使用**同一份合法程序合成无脸输入**对预置不同账号状态（未知、未登记、已撤销、账号停用、角色停用、管理员）系统核对 `FAPI-06/07` 的 HTTP 状态、业务码、响应 JSON 结构、挑战消费 `CONSUMED`、重放 `409` 及共享限频行为（含统一服务故障 `503` 对照）。
   - **缺口 33-G2（目标 Linux HTTPS + 真实 MySQL 下的后置账号相关失败描述性评估）**：R06 的八组防枚举描述性时序仅在单机 `MockMvc + H2` 下执行，尚未在**目标 Linux HTTPS 代理 + 独立 MySQL 8.4.8** 组合链路上，复用受控合成推理替身评估后置 `401 FACE_AUTH_FAILED` 的 7 组失败路径（未知、未登记、已撤销、账号停用、角色停用、管理员遗留模板、已登记不匹配）与正向匹配对照组的响应一致性及描述性时序分布。
   - **缺口 33-G3（真实模型前置拒绝 vs 合成替身后置裁决的双轨口径固化）**：需在同一份 R08-B 实测报告中严格分栏呈现“真实模型视觉提前拒绝（不进 T2）”与“合成替身后置身份裁决（进入 T2 锁/解密/哑解密）”，明确样本数 `n`、P50/P95/max、组间差异及不可宣称消除所有侧信道的边界声明。

### 2.3 CP-33 最小必要补验方案（R08-B1，实机待授权）

**总体原则**：不新建大型平台或重写已有驱动，**直接复用** R08-A 已验收的 `face_d2_app_r08` 隔离专库（独立全新合成测试账号前缀，绝不触碰 `face_d2_app` 或真实业务库）、`IsolatedMySqlBusinessHarnessMain`、固定 Linux Nginx 镜像（`nginx@sha256:0616b208...`）与方案 A 原生 UDS 隧道，仅按最小范围补齐以下两条严格分离的子轨道：

| 子轨道 | 上游推理 | 目标拓扑与输入 | 预置隔离合成账号组 | 核验断言与采样设计（遵守正常限频，绝不绕过） | 证据等级与严格限制 |
| --- | --- | --- | --- | --- | --- |
| **33-A：真实模型视觉提前拒绝与服务失败统一对照** | **Azure 正式 `yixun-face-auth-p2-c`**（`127.0.0.1:18870→8870`，零修改） | Node 严格 HTTPS → Azure Linux Nginx `1.30.8`（方案 A UDS）→ 隔离 Java Harness → MySQL `face_d2_app_r08` → 正式 Python；输入为完全相同的 3 帧 `320×240` 程序合成无脸 JPEG。 | 6 组隔离合成状态：`UNKNOWN`（不存在用户名）、`NOT_ENROLLED`、`REVOKED`（由 33-B 合规流程经 `FAPI-05` 撤销清载荷后移交或先置合规空载荷 `REVOKED` 记录，**严禁直写假有效模板**）、`USER_DISABLED`、`ROLE_DISABLED`、`SYSTEM_ADMIN`。 | ① 视觉失败对照：交错轮转每组 `n=3`（共 18 次 `FAPI-06/07`，控制在单 60 s 窗口 `LOGIN_ATTEMPT_IP=20` 与 `LOGIN_ATTEMPT_USER=5` 限额内，绝不清限频表），核对每组 `FAPI-06` 均为 `200` 且返回同构字段/TTL/策略，`FAPI-07` 均为 `422 NO_FACE`、相同响应键集合、挑战 `CONSUMED`、重放旧挑战 `409 CHALLENGE_INVALID`；② 服务失败对照：受控断隧道或停正式容器后，对 `UNKNOWN`、`NOT_ENROLLED`、`USER_DISABLED` 各发 1 次，核对统一返回 `503 FACE_SERVICE_UNAVAILABLE` 且挑战已 `CONSUMED`；③ 正常限频对照：待窗口恢复后，对 `UNKNOWN` 与 `NOT_ENROLLED` 分别自然提交第 6 次触发 `LOGIN_ATTEMPT_USER`（`5/60s`）的 `429 RATE_LIMITED + Retry-After`，并核对被限频挑战仍保持 `ISSUED`，证明限频不依赖账号存在性。 | **E2（真实模型视觉提前拒绝）**。明确注明：合法无脸合成帧在视觉阶段即由正式 YuNet 拒绝，不进入 T2 账号分支；本子轨道证明的是**视觉/服务前置失败路径与限频的跨状态统一性**，不代表 T2 后置匹配或真人识别结果。 |
| **33-B：受控合成推理替身后置账号相关失败描述性评估** | **本地回环受控合成推理替身**（与正式模型端口严格分离，返回固定合规 `PASS` + 确定性 128 维单位向量） | 同一 Azure Linux Nginx `1.30.8`（方案 A UDS）→ 隔离 Java Harness → MySQL `face_d2_app_r08`（独立 `r08b_sim_*` 合成夹具账号，跑完核实清除全部合成测试模板并留证）→ 回环合成推理替身。 | 完整对齐 R06 8 组：`ACTIVE_MATCH`（单独统计的正向对照组，不混入拒绝组）、`ACTIVE_MISMATCH`、`UNKNOWN`、`NOT_ENROLLED`、`REVOKED`（经正常合成 `FAPI-03 + FAPI-05` 闭环产生）、`USER_DISABLED`、`ROLE_DISABLED`、`SYSTEM_ADMIN_LEGACY`（仅在独立合成夹具生命周期内构造并在结束后清除）。 | ① 预热 1 轮（8 次，计入首个限频窗口后自然等待 60 s 冷却释放）；② 正式采样按固定旋转交错顺序跨自然窗口执行（每窗口不超过 `LOGIN_ATTEMPT_IP=20` 与单账号 `LOGIN_ATTEMPT_USER=5`，例如每轮 8 组各 2 次 = 16 次/窗口，共 5 个自然窗口得每组 **`n=10`**，全过程零修改限频阈值、零清表、零绕过）；③ 核对 7 个后置拒绝组 100% 返回一致的 HTTP `401` + `code=401` + `data.errorCode="FACE_AUTH_FAILED"` + 相同响应结构、挑战 `CONSUMED`、公开失败审计 `user_id=NULL`、零敏感字段；④ 输出各组 `FAPI-06` / `FAPI-07` 的 `n`、min、P50、P95、max（nearest-rank，ms）、客户端/Nginx/Java 三层耗时、7 个拒绝组间最大 P50 差值与 P95 跨度、以及随机动作分布计数。 | **E1/E2 组合（真实 MySQL + 目标 Linux HTTPS + 合成推理替身）**。明确注明：推理环节为受控替身，仅反映真实 MySQL 锁/查询 + `decryptDummy()` + 目标 Linux Nginx 链路上的后置响应一致性与描述性时序；**不设人为耗时通过阈值**，不声称消除所有侧信道（索引命中、行锁、页缓存、JIT/GC、SSH/网络抖动均可能保留差异），不向正式 Python 模型植入人工同步屏障。 |

**绝对禁令清单（CP-33 补验铁律）**：
- 严禁使用真实用户库、真实人口数据或 `face_d2_app` 历史数据；
- 严禁对任何真实账号发起枚举探测；
- 严禁通过改大 `Scope` 常量、重启清内存或删 `face_rate_limit` 行的方式绕过正常限频；
- 严禁为抹平组间时序差异而修改冻结认证算法、模型、阈值或向正式 Python 推理内部植入人工同步屏障。

---

## 3. CP-43 后端证据收口：完整数据流、保留路径与精确缺口

对照路线图 v1.2 `F4-D / CP-43` 原验收条件与 [样本治理与不落盘基线 §5](p2-b-sample-governance-plan.md#5-原图与明文特征默认不落盘控制证据与例外)，以下对后端 10 条核心数据流与保留路径逐一给出源码/配置实证、允许持久化定性、既有证据映射与精确剩余缺口。

> **持久化边界总纲（必须严格区分）**：
> - **允许合法持久化**：隔离 MySQL `face_template` 中经 AES-256-GCM 加密的模板密文（512 B）、随机 `aes_nonce`（12 B）、认证标签 `aes_tag`（16 B）及必要的非生物版本/状态/时间戳元数据（撤销后立即将密文/nonce/tag 清为 `NULL` 并受 `ck_face_template_payload` 约束）；脱敏后的 `operation_log` 审计事件；经批准的脱敏测试回执与合规凭证。
> - **严禁持久化**：原始人脸图像/帧字节、视频流、裁剪图、以及 128 维明文特征向量（仅允许在有界请求内存处理并在请求/异常/超时/取消后解除引用或显式覆零）。
> - **范围归属**：浏览器侧对象（`MediaStream` / `Canvas` / `Blob` / `ObjectURL` / Pinia / `localStorage` / `sessionStorage` / `IndexedDB` / `Cache API` / Service Worker / 下载目录）与正式 Vue 页面明确归属 **R07 联合验收（`CP-41` + `CP-43` 前端侧）**，本节仅收口后端链路，不以模块 D 隔离工具冒充正式前端验收。

| # | 数据流 / 保留路径 | 源码与配置静态实证 | 持久化定性 | 既有实测证据 | 当前状态与精确缺口 |
| --- | --- | --- | --- | --- | --- |
| 1 | **Java 内存 multipart** | [`FaceMultipartConfiguration.java:15-27`](../../../src/main/java/com/wjx871/population/faceauth/ingress/FaceMultipartConfiguration.java#L15-L27) 将 3 条人脸上传 POST 排除出 `StandardServletMultipartResolver`；[`FaceMultipartFilter.java:21-64`](../../../src/main/java/com/wjx871/population/faceauth/ingress/FaceMultipartFilter.java#L21-L64) 拦截 `getParameter*`/`getParts`/`getPart` 阻断隐式 Servlet spool；[`FaceMultipartValidator.java:31-135`](../../../src/main/java/com/wjx871/population/faceauth/ingress/FaceMultipartValidator.java#L31-L135) 用 `readNBytes(maxRequestBytes + 1)` 纯内存有界解析（总限 3 MiB、单帧 200 KiB、3–8 帧）；[`FaceLifecycleService.java:67`](../../../src/main/java/com/wjx871/population/faceauth/FaceLifecycleService.java#L67) 与 [`FaceLoginService.java:61`](../../../src/main/java/com/wjx871/population/faceauth/FaceLoginService.java#L61) 在 `finally` 中 `Arrays.fill(embedding, 0.0f)`（诚实标注 JVM/GC 不承诺物理内存瞬时擦除）。 | 严禁落盘 | R07-A1/A2、R08-A2 在 `0B` 阈值专用 Servlet 目录观测人脸路径 `spills=0`（A1 普通 4 MiB 材料阳性对照 `spills=4`）。 | **后端基本收口（E2）**；剩余仅目标链路超时/取消时的同轮复测与未来 Linux Java 容器运行复核。 |
| 2 | **Python multipart 与内存解码** | [`services/face-auth/app/multipart_parser.py:73-204`](../../../services/face-auth/app/multipart_parser.py#L73-L204) 直接使用 `python_multipart.MultipartParser` 回调与有界 `bytearray`，不创建 `UploadFile` / `SpooledTemporaryFile`，并通过 `_QUIET_LOGGER` 静默解析诊断；[`services/face-auth/app/image_io.py:14-91`](../../../services/face-auth/app/image_io.py#L14-L91) 先纯字节 SOF 校验 640×480 再以 `cv2.imdecode(np.frombuffer(...), IMREAD_COLOR \| IMREAD_IGNORE_ORIENTATION)` 内存解码，无 `imwrite`/磁盘 IO。 | 严禁落盘 | R01/R02 单测；P2-C、P2-C.1（含空闲/在途 `SIGKILL`）、R07-A2、R08-A2 均实证正式容器 `/tmp=0`、`docker diff=0`。 | **后端已收口（E2）**；仅缺正式模型成功返回 128 维向量时的同轮 `inotify`/容器净核（待未来真人线）。 |
| 3 | **OpenCV / ORT 处理** | [`services/face-auth/app/assets.py:50-76`](../../../services/face-auth/app/assets.py#L50-L76) 通过 `path.read_bytes()` 从内存字节创建 `ort.InferenceSession(..., providers=["CPUExecutionProvider"])`、`log_severity_level=4` 并封锁外部张量目录解析；[`app/main.py:45-48`](../../../services/face-auth/app/main.py#L45-L48) 关闭 OpenCV 日志（`setLogLevel(0)`）；[`vision_r01.py`](../../../services/face-auth/app/vision_r01.py) 与 [`pad_r02.py`](../../../services/face-auth/app/pad_r02.py) 全程基于 NumPy `ndarray` 在内存中运行 YuNet / SFace / MiniFASNet V1SE & V2。 | 严禁落盘 | P2-C 单模型微基准、60 s 持续负载（479 次）、超时/断连槽位回收及 P2-C.1 强杀均观测 `/tmp=0`、`docker diff=0`。 | **后端已收口（E2）**；诚实标注：超时/断连后原生线程须待当前推理退出才释放内存和信号量槽位，不承诺瞬时中断原生算子。 |
| 4 | **Linux Nginx 临时目录** | 三份 Linux 模板（含 [`face-auth-https-linux-r08-dual-isolated.conf.template`](../../../config/nginx/face-auth-https-linux-r08-dual-isolated.conf.template)）对三条人脸 POST 严格配置 `proxy_request_buffering off`、`proxy_buffering off`、`proxy_http_version 1.1`、`client_body_in_file_only off`、`client_max_body_size 3m`、`client_body_buffer_size 3m`，五处临时路径全部指入有界 16 MiB `tmpfs`（`0700 noexec,nosuid,nodev`）。 | 严禁落盘（人脸路径）；普通材料单列有界 tmpfs | R07-A3.2 阳性对照 `buffer-control` 捕获 31/61 次 `inotify` 证明探针有效，正式人脸阶段及 R08-A2 三阶段全为 `fileEvents=0 / peakFiles=0 / finalFiles=0 / maxUsedBytes=0`。 | **后端已收口（E2）**；待 R08-B 实机中同步验证超时/取消与多账号对照下的 `inotify=0`。 |
| 5 | **容器可写层与 tmpfs** | Python [`docker-compose.yml:6-25`](../../../services/face-auth/deploy/p2-c/docker-compose.yml#L6-L25) 与 R07-A3/R08-A2 Nginx 容器均采用非 root、`read_only: true`、`cap_drop: [ALL]`、`no-new-privileges:true`、只读模型/配置挂载、有界 `tmpfs` 与 `memory.swap.max=0`。 | 严禁运行期写入可写层 | R07-A3.2 实测 `/`、`/tmp`、`/etc/nginx`、`/var/cache/nginx` 写探针均 `EROFS`；R07-A3.2 与 R08-A2 均证 `runtimeWritableLayerDelta == 0`（精确区分 Docker 29 静态挂载占位项）；Python 容器 `docker diff=0`。 | **Nginx 与 Python 已收口（E2）**；**精确缺口**：Java 后端当前运行于 Windows 隔离进程，尚未在目标 Linux 容器（[`backend.Dockerfile`](../../../config/docker/backend.Dockerfile)）下做只读根/可写层实测（当前容器定义仍挂载 `/app/logs` 等常规卷，未来若采用容器化部署须同步评估并实测）。 |
| 6 | **日志与异常转储** | 日志：[`application.properties:182`](../../../src/main/resources/application.properties#L182) `logging.level.com.wjx871.population.faceauth=INFO`、[`FaceAuthExceptionHandler.java:50-54`](../../../src/main/java/com/wjx871/population/faceauth/FaceAuthExceptionHandler.java#L50-L54) 仅记异常类名、[`FaceAuthAuditService.java:53-60`](../../../src/main/java/com/wjx871/population/faceauth/FaceAuthAuditService.java#L53-L60) 零载荷白名单；Python [`Dockerfile.runtime:41`](../../../services/face-auth/deploy/p2-c/Dockerfile.runtime#L41) `--no-access-log`；Nginx 仅 8 字段 schema + `emerg` + Docker `json-file` 限额轮转。 | 仅允许脱敏结构化事件，严禁原图/向量/凭据/堆栈体与转储 | R06、P1、P2-C/C.1、R07-A1/A2/A3、R08-A2 全部日志敏感扫描 `0` 命中。 | **日志已收口（E2）**；**精确缺口（异常转储）**：尚未在目标 Azure Linux 宿主与容器内只读核验 `/proc/sys/kernel/core_pattern`、容器 `ulimit -c`、`systemd-coredump`/`apport` 禁用状态，以及 Java 启动参数显式禁用 `-XX:-HeapDumpOnOutOfMemoryError`（归入 R08-B 最小只读核查项，零侵入）。 |
| 7 | **宿主机 Swap** | Azure 隔离主机 `yixun-face-auth` 配置无交换分区，容器 `mem_limit == memswap_limit`。 | 严禁将人脸内存页换出至未受控磁盘 | P2-C、R07-A3.2、R08-A2 经 `free -b` / `swapon --show` / `/proc/meminfo` 与 cgroup v2 交叉证实 Azure 宿主 `SwapTotal = 0 B`、全容器 `memory.swap.max/current = 0`。 | **Azure 宿主已收口（E2）**；**精确缺口/边界**：当前双 Java 与独立 MySQL 8.4.8 运行于开发用 Windows 11 宿主（存在系统页面文件），不构成 Java/MySQL 层面的无 Swap 证明，必须如实标注；若未来迁至目标 Linux 宿主运行 Java/MySQL 须同步复核 `SwapTotal=0`。 |
| 8 | **MySQL binlog 与备份** | [`V4_022_face_auth_core.sql`](../../database/migrations/V4_022_face_auth_core.sql) 以 `ck_face_template_payload` 强约束 `REVOKED` 必须清空密文/nonce/tag 为 `NULL`；隔离实例 `13328`/`13308` 启动参数均带 `--skip-log-bin`；但团队实验室模板 [`compose.mysql.yaml:5,23`](../../../config/docker/compose.mysql.yaml#L5-L23) 默认启用 `--log-bin=mysql-bin --binlog-format=ROW`。 | 仅合法保存 AES-GCM 密文与元数据；明文向量/原图禁止入库 | P1、D2-C、R07-A2、R08-A2 已实查隔离实例 `log_bin=OFF / general_log=OFF / slow_query_log=OFF`，且撤销后密文/nonce/tag 确为 `NULL`。 | **隔离实例已核实，但目标部署运维基线尚有缺口**：① 若团队/目标库启用 `ROW` binlog 或定时备份，撤销置 `NULL` 不等于历史 binlog/备份即时擦除；② 需固化 `binlog_expire_logs_seconds`、备份加密与权限隔离、以及**恢复前先关人脸开关并重放撤销事件**的运维规程；**本轮严禁擅自删除任何历史数据、备份或 binlog**。 |
| 9 | **模板加密及密钥退役** | [`FaceTemplateCryptoService.java:38-221`](../../../src/main/java/com/wjx871/population/faceauth/crypto/FaceTemplateCryptoService.java#L38-L221) 实现 AES-256-GCM（32 B 密钥、96-bit `SecureRandom` 新 nonce、128-bit 独立 tag、v1 长度前缀 AAD 绑定 7 字段），支持主密钥写入与 `FACE_TEMPLATE_PREVIOUS_KEYS` 旧版本双读，`finally` 清零明文字节缓冲，密钥异常仅关闭人脸路径。 | 密文合法落库；密钥仅由受控环境/秘密存储注入，严禁入仓或入日志 | R03 单测与 P1 MySQL 8.4 已实测密钥轮换双读与 AAD/密文篡改拒接。 | **算法与轮换双读已收口（E2）**；**精确缺口（密钥退役闭环）**：当前尚无自动化的批量重加密作业与退役核查实录。最小收口方式为在 R08-B 固化书面密钥退役 SOP（① 引入新 `key_version` 写入、旧钥进 `PREVIOUS`；② 离线/停写窗口或用户更新完成活跃模板重加密并核对 `SELECT COUNT(*) FROM face_template WHERE status='ACTIVE' AND key_version='<old>'` 归零；③ 待关联备份/binlog 窗口期满后从运行配置移除旧钥并确认历史旧密文不可解密/失败关闭；**严禁擅自删除既有密钥文件**）。 |
| 10 | **授权测试材料保留** | 治理规范冻结于 [`p2-b-sample-governance-plan.md`](p2-b-sample-governance-plan.md)（§3/§5/§6）；所有仓外回执（`D:\tmp\yixun-r07-nginx\`、`D:\tmp\yixun-r08-a2\`、Azure `/opt/yixun/face-auth/evidence/p2-{b2,c,c1}/`）仅存脱敏 JSON/CSV 统计。 | 默认零原图/零视频留存；授权例外须独立台账与到期双人销毁 | D2-C 本人单人测试结束后已核实 `face_d2_app` 撤销清载荷且无原图落盘；全历史回执敏感扫描均 `0` 命中。 | **个人隔离阶段已合规，历史证据原样保留**；多主体志愿者授权测试材料保留与销毁验收随 `CP-04/11/12/50` 单独审批推进，本轮不删除任何历史回执或数据目录。 |

**CP-43 后端最小补验项（归入 R08-B 实机阶段，零工具扩张）**：
1. 在 Azure 宿主与容器执行只读转储核查：记录 `/proc/sys/kernel/core_pattern`、容器 `ulimit -c`、`systemd-coredump`/`apport` 状态，并在本机隔离 Java 启动参数确认禁用 `-XX:-HeapDumpOnOutOfMemoryError`（归档于 R08-B 脱敏回执）；
2. 在 R08-B 的 `CP-33` 与 `CP-44` 实机补验期间，同步复用既有 `inotify`、`docker diff`、Servlet `spills=0` 与日志敏感扫描，覆盖**客户端中途取消**与**请求读取超时**两种异常场景下的零落盘实证；
3. 固化并核对密钥退役核验表与 MySQL binlog/备份恢复重放撤销 SOP（书面 E0 交付，不删任何既有文件）。
4. **明确不提前宣称 `CP-43 PASS`**：待上述后端补验完成并结合 **R07 张蕊正式 Vue 页面浏览器侧不落盘验收** 后，再统一提交小 g 裁定 `CP-43`。

---

## 4. CP-44 故障证据收口：原条件映射、目标缺口与两人演练操作清单

### 4.1 既有故障证据 → CP-44 原条件逐项映射

小 g 已于 2026-12-10 裁定 `CP-44` 由 `NOT_STARTED` 转为 **`IN_PROGRESS`**。下表逐项核对路线图 v1.2 `F4-E / CP-44` 原始条件，避免重复执行已充分验证的故障项：

| CP-44 原始验收条件 | 既有实证覆盖情况 | 是否需在 R08-B 补验 | 精确剩余缺口 |
| --- | --- | --- | --- |
| **1. 停推理容器与恢复** | P2-C.1 在 Azure 实测临时正式容器空闲/在途 `SIGKILL` 失败关闭与人工 `docker start` 恢复（仅直连容器，未串 Nginx/Java）；D2-B/R07-A2/R08-A2 仅断开 SSH 隧道（未真实停 `yixun-face-auth-p2-c`）。 | **是（最小补验 44-1）** | 缺**保持 SSH 隧道畅通前提下，经目标 Linux HTTPS 代理 → Java → 真库端到端观测正式推理容器受控 `docker stop`（503 + 密码/状态/撤销独立）与人工 `docker start` 恢复正常**（严禁关停 Azure VM）。 |
| **2. 网络中断（断隧道 / 主备节点宕机）** | D2-B、R07-A2、R08-A2 实测断 SSH 隧道 `503 FACE_SERVICE_UNAVAILABLE`、挑战 `CONSUMED`、密码/状态/幂等撤销/登出独立与隧道恢复；R08-A2 实测主 Java 节点停机后 `GET`/`HEAD` 自动切备、`POST` 返回 `502` 不重放且存活节点持久登出可用。 | **否（后端已充分覆盖）** | 仅剩前端 UI 断网提示在 R07 联合演练复核。 |
| **3. 功能关闭状态与密码回退** | R03/R06/P1（E1/E2 直连 Java）已实测 `face.auth.enabled=false` 时人脸路由 `503`、推理零调用、密码/状态/撤销正常；但尚未经**目标 Linux HTTPS 代理**实测功能关闭态。 | **是（最小补验 44-2）** | 缺经目标 Linux HTTPS 代理实测 `FACE_AUTH_ENABLED=false`（或 `FACE_AUTH_SERVICE_AVAILABLE=false`）时：`FAPI-01` `200`（`faceServiceAvailable=false`）、`FAPI-02/03/04/06/07` 均 `503` 且私有推理零调用、原密码登录/`/api/auth/me`/RBAC/本人撤销 `FAPI-05`/登出全通。 |
| **4. 请求超时与用户取消** | P2-C（低 CPU 限额单容器超时与上传断连）、R07-A1/A3.2（Nginx 代理 504 与合成上游取消传播）已分段验证；但**尚未在目标 Linux HTTPS → Java → 独立 MySQL 链路上端到端实测 Java `5000 ms` 读取超时（受控慢替身）及客户端主动取消后的状态核对与零落盘**。 | **是（最小补验 44-3）** | 补验受控慢替身触发 Java `5000 ms` 读取超时（不改 `5000 ms` 生产配置）返回 `503` + 挑战已 `CONSUMED` 不重放；补验客户端中途取消上传时 Nginx/Java 零临时文件且结果不明走状态核对，绝不自动重试。 |
| **5. 非 JSON 代理错误与限频** | R07-A1/A2/A3.2、R08-A2 已实测非 JSON HTML `413/502/504`；P1 与 R08-A2 阶段 A 已实测双 JVM 跨节点 `429 + Retry-After: 60` 且不消费挑战；33-A 将在目标 Linux HTTPS 下补充自然触发 `429`。 | **随 33-A 顺带覆盖** | 前端 UI 对非 JSON 错误与 `Retry-After` 的友好展示归 R07 联合演练。 |
| **6. 不假报成功、不自动重发一次性认证、结果不明后状态核对** | D1-R01、D2-B、R07-A2、R08-A2 已多次实战验证 `UNKNOWN → 签名 FINISHED / 停机零事务核验 → 查本人状态与库事实 → RECONCILED`（含 R08-A2 两次真实 SOP 恢复实录），绝不自动重放挑战。 | **固化 SOP（不重复造轮子）** | 在 44-3 超时/取消补验中复用既有恢复闸门，并把操作规范交接给正式前端演练。 |
| **7. 原密码、已登记状态与撤销独立及现有核心业务回归** | R06/P1 已通过 91 项认证/RBAC/撤销 + 65 项核心业务回归；P1 已证真实 MySQL 有效模板遇推理故障不变且可本人撤销（获小 g `CP-34 PASS` 认可）；R08-A2 已证故障期间密码/状态/幂等撤销/登出与 RBAC 正常。 | **否（后端已充分覆盖）** | 仅在 44-1/44-2 实测期间顺带复查密码与 `/api/persons` / `/api/approvals/pending`。 |
| **8. 与知识库组协调共用路由/端口/迁移、不改对方模块** | 全程零修改 `ai-service/`、`services/ocr/` 及其他组迁移；`V4_022` 编号无冲突；隔离端口与生产入口分离。 | **静态核对记录** | 团队总集成合入前与王家兴/知识库组做一次路由与端口最终核对即可。 |
| **9. 两人团队联合演练（登记 → 登录 → 登出 → 更新 / 撤销 + 故障回退）** | **尚未执行**（待张蕊正式 Vue 页面就绪及另行授权）。 | **待另行授权（`NOT_RUN`）** | 必须由两名团队成员在正式前端 + 目标 HTTPS 隔离环境完成实操并留脱敏记录；**未完成前不得宣称 `CP-44 PASS`**。 |

### 4.2 两人团队联合演练操作清单（待正式前端就绪与另行授权后执行）

> **当前状态**：`NOT_RUN / PENDING_FRONTEND_AND_AUTHORIZATION`。本清单用于 R07-B/R08 后续两人联合演练，**严禁由 Agent 代点摄像头或单人冒充两人演练**。

1. **角色与授权前置**：
   - **成员 A（张锦源 / walker，后端与隔离运维）**：负责启动并核验隔离 MySQL 8.4、双/单 Java 实例（`DURABLE_DB_REQUIRED`、固定版本）、目标 Linux Nginx HTTPS 入口、Azure 正式 `yixun-face-auth-p2-c`（严禁自动启停 VM）与受控故障注入及清场。
   - **成员 B（张蕊，正式 Vue 前端操作者）**：负责运行正式 Vue 页面（遵循冻结接口 v1.0 与 [后端交付指南](p2-d-backend-handoff.md)），执行真实界面交互、结果核对与脱敏录屏/截图留证（仅限获书面授权的测试主体，严禁展示明文密码/JWT/挑战原值/生物向量）。
   - **前置检查**：核实隔离库恢复标记均为 `RECONCILED`、资产/镜像 SHA-256 一致、测试账号为独立隔离合成账号、客户端引导资产已完成课程分发准入确认。
2. **演练主线 A：正常全生命周期闭环**：
   - 步骤 1：成员 B 在正式 Vue 页面使用隔离账号完成**原密码登录**，核对 `/api/auth/me` 与首页权限；
   - 步骤 2：进入人脸设置页（`FAPI-01` 确认 `NOT_ENROLLED`、`canEnroll=true`）→ 阅读并勾选同意 → 密码复验（`FAPI-02`）→ 手动采集并预览确认 → 提交登记（`FAPI-03`）→ 核对状态转为 `ACTIVE` 与 `templateVersion`；
   - 步骤 3：正常登出（`/api/auth/logout`）→ 在登录页选择人脸登录 → `FAPI-06` 获取随机动作挑战 → 实时引导采集 → `FAPI-07` 登录成功 → 核对与密码登录一致的 `LoginVO` / RBAC 路由 / `/api/auth/me`；
   - 步骤 4：核验**更新模板**（`FAPI-02 UPDATE` → `FAPI-04 POST`）：`templateVersion` 变更且 `enrolledAt` 保持不变；
   - 步骤 5：正常**登出** → 核验旧 JWT 立即被拒（`401`），且模板仍保持 `ACTIVE`；
   - 步骤 6：再次登录 → 执行**本人密码复验撤销**（`FAPI-05`）→ 核对状态转为 `REVOKED`、当前会话不退出、随后人脸登录返回统一 `401 FACE_AUTH_FAILED`；成员 A 只读核实 MySQL 密文/nonce/tag 为 `NULL`。
3. **演练主线 B：受控故障注入、密码回退与结果不明恢复**：
   - **场景 B1（停推理容器）**：成员 A 执行 `docker stop yixun-face-auth-p2-c`（不关 VM）；成员 B 触发人脸操作观察友好 `503` 提示（无自动重放旧挑战），随即在同一页面切换**原密码登录**成功，核对 `FAPI-01` 状态查询与 `FAPI-05` 本人撤销均正常可用；随后成员 A 人工 `docker start` 恢复服务并核验就绪。
   - **场景 B2（关闭功能开关）**：成员 A 将测试实例切换为 `FACE_AUTH_ENABLED=false` 重启；成员 B 核对页面展示人脸暂不可用并默认可走原密码登录、业务权限与本人撤销不受阻断。
   - **场景 B3（取消与结果不明核对）**：成员 B 在采集/上传阶段测试主动取消（不提交、关闭摄像头 track 与预览对象）；成员 A/B 在受控超时或 `502/504` 下核对页面显示“结果未确认”、禁用重放、引导刷新 `FAPI-01` 核对真实状态并回退密码。
   - **场景 B4（限频与越权）**：验证连续失败触达 `429` 时界面读取 `Retry-After` 提示等待且不自动重试；验证公开 `401 FACE_AUTH_FAILED` 不清已有密码会话。
4. **演练收尾与归档**：
   - 核对所有测试模板已撤销（载荷全 `NULL`）、无原图/向量/JWT/口令进入截图、录屏或日志；
   - 成员 A 复核 Nginx `inotify`/Python `/tmp` & `docker diff`/端口/进程清场，正式推理容器恢复 `exited`，独立 MySQL 优雅停机；
   - 双方签字确认脱敏演练记录与关联 commit SHA，并核对与知识库组共用路由/端口/迁移零冲突，方可提交小 g 评审 `CP-44`。

---

## 5. R08-B 最小实机补验总执行计划（待 walker 另行授权）

若 walker 批准后续开展 R08-B 实机补验（记作 **R08-B2**），按“**一次上机、严格隔离、零冗余工具**”原则合并执行，避免反复启停云端资源：

| 批次 | 对应 CP | 实机操作概要 | 预计范围与硬边界 |
| --- | --- | --- | --- |
| **步骤 0：只读预检与转储核查** | `CP-43` | 严格 Tailscale SSH 复核 Azure 宿主资源（`MemAvailable ≥ 2304 MiB`、`SwapTotal=0`）、只读采集 `core_pattern` / `ulimit -c` / `systemd-coredump` / `apport`；核验 `face_d2_app_r08` 与 `face_d2_app` 基线及全部恢复标记均为 `RECONCILED`。 | 零写入，发现异常立即停止。 |
| **步骤 1：子轨道 33-A + 44-1（正式模型线）** | `CP-33` / `CP-43` / `CP-44` | 启动 `yixun-face-auth-p2-c`、Linux Nginx `1.30.8`（方案 A UDS）与隔离 Java Harness（连 `face_d2_app_r08`）：完成 6 组账号无脸 `422 NO_FACE` 对照、自然触发 `429` 对照、受控 `docker stop` 停容器 `503` + 密码/状态/撤销回归 + `docker start` 恢复；同步采集 `inotify=0` / `runtimeWritableLayerDelta=0` / Servlet `spills=0` / Python `diff=0`。 | 严格遵守正常限频，绝不直写假有效模板，不关 Azure VM。 |
| **步骤 2：44-2（功能开关关闭态）** | `CP-44` | 仅切换隔离 Java 启动参数 `FACE_AUTH_ENABLED=false`（同一 Linux Nginx 入口），验证 `FAPI-01` `200`（`faceServiceAvailable=false`）、`FAPI-02/03/04/06/07` 均 `503` 且私有推理零调用，密码/RBAC/`FAPI-05`/登出全通。 | 仅影响本轮隔离进程，生产默认值原样 `false`。 |
| **步骤 3：子轨道 33-B + 44-3（受控合成推理替身线）** | `CP-33` / `CP-43` / `CP-44` | 先确认正式容器已恢复 `exited` 且 33-A 干净收尾；切换隔离 Java 指向本机回环受控合成推理替身，执行 8 组账号交错描述性采样（遵循 60 s 自然窗口限频，`n=10`/组）、受控慢响应 `5000 ms` 读取超时 `503` + 恢复闸门、以及客户端中途取消上传零落盘观测；结束后清除本轮合成夹具模板并核实归零。 | 严格与步骤 1 分栏报告，绝不把合成替身后置 `401` 混冒为真实模型判定。 |
| **步骤 4：全量净核与清场** | `CP-43` / `CP-44` | 回收测试证书、退出所有隔离容器/隧道/JVM/MySQL，复核 Azure `foreignBefore == foreignAfter`、`yixun-face-auth-p2-c` `Exited (0)`、`face_d2_app` 摘要不变、本机目标端口零监听，全日志/回执敏感扫描 `0` 命中。 | 保留全部失败与成功回执，不删历史证据与恢复文件。 |

> **准入说明**：步骤 0–4 在本轮均**未执行（`NOT_RUN`）**；仅在 walker 明确批准时间窗口、资源操作范围及经复核冻结的最小执行脚本后方可启动。

---

## 6. 后续正式前端与团队联调待办

本节汇总面向后续 R07-B、R08 联合演练与 R09 最终交付的跨成员待办，避免职责混淆：

| 责任方 | 关联检查点 | 具体待办事项 | 前置条件 / 交付判据 |
| --- | --- | --- | --- |
| **张蕊（前端主责）** | `CP-41`、`CP-43`（前端侧）、`CP-44`（两人演练） | 1. 基于冻结交付分支 [`p2-d3-backend-handoff`](p2-d-backend-handoff.md)（`5ef2a86c`）与 `face-mock` 完成正式 Vue 页面开发及 M01–M14 对账；<br>2. 实现 [`frontend/src/api/request.js`](../../../frontend/src/api/request.js) 公开/受保护路由 401 精确分流（`FAPI-07` `401 FACE_AUTH_FAILED` 不清已有密码会话）；<br>3. 接入仓库可复用采集核心 [`frontend/src/modules/face-capture/index.js`](../../../frontend/src/modules/face-capture/index.js)，严格读取服务端 `capturePolicy`（实测 `6/500/8` 与 `8/750/8`），落实取消/过期/切后台/卸载时的相机 `track`、Worker、Canvas、ObjectURL 释放与零持久存储；<br>4. 与 walker 书面共同确认接口 `v1.1` 采集语义草案是否冻结，以及正式页面的“结果未确认”锁、刷新核对和密码回退交互。 | 正式 Vue 页面在 `face-mock` 通过 M01–M14；DevTools 核实零外联、零 `localStorage`/`IndexedDB`/缓存原图残留；具备参与 R07-B/CP-44 两人联合演练条件。 |
| **walker（后端主责）** | `CP-33`、`CP-40`、`CP-43`、`CP-44`、`CP-04/11/12/32/50` | 1. 审阅并择机授权 R08-B2 最小实机补验（§5 步骤 0–4），推进 `CP-33` 收口及 `CP-43`/`CP-44` 后端部分收口；<br>2. 协调客户端引导资产（MediaPipe `0.10.35` + `face_landmarker.task`）课程网络自托管/分发准入审批；<br>3. 若推进真实多主体评测（`CP-04/11/12/32/50`），按 [`p2-b-sample-governance-plan.md`](p2-b-sample-governance-plan.md) 落实校方/伦理/志愿者知情同意及内地或获批合规部署路径，绝不越线采集或跨境传输未授权真人样本；<br>4. 配合张蕊在隔离 HTTPS 环境完成 `CP-40`（正式前端真机 + 真库材料草稿）、`CP-41`、`CP-43`（含浏览器）与 `CP-44` 两人演练。 | 获批后逐步推进；每项补验均须经独立复核与小 g 裁定，不自行跳级。 |
| **赵书亚 / 王家兴（团队共享与总集成，非当前阻塞项）** | `CP-44`（路由协调）、`CP-52`、`CP-53` | 1. 仅在最终合入团队共享库/共享分支阶段：与赵书亚复核 `V4_022_face_auth_core.sql` 迁移占号与共享库执行授权，并明确共享环境若开启 `ROW` binlog / 主从复制时的主库读路由与备份/撤销恢复策略；<br>2. 与知识库组核对最终 Nginx 共用路由、端口及迁移编号零冲突；<br>3. 由王家兴确认最终个人集成分支合并窗口、清洁部署复现验收与团队联合演示安排。 | 未经 walker 明确授权，任何 Agent 仍严禁写入 `main`、团队基线、共享集成分支或团队共享库。 |
