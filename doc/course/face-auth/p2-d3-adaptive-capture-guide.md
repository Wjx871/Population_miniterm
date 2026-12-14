# P2-D.3 自适应采集接入说明

本轮交付框架无关的采集内核和本机回环原型，供张蕊封装 `useFaceCapture` / `FaceCapture.vue`。源码为纯 ESM JS + JSDoc，未改变生产路由、构建入口、认证门禁或正式检查点（仍为 **12/28 PASS**）。以下采集节奏按专项设计与 v1.1 拟议语义实现；上传只使用现行 [公共 API v1.0](../../api/face-auth-api.md)。

## 接入方式

[统一入口 `index.js`](../../../frontend/src/modules/face-capture/index.js) 不依赖 Vue 或全局请求拦截器。内核 API：

| 模块 | 导出与类型 |
| --- | --- |
| `candidate-config.js` | `GUIDE_CONFIG_VERSION`、`CANDIDATE_CAPTURE_CONFIG` |
| `capture-machine.js` | `validateCapturePolicy(policy): CapturePolicy`、`captureStageQuotas(targetFrames): { FRONT, TURN, RETURN }`、`deriveChallengeDeadline(expiresAt, serverTimestamp, receivedAtMs, challengeRttMs?): number`、`createCaptureState(config?): CaptureState`（推断类型）、`reduceCapture(state, event): CaptureTransition`；JSDoc `CapturePurpose`、`CaptureStage`、`CapturePolicy`、`FaceChallenge`、`RetainedFrame`、`CaptureTransition` |
| `pose-adapter.js` | `poseFromMatrix(matrix): Pose`、`createPoseSmoother(options?): { update, reset }`、`createSyntheticPoseAdapter(options?): PoseAdapter`、`createMediaPipeWorkerAdapter(options?): PoseAdapter`；JSDoc `Pose`、`FaceBox`、`PoseQuality`、`PoseFrame`、`PoseObservation`、`PoseSample`、`PoseAdapter` |
| `camera-frames.js` | `createSyntheticFrameSource(): FrameSource + { push, discontinuity }`、`createVideoFrameSource(video, options?): FrameSource`、`createCameraFrameSource(constraints, options?): FrameSource`、`createFrameScheduler(options): { start, stop }`；JSDoc `FrameCandidate`、`FrozenFrame`、`FrameSource` |
| `jpeg-budget.js` | `JPEG_LIMITS`、`getJpegDimensions(width, height, policy): { width, height }`、`encodeFrozenFrameJpeg(frame, policy, options?): Promise<Blob>`、`validateJpegBudget(frames, policy, fields?): number`、`buildFaceSubmitFormData({ challengeId, username?, frames, policy? }): FormData`；JSDoc `JpegPolicy`、`FrozenJpegFrame`、`JpegFrame` |

1. `face-api` adapter 读取 `FAPI-02` 或 `FAPI-06` 的 `data` 与响应包 `timestamp`。在收到挑战时派发 `START`（`challenge`、`serverTimestamp`、实测 `challengeRttMs`、登录用 `username`）；所有 `nowMs`、帧时间与 RTT 使用同一单调时钟。期限按服务端 `expiresAt − timestamp` 加本地接收时间、保守扣 RTT 计算。阶段配额由目标数推导为 `1/1/1`、`2/2/2`、`2/2/4`；全序列含跨阶段执行挑战的最短 `captureIntervalMs`。
2. `START_CAPTURE_RESOURCES` 只在用户主动开始后创建帧源和适配器；两者就绪才发 `SOURCE_READY`。调度器优先 rVFC，回退 RAF + `currentTime` 去重，分析与按需编码共用一个冻结快照。`onResult` 应等待编码完成才返回，禁止用实时预览画布代替冻结帧。预览另绘制，可镜像；模型和上传都取非镜像像素。旋转/尺寸变化由 `DISCONTINUITY` 清组，断流/后台取消；本轮未实测物理设备。
3. 每个 `OBSERVATION` 前调用外置 EMA，传入实际接收时间；按 `RESET_SMOOTHER` 重置。原始脸数、硬质量和原始姿态是当帧前提，平滑姿态用于交互迟滞与稳定窗。多脸、长断档、持续失脸、反向越界清组升 `epoch`；同阶段短抖动仅重置下一帧的窗。贴边、过近、过远、光照、模糊与超幅提供纠正提示。
4. `CAPTURE_FRAME` 只编码匹配 `frameId/epoch` 的冻结源；将 `FRAME_ENCODED` 或 `FRAME_ENCODE_FAILED` 连同身份回传。Reducer 复核期限、阶段、配额、间隔与 JPEG/multipart 预算。`READY` 先停帧源、释放 Worker，随后派发带 epoch 的 `ADVANCE_READY`。登记/更新展示内存正脸 Blob，重拍沿用未用挑战并释放旧 Blob URL；登录自动派发一次 `SUBMIT`。上传开始后不得重试或沿用挑战；中断可能已被后端消费，登记/更新先查 FAPI-01。取消和改用密码均使旧异步回调失效。
5. `SUBMIT` 使用既有 `FAPI-03` / `04` / `07`。FormData 只写 `challengeId`、仅登录的 `username`、捕获顺序的 `frames`（`frame-000.jpg` 起）；由浏览器设 `Content-Type`，不传姿态、阶段、时间戳、客户端分数或向量。**公开 `FAPI-07` 的 `401 FACE_AUTH_FAILED` 只处理本次失败，不能让 `frontend/src/api/request.js` 的全局 401 逻辑清全局登录态。** 本人路由的真实 JWT 失效仍按原认证逻辑处理。

关键复核点（为便于接入而摘录）：

```js
// 原始与平滑姿态均在带内才建立稳定窗；重开稳定窗时保留 s.frames。
if (o.quality?.ok !== true) return resetWindow(qualityHint(o.quality));
if (!inside(raw) || !inside(smooth)) return resetWindow(captureHint(stage, s.challenge.action));
// CAPTURE_FRAME 绑定当帧；回调检查 pending.frameId / epoch / stage 后才可能保留。
const pending = { frameId: o.frameId, epoch: o.epoch, stage, timestampMs: o.timestampMs };
// multipart 协议（无客户端诊断字段）
body.append('challengeId', challengeId);
if (username !== undefined) body.append('username', username);
frames.forEach((frame, index) => body.append('frames', jpegBlob(frame), `frame-${String(index).padStart(3, '0')}.jpg`));
```

## 候选参数：未标定，不覆盖挑战

- `p2-d3-guide-candidate-v1`：分析 10 Hz（设计起步区间 6–10 Hz）、EMA α=0.35；至少 3 个新帧、跨度 ≥250 ms；结果年龄上限 250 ms、断档上限 330 ms、持续失脸 850 ms。8 秒无进展提示、18 秒阶段软上限、40 秒采集预算、预留 7 秒提交。
- 正脸 yaw 入/出 10°/15°；转动入带 18°–42°、出带 13°–49°，反向 ≥16°清组；pitch/roll 上限 24°/20°。左正右负只作为本轮候选假说。合成模型渲染对照不代表物理左右已标定。
- 脸框宽度占比 0.14–0.56、距边 0.06、中心偏移上限 0.18；亮度 35–220、拉普拉斯方差至少 30。最大脸框与边缘量用于提示保留 4.0× PAD 裁剪上下文，不代表服务端门禁通过。

## 启动回环原型

在仓库根目录以 PowerShell 执行（只复用 [D.2 已审资产](p2-d2-client-guide-assets-admission.md)，资产文件仍在仓外 `D:/CodexTemp/p2-d2-guide-assets/site-0.10.35/`）：

```powershell
node frontend/tools/p2-d3-adaptive-capture/prototype-server.mjs --port 8765
```

访问 `http://127.0.0.1:8765/`。合成信号模式可演练反向、距离、边缘、转过头、抖动、多脸和超时。MediaPipe 模式使用锁定的 0.10.35 CPU/WASM、`float16/1`、`numFaces: 2`，由 D.2 程序生成的面部纹理经不同偏航投影，Worker 从实际像素估算姿态。原型 `Permissions-Policy` 禁相机、麦克风和定位；严格 CSP 只允许同源资源及本地 Blob 预览，WASM 使用 `wasm-unsafe-eval`。隔离 Mock 进程内存保存挑战和合成状态，网络只绑定回环；无需 Java 服务，也不转发到其他服务。其受控 JPEG 校验只接受原型生成的带彩色方向标记的 Chrome baseline JPEG，用于证明此流程未经镜像，不是通用 JPEG 解码器，也不是生物识别防护。

## 验收与 D.4 前置条件

E0：审阅候选与正式策略分离、公开协议不扩展、生产构建无原型入口、真人采集和本机正式模型均未启用。E1：核心纯逻辑与既有前端回归、现有 Java H2 `face-mock` 回归。E2 仅指本机 Chromium + 真实候选 MediaPipe Worker + 程序生成头像 + 隔离 Mock 的完整浏览器链路，不覆盖真人身份验证、PAD、真机性能或真实 Java/MySQL/Python 闭环。

| 实测（2026-12-08） | 目录与命令 | 结果 |
| --- | --- | --- |
| 核心及既有前端回归（E1） | `frontend/`：`npm.cmd run test:unit` | 257 通过（既有 218 + 新增 39），0 失败、0 跳过，退出 0 |
| 隔离原型（E2） | `frontend/`：`node tools/p2-d3-adaptive-capture/verify_prototype.mjs` | Windows Chrome 158.0.8127.108，8/8 场景，退出 0。有效上传 20 张有序非镜像 JPEG（6、8、3、3），最后一组走真实 Worker。反向标记 JPEG 返回 400；取消、切密码、超时均无上传；0 非回环应用请求、0 转发、0 相机调用、0 本地存储和页面异常，Worker 已释放。 |
| 生产构建隔离（E0/E1） | `frontend/`：`npm.cmd run build -- --outDir D:/CodexTemp/p2-d3-dist-check` | Vite 8.1.3，2,501 模块，退出 0；产物扫描无 D.3 入口、`.task` 或 `.wasm`。保留既有构建警告。 |
| 既有 Java Mock（E1） | 仓库根：`.\mvnw.cmd -o '-Dpopulation.datasource.replica.enabled=false' '-Dpopulation.redis.enabled=false' '-Dtest=FaceMockHttpIntegrationTest,FaceMockShellTest' test` | 31 通过（2 + 29），0 失败、0 错误、0 跳过，退出 0；覆盖既有 M01–M14，未连接真实数据库。 |

首次 E2 装配时缺少偏航渲染模块的静态路由；补齐后发现验证脚本尝试为 MediaPipe 模式设置只适用于信号模式的禁用控件。修订挂载和验证步骤后按原断言复跑。另以虚拟时钟确认：过龄多脸会清组；编码先于计时器抵达也要检查长断档。合成画面变换在异步返回时按 epoch 复核。

D.4 前与张蕊确认组件接入及 v1.1 采集语义；真人与跨境路线另获书面授权，先在隔离环境用同一非镜像 JPEG 对齐 MediaPipe 与冻结 YuNet 的物理方向、画幅、质量、阶段和连续性。稳定窗、照明/距离/锐度、过度侧脸及 PAD 上下文须重新校准。真机热启动与断流恢复、移动端和合规样本验证仍未执行。D.3 不以合成结果推进正式 CP，也不进入 D.4/D.5。
