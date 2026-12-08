# P2-D.2 客户端引导资产准入与实测

依据：专项指导 v1.0 §3/§4/§8、个人后端 Agent 任务包 v1.1 §2/§4/附录 A、系统架构 v0.6 §2/§7/§10。本轮只验收本机隔离静态资产与运行条件。MediaPipe 仅供端侧采集引导；其关键点、矩阵、姿态结果不上传，也不作为身份、活体或最终放行的证据。工作分支 `personal/walker/face-auth/p2-d2-guide-assets`，基线 `d7c1b77cb8b4d6ecc971115db799061de70d1ddf`。只读团队基线 `origin/integration/20261116-yixun` = `ad388e2f9e8c376cd035712597f607ee72cece22`；只读个人集成 `personal/walker/face-auth/integration` = `97d4ae6d8e19ece50007a39d4ed69db910da6525`。正式 CP 维持 **12/28 PASS**。

**准入结论：`CONDITIONAL_PASS`，只限固定 0.10.35 的本机回环、无相机合成验证。** Chrome 和 Edge 的 CPU/WASM、两级合成推理、冷/热压缩、隔离负例通过；Chrome 600 秒有效推理通过。未放行课程网络分发、公开再分发或生产，未启动 D.3。E0 为来源与许可核查，E1 为资产复现、离线单测及前端回归，E2 为本机实际浏览器无相机运行。

## 锁定资产与选择依据（E0/E1）

唯一实验候选为 **MediaPipe Face Landmarker，Tasks Vision 0.10.35 + 官方 float16/1**。初选稳定版 1.3.0 的官方 tarball 留在隔离区作为反证：9,198,884 B，实测 SHA-256 `3cd0ef3e0e24d772580eb79c021c971d6efa0f8406bd72ae0c5b46acc9209e7a`。其中 JS 产物含 `https://odml.pa.googleapis.com/v1/log` POST 实现；[上游 #6407](https://github.com/google-ai-edge/mediapipe/issues/6407) 记录了 Web 端关闭/使用后上报问题，[#6306](https://github.com/google-ai-edge/mediapipe/issues/6306) 维护者明确当时无提供退出选项的计划。1.3.0 从本轮运行候选排除，未拿它跑准入；另选同一技术路线的稳定版 0.10.35，原样运行，未改写 SDK 或屏蔽 SDK 内部函数。0.10.35 的锁定 JS/WASM 中未找到上述端点字面值；这项静态观察不能替代浏览器网络验证。

| 对象 | 版本/来源 | 字节 | SHA-256 |
| --- | --- | ---: | --- |
| npm tarball | [官方 registry 0.10.35](https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-0.10.35.tgz) | 10,231,005 | `84597a25e13d123b5f4cbe768bb72e97a2c28c7a465f0ace287d8cbe5246bff0` |
| `face_landmarker.task` | [官方固定 float16/1](https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task) | 3,758,596 | `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff` |

Tarball 的 registry integrity 和本机 SHA-512 均为 `sha512-HOvadwVRE6JC+45nyYhmnywnr5h/J8KZvOeUNVOG9q/0875pZgItznFB9bRTvLc264YSJqiZ1NsIpCStJw/egg==`。[源码发行 v0.10.35](https://github.com/google-ai-edge/mediapipe/releases/tag/v0.10.35) 指向 `f8ef212d5c962c0e853db7e59d217056b187084b`；npm 元数据没有 `gitHead`，版本关系不是可重复构建证明。

模型固定下载最终 URL 与上表一致，GCS generation `1683136941916318`，ETag `b0e7274907a1644404fef66b28dd6d85`，Last-Modified `Wed, 03 May 2023 18:02:21 GMT`。官网链接的模型卡针对其 `latest` 对象列出另一个 generation `1683136941468629`；该别名 HEAD 的长度、ETag、CRC32C 和 MD5 与固定路径一致，模型卡 SHA-256 与本机固定路径实测一致。运行和复现只用固定路径和本地锁定散列。只读 `python -B -m zipfile --list`（退出 0）确认四个成员：`face_detector.tflite` 229,746 B、`face_landmarks_detector.tflite` 2,553,590 B、`geometry_pipeline_metadata_landmarks.binarypb` 19,376 B、`face_blendshapes.tflite` 955,312 B；不解包权重给浏览器使用。

运行路径以下均加前缀 `/assets/mediapipe/`。来源统一为上表对应 npm tarball 里的同名成员，模型映射到 `face_landmarker.task`。完整 13 个 tar 成员及非部署项的固定元数据见 [manifest.lock.json](../../../frontend/tools/p2-d2-guide-assets/manifest.lock.json)；源映射、类型声明、README、package.json 不参与运行下载。

| 路径 | 变体 | 字节 | SHA-256 |
| --- | --- | ---: | --- |
| `vision_bundle.mjs` | ESM SDK | 136,993 | `55d7ab624fbb70dcc5adc4ae6d7ea9cfcb569139d3dbfbf2b1deafcb966bc0fe` |
| `vision_bundle.cjs` | CommonJS 替代入口（不是最小 Web 集） | 137,566 | `7fba4f9807297e229371318df577e96fc9f1b3d93e79075e3798ade2fc790c9e` |
| `wasm/vision_wasm_internal.js` | Classic SIMD glue | 322,044 | `e7fd9858e8e8f221d9b96eddc11f8e077f263e0b7bbd79d3cbe882b134274f8c` |
| `wasm/vision_wasm_internal.wasm` | Classic SIMD | 11,153,617 | `6a5c64584c2ab61c763b6e204afbdbc7ce1caf7f5216187322bca8df94f646bc` |
| `wasm/vision_wasm_nosimd_internal.js` | Classic non-SIMD glue | 321,847 | `438d1fe8ff7f4d946025bc211c291543c037d8a3785ed4eee60f1f521b236296` |
| `wasm/vision_wasm_nosimd_internal.wasm` | Classic non-SIMD | 10,481,398 | `8a3092d34c79d3f57e6ba8592105e8a90f6b07c27891ffecd14cca428bfd3e31` |
| `wasm/vision_wasm_module_internal.js` | Module SIMD glue | 322,082 | `1f1d6215324a1fe62f6742d49a3db911170987ca18ad8c1b75f1a1c82acf2b44` |
| `wasm/vision_wasm_module_internal.wasm` | Module SIMD | 11,153,641 | `617b8e0248dbd27e9d7ece4218004eae4cefb499196d1bb4fa0e3fef21708756` |

## 许可、训练来源与分发（E0）

1. **SDK/编译产物**：0.10.35 npm `package.json` 标 Apache-2.0，tar 无独立 `LICENSE` 或 `NOTICE`。已另存[固定源码 LICENSE](https://raw.githubusercontent.com/google-ai-edge/mediapipe/f8ef212d5c962c0e853db7e59d217056b187084b/LICENSE)（12,331 B；SHA-256 `8707eef0533987efc5b155d64761eeb6e20793f50b9bd1a68dad1cf4719d0ed8`）；[上游 #4877](https://github.com/google-ai-edge/mediapipe/issues/4877) 亦有 SDK 的 Apache-2.0 说明。锁定 JS 和 WASM 保持原始字节；编译入口/glue 未找到 `@license` 或 `Copyright` 字面标记，但相同 tar 的两个 source map 中保留了 The Closure Library Authors、Google LLC 版权与 Apache-2.0 SPDX。隔离区内 1.3.0 自带 NOTICE（1,363,782 B，SHA-256 `62b454ca2d54c648503d8b90f0143a223ca1152b328b3fb4a7c13286f6a574ff`），仅留作版本对照，不能用于补齐 0.10.35 WASM 的第三方声明与源码关联。分发前须补齐适用许可、版权、NOTICE、修改说明（如有）及任何第三方相应义务。不同构建的 [#6403](https://github.com/google-ai-edge/mediapipe/issues/6403) 可作缺口背景，不能用来证明本构建。
2. **模型**：[官方 Face Landmarker 说明](https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker#models) 链接到[模型卡与上游三份组件卡](https://huggingface.co/litert-community/MediaPipe-FaceLandmarker)。组件卡列 Apache-2.0；[上游 #6355 维护者答复](https://github.com/google-ai-edge/mediapipe/issues/6355) 表示源码和模型通常适用 Apache 2.0，除非另有标注。用途为检测、几何与表情/滤镜等；监控、身份识别、生命攸关的决策等排除在说明范围外。本轮几何输出只用于合成输入适配验证。BlazeFace 卡记载使用获同意的手机图像评估；Face Mesh V2 卡描述手机采集及 1,700 张分层评测图像；Blendshape V2 卡描述实验室多视角及 GHUM 生成的训练样本。未提供本固定 bundle 各组件的完整训练数据名称/版本、权利链、几何元数据的独立许可清单或产物绑定的 Model BOM。评测样本说明不能当作训练数据授权。
3. **条款**：[MediaPipe APIs ToS](https://developers.google.com/edge/mediapipe/legal/tos)（页面列条款修改日期 2026-04-07）同时引用 Google APIs ToS 和 Google API Services User Data Policy；称输入在端侧处理，但披露周期性 Google 服务联系、性能和利用指标以及适用法下的告知/同意责任。[官方 Web 安装指南](https://developers.google.com/edge/mediapipe/solutions/setup_web) 支持自选 SDK/模型路径的技术方式，其示例不能当作本项目 CDN 授权或分发许可证。现有一手资料未确认精确工具链存在通用合规零遥测开关；隔离测试只证明锁定构建在实测隔离条件下的行为。
4. **按场景判定**：本机单机回环、无第三方接收、非商业课程内部评估可以继续做本轮隔离实验。Apache-2.0 本身没有非商业限制；问题是当前证据无法逐项确认编译产物及权重包组件的许可覆盖与合规交付方式。课程网络同源自托管若把 JS/WASM/模型发送给其他人，其实也是交付副本；只有 gem/小 g/walker 完成资产业务边界、确切第三方许可/NOTICE、零外联配置和受众审阅后才能放行。公开再分发、生产商用、身份/活体用途及使用真实样本均不在准入内，分别保留门禁。条款和模型卡证据采集自官方页面与仓外只读快照，未向外发布资产。

**产物对应证据。** [同版本源码的 `third_party/wasm_files.bzl`](https://raw.githubusercontent.com/google-ai-edge/mediapipe/f8ef212d5c962c0e853db7e59d217056b187084b/third_party/wasm_files.bzl) 与 npm 同名的六个版本化 glue/WASM 文件均不匹配。例如 Classic SIMD WASM，源码清单写 `e17fc0c480b79a16ad1756bb81ebd9a6c117b1ec4cad6084c6d6a417a6f426b7`，npm 实测为上表 `6a5c6458…`。发行前后有限范围的 10 个上游清单快照也均为 0/6 命中；记录在仓外 `sources/legal/wasm_files.history-match-report.json`。这说明不能从该源码清单推出 npm 编译产物对应的组件和 NOTICE；npm registry SRI 另已通过，未观察到 tarball 篡改。仓外 `sources/legal/` 留存固定 LICENSE、ToS、模型卡及 BlazeFace、Face Mesh V2、Blendshape V2 三份卡的文本快照，不存 PDF 里的样图。

## 部署与使用边界

工具在 [frontend/tools/p2-d2-guide-assets](../../../frontend/tools/p2-d2-guide-assets/)；仓外 `D:\CodexTemp\p2-d2-guide-assets\` 保存 npm 原件、固定模型、许可与来源快照、按版本展开的验证资产及 `reports\`。仓库只有 ESM + JSDoc、HTML、JSON 与文档；不影响 Vue/Vite 构建入口，不添加 npm/TypeScript 依赖。实际运行不访问 npm、GCS 或第三方 CDN。

服务器随机回环端口，路径按锁映射和哈希校验，只提供 Harness 和静态资产；不提供摄像头、后端代理、上传、业务页面或 D.3 状态机。每个页面及 Worker 脚本均送同一 CSP：`default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`；`Permissions-Policy: camera=(), microphone=(), geolocation=()`、`nosniff`，不需要 `COOP`/`COEP`。只缓存静态模型、glue 和 WASM；资源按编码给出独立 ETag、`Vary: Accept-Encoding`、`public, max-age=0, must-revalidate`；Harness 不缓存。未启 Service Worker。

## 验证方法

- **Layer A**：640×480 纯色和几何画布，全数应为无脸。没有触发 FaceMesh 第二阶段回归，不作完整推理算力证据。
- **Layer B**：使用 [render.mjs](../../../frontend/tools/p2-d2-guide-assets/harness/render.mjs) 从数学曲面、深度、法线、程序光照渲染 640×480 单脸和双脸。没有真实相机、公开人脸集、外部图片、图像输入、磁盘样本或输出图。CPU 以 `runningMode: IMAGE` 独立推理、`numFaces=2`；每张脸要求 478 个有限值点、有限 4×4 变换矩阵，双脸必须各自满足。不将其解释为真实设备跟踪、识别、活体或人脸准确率。
- **性能口径**：每次由主线程发一个程序帧，收到结果再发下一帧，拒绝额外排队。Worker 计时包括检测和对结果形状/有限性的验证；结果年龄从程序帧渲染至主线程收到结果，包含合成渲染、位图传递及调度。有效频率为有效帧数/实际墙钟秒；P50/P95 取 nearest rank。600 秒采用预热后的固定单脸输入，不把多个相似合成帧解释为独立样本。JS 堆由 CDP 按 5 秒采样，仅是页面目标 JS 堆，不代表 Worker WASM/native 内存；长任务为主线程 PerformanceObserver 记录。
- **网络与缓存**：以 Playwright BrowserContext 观察页面和 Dedicated Worker 资源，页面 CDP 辅证缓存，Worker 和页面独立记录 CSP 违规；无 Playwright 路由干预缓存。显式回环拒绝代理只放行测试服务器精确源，DNS/QUIC 限制作为防护。浏览器自身后台通信的拒绝记录与 Harness 请求分列。以服务端报出的模型/JS/WASM HTTP 响应体字节为主，不含 headers、HTML 或 Harness 源，304 只计重验次数，不算重复文件体。传给报告的是资源白名单路径、响应/缓存事实、计数与统计；不会保留位图、坐标、矩阵值或凭据。

从仓库根在 PowerShell 用原生 Node 24 和已安装的 Playwright 复跑，不安装浏览器或依赖：

```powershell
node frontend/tools/p2-d2-guide-assets/fetch_and_verify_assets.mjs
node frontend/tools/p2-d2-guide-assets/fetch_and_verify_assets.mjs --verify-only
node --test frontend/tools/p2-d2-guide-assets/p2_d2_manifest.test.mjs
node frontend/tools/p2-d2-guide-assets/run_p2_d2_verification.mjs --browser both --quick
node frontend/tools/p2-d2-guide-assets/run_p2_d2_verification.mjs --browser both --soak-sec 600
```

第一条只在工作目录缺少固定源文件时访问 npm registry、官方模型存储和固定源码 LICENSE；`--verify-only` 只读复核已有文件，不联网、不改写或修复损坏资源。浏览器端两种运行模式都只用回环隔离环境。

## Windows 浏览器实际结果（E2）

Windows 11 家庭版 10.0.26100 x64，AMD Ryzen 7 8845H（8 核/16 逻辑 CPU）、23.29 GiB RAM，Radeon 780M + RTX 4060 Laptop GPU；Node 24.16.0，Playwright 1.61.1。用已装 Chrome **158.0.8127.108**、Edge **158.0.4370.61** 的 headless 渠道，非下载版 Chromium 替代。正式 14 个矩阵组（两浏览器各三种传输、一组 Worker/delegate、三种故障）及 1 个 600 秒组全部通过，0 失败、0 跳过。

### 传输、隔离和运行模式

| 浏览器 | 编码 | 冷 HTTP 正文 B | 热 HTTP 正文 B | 热 304（4 项静态资产） | 初始化冷/热 ms（单次） |
| --- | --- | ---: | ---: | ---: | ---: |
| Chrome | identity | 15,371,250 | 11,153,617 | 3 | 231.8 / 140.9 |
| Chrome | Gzip | 6,754,215 | 0 | 4 | 242.6 / 139.6 |
| Chrome | Brotli | 6,147,900 | 0 | 4 | 227.0 / 164.4 |
| Edge | identity | 15,371,250 | 11,153,617 | 3 | 238.6 / 159.4 |
| Edge | Gzip | 6,754,215 | 0 | 4 | 215.4 / 161.9 |
| Edge | Brotli | 6,147,900 | 0 | 4 | 278.1 / 226.6 |

最小已实测 Classic SIMD 集为 ESM SDK + Classic glue + SIMD WASM + `.task`，四项 raw 共 15,371,250 B。两个浏览器的未压缩热加载都重下 11,153,617 B 的 WASM；此记录不推断浏览器未缓存的内部原因。Gzip/Brotli 热加载是实际 304 的正文 0 B，仍有重验请求与 headers。Classic 非 SIMD 的两份文件已锁定，桌面未强制选择此变体；npm 没有 Module non-SIMD 变体。

两个浏览器的 CPU/Classic SIMD 基线通过；Module 配官方 Module SIMD glue 可初始化并跑无脸烟测，Module 误配 Classic glue 则按预期 `WORKER_INIT_FAILED`。两端真实设置 `delegate: GPU` 均返回有效单脸完整结果 3/3；浏览器报告 WebGL/ANGLE RTX 4060 D3D11，无法证明每个算子均在物理 GPU 执行。GPU 冷首帧烟测约 1,755.3 / 2,124.6 ms，不纳入 CPU 性能门槛。模拟 GPU 不可用后明确切换新 CPU Worker 并通过无脸烟测；普通关闭均确认 `landmarker.close()` 和 `worker.terminate()`。页面均无跨源隔离、无 `SharedArrayBuffer`，无 COOP/COEP 响应头；`navigator.gpu` 对象存在但 `requestAdapter()` 未返回适配器，推理仍通过，未将 WebGL 与 WebGPU 混同。

两端缺模型（404）、损坏 `.task`（受控 18 B 替身，原件未变）、移除 `wasm-unsafe-eval` 三项均 `WORKER_INIT_FAILED`，后续检测被 `HARNESS_NOT_READY` 拒绝。移除 WASM 许可组在两个 Worker 各记录 3 次预期 `script-src` 违规，未用宽泛 CSP 解决。初始化失败后 Worker 终止、返回空闲状态；再次关闭没有待释放模型。

全部 15 组观察到 **0 应用外域尝试、0 外域转发、0 应用 CDN/遥测**，BrowserContext 记录 112 次 Worker 静态资产请求。浏览器本体还有 169 次后台连接尝试，被回环拒绝代理拒绝（Chrome 69、Edge 79、Chrome 600 秒组 21），不伪称浏览器本体零尝试。这里的零外联是隔离运行中应用的浏览器/CDP、Worker CSP、同源请求日志及拒绝代理证据，不是宿主机全网卡抓包结论。收尾关闭创建的浏览器、上下文、Worker 和回环服务器。

### 无脸和真实两阶段程序脸，分层数据

计时单位 ms，列内顺序为 P50 / P95 / max。CPU 短测用 identity 组，含该组最初帧，不与 600 秒预热后样本合并。

| 浏览器 / 输入 | 有效/总数 | Worker 检测 | 结果年龄 | 有效 Hz | 队列峰值 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chrome A，无脸 | 12/12 | 4.70 / 109.40 / 109.40 | 4.90 / 110.50 / 110.50 | 71.30 | 1 |
| Edge A，无脸 | 12/12 | 4.70 / 136.30 / 136.30 | 5.00 / 137.70 / 137.70 | 60.36 | 1 |
| Chrome B，单脸 | 30/30 | 15.20 / 19.10 / 78.40 | 15.40 / 19.20 / 112.30 | 52.35 | 1 |
| Chrome B，双脸 | 30/30 | 26.20 / 29.90 / 30.30 | 26.40 / 30.50 / 38.00 | 36.84 | 1 |
| Edge B，单脸 | 30/30 | 15.80 / 19.90 / 95.90 | 16.00 / 20.20 / 130.80 | 49.85 | 1 |
| Edge B，双脸 | 30/30 | 26.10 / 30.20 / 33.70 | 26.50 / 34.00 / 40.20 | 36.40 | 1 |

B 每张检出脸均有 478 个有限值点、一个含 16 个有限值的 4×4 矩阵；双脸输出两组。两浏览器的 B 初筛满足 ≥6 Hz、结果年龄 P95 ≤250 ms、队列 ≤1。A 只确认 0 脸，没有第二阶段实绩。两组主线程长任务都是 0（最长 0 ms），短测末页面 JS heap used 为 Chrome 3,299,644 B、Edge 2,631,756 B。

### Chrome 600 秒有效 Layer B（TCP 容错修复前）

由修复前的运行器 SHA-256 `7b9a196e295df608266756b57302497d4f56cfcabffeec8f40e1a70e25b4165f` 产出。CPU、Classic SIMD、固定合成单脸、12 次预热不计成绩。实际持续 **600.0097 秒**，**36,969/36,969** 有效，推理错误、无效帧、页面未处理异常或崩溃、主线程长任务均 **0**，最长长任务 0 ms。收尾确认模型关闭、Worker 终止。定向返工只复跑快速矩阵，未重跑 600 秒。

| 时段 | 有效帧 | Worker 检测 P50/P95/max ms | 结果年龄 P50/P95/max ms | 有效 Hz |
| --- | ---: | ---: | ---: | ---: |
| 前 200 秒 | 12,171 | 15.70 / 19.60 / 64.70 | 16.00 / 19.80 / 65.10 | 60.855 |
| 中 200 秒 | 12,341 | 15.50 / 19.60 / 81.70 | 15.80 / 19.90 / 81.90 | 61.705 |
| 末 200 秒 | 12,457 | 15.50 / 19.20 / 33.40 | 15.70 / 19.50 / 33.70 | 62.285 |
| 完整窗口 | 36,969 | 15.60 / 19.50 / 81.70 | 15.90 / 19.80 / 81.90 | 61.614 |

队列峰值 1，达成当前桌面合成性能初筛。CDP 共 121 个 JS heap 样本；回执序列化前 120 个周期样本范围 1,760,864–4,422,244 B，起点 2,687,028 B，最后周期值 3,903,408 B；前/中/末段中位数为 2,704,432 / 3,232,838 / 3,807,930 B。页面有意为精确分位数保留每帧两项时延，导出序列化后的末点增至 25,956,604 B，原始回执保留该点。另以 `Get-CimInstance Win32_Process` + `Get-Process` 对该 Node 子进程树的 Chrome 浏览器进程，在剩余 509 秒约每 20 秒采样（26 点）：工作集加总 645,595,136 → 678,739,968 B（峰 681,648,128 B，可能重复计共享页），私有内存 425,185,280 → 455,041,024 B（峰 459,722,752 B）；25 个 CPU 增量的中位/峰值为单逻辑核的 101.66% / 102.91%。没有观察到异常持续放大或执行劣化；回执自身保留开销、有限观测窗口和 JS/原生内存口径使本轮不能证明长期无泄漏。

## 命令、退出码与证据包

| 实跑命令（路径相对仓库根，另注除外） | 退出码 | 实际结果 |
| --- | ---: | --- |
| `node frontend/tools/p2-d2-guide-assets/fetch_and_verify_assets.mjs` 及 `--verify-only` | 0 / 0 | 13 tar 成员、4 ZIP 成员、9 部署资产，通过；另在仓外空子目录用导出的 `verifyAssets({rootDirectory,verifyOnly:false})` 实际下载，随后 `verifyOnly:true` 再验，两次均通过。 |
| `node --test frontend/tools/p2-d2-guide-assets/p2_d2_manifest.test.mjs` | 0 | 返工后 14 通过 / 0 失败 / 0 跳过（原 13 项 + 原始 TCP CONNECT 复位回归）。 |
| `node frontend/tools/p2-d2-guide-assets/run_p2_d2_verification.mjs --browser chrome --quick` | 早期 1、修正后 0 | 早期错误是以 WebGPU API 对象存在误判可用；改测实际返回的适配器，10 秒复验 615/615 有效，记录保留。 |
| `node frontend/tools/p2-d2-guide-assets/run_p2_d2_verification.mjs --browser both --quick` | 独立复核 1；返工后 1 / 0 | Gem 在 Chrome Brotli 组遇到未捕获的 `ECONNRESET`；修复后首跑无进程崩溃，Edge Worker/委托组遇到端口限制（见下）；原配置复跑 15/15 组通过 / 0 失败 / 0 跳过。 |
| `node frontend/tools/p2-d2-guide-assets/run_p2_d2_verification.mjs --browser both --soak-sec 600` | 0 | 15/15 组通过 / 0 失败 / 0 跳过；详见正式 JSON。 |
| `npm.cmd run test:unit`（`frontend/`） | 0 | 218 通过 / 0 失败 / 0 跳过。 |
| `npm.cmd run build -- --outDir D:/CodexTemp/p2-d2-guide-assets/frontend-build`（`frontend/`） | 0 | Vite 8.1.3，2,501 模块；产物在仓外。保留现有大 chunk、`@vueuse` 注释、router 混合导入告警。 |
| `node --check`（工具所有 JS/ESM）、UTF-8/行尾/链接/资产哈希/禁入文件复核 | 0 | 仅 12 份工具文本与本报告新增，无二进制/模型数据。 |
| `git check-attr eol -- frontend/tools/p2-d2-guide-assets/manifest.lock.json`、`git diff --check`、保护路径只读 diff、`git diff --cached --name-only` | 0 | `eol: lf`；保护路径零差异；暂存区空。 |

下载实现早期拒绝了合法 npm USTAR 尺寸字段的空白填充，修正为先剥离合法空白再严格按八进制校验；固定哈希和长度门禁未改。以下回执放在 `D:\CodexTemp\p2-d2-guide-assets\reports\`，文件名保留运行器的 UTC 时间原值：

| 文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `verification-2026-12-08T01-24-13-891Z-41460.json`（早期失败） | 36,496 | `03fc05dff3b4f16e91749e31a5cc0d5adf3ccf5eeb46d82bc152638835d3c633` |
| `verification-2026-12-08T01-25-58-796Z-20632.json`（Chrome 快速复验） | 149,325 | `9b3918e8c3f2bf6b5126af3bc4651c8d6ac299258eac0350dd3ec7203585eb5b` |
| `verification-2026-12-08T01-26-40-831Z-39560.json`（TCP 容错修复前正式 600 秒报告，原样保留） | 304,914 | `64ce8c5196f4c62aff4fd636c2d64530b83c038cf50eaa650df77e69d2954b50` |
| `soak-process-counters-39560.json`（进程补采） | 8,176 | `c203ea6e6aa503cb65d97e159ea6c2cad63deff5f10c16a5341637a4b40a646a` |
| `verification-2026-12-08T01-46-28-294Z-3672.json`（返工后双浏览器首跑：Edge 端口限制） | 264,161 | `33f17c57f9d38e492d803f8932c8541394dc84c514e3b30afadedf6626ffa8fd` |
| `verification-2026-12-08T01-47-36-107Z-40760.json`（返工后双浏览器快速复跑：15/15） | 287,356 | `4600e3da01d4b9e57be30db0ae51061287d07bb4609bb019a356be10cf931984` |

### 独立复核定向返工（E1/E2）

Gem 的独立快速矩阵在第 3 组 Chrome Brotli 冷/热加载时因未捕获 Socket `ECONNRESET` 退出 1。回环拒绝代理此前没有在 TCP Socket 和 HTTP `clientError` 上收口错误；浏览器后台断开 CONNECT 等连接时，错误可能冒泡到进程。两台回环服务器现在只销毁出错连接；代理在写 CONNECT 的 403 前检查连接可写，UPGRADE 仍直接关闭，停止时调用 `closeAllConnections()` 并销毁剩余的已脱离 HTTP 管理的套接字。离线测试实际在收到 403 后及另一条 CONNECT 请求未发完时发送 TCP RST，证实后续仍返回 403、完整请求恰好记两次拒绝、关闭后端口返回 `ECONNREFUSED`。这次只收口连接错误与关闭行为，网络拦截、CSP、合成渲染和推理统计口径均未改。

修复后首跑完成矩阵并写回执，Edge Worker/委托组记录 `OPERATION_FAILED`，同源服务没有收到请求。用相同 Edge 通道和隔离代理在原回环端口 6697 做不加载模型的独立诊断，复现 `ERR_UNSAFE_PORT`（服务收到 0 请求，诊断退出 0）；没有改端口策略或放宽浏览器限制。第二次原命令退出 0；Chrome / Edge 15/15 组通过，应用外域尝试和转发各 0，浏览器本体后台连接 163 次均被拒绝。Chrome 快速组 10.0163 秒中 600/600 有效，队列峰值 1；15 个本轮同源监听端口均已释放。

工具 `manifest.lock.json` 仍为 9,943 B，SHA-256 `8ff11c5bde23857dd1dcdb5198466b4d962bb877f798a58c5f0e5e8a9006e91f`；修复后 `run_p2_d2_verification.mjs` 为 34,997 B，SHA-256 `05456e55485c8189ea8019aac45ee200120bfe05fe744d4230254214f7247df7`。产品代码、包配置、指引、既有本地修改与 `.agent-teams/` 不变。没有 Git 写操作、提交、推送或集成动作。本地 `git status --short --branch` 仍为原有 `M .gitignore`、`M scripts/windows/start_all.bat`、`?? .agent-teams/`，加上 `?? doc/course/face-auth/p2-d2-client-guide-assets-admission.md` 与 `?? frontend/tools/` 中白名单文件。

## 未覆盖与后续放行范围

| 范围 | 状态与处置 |
| --- | --- |
| Android Chrome 真机、设备热和平台兼容性 | `NOT_RUN`。本机无授权 Android 实机，不以 Chromium 桌面或模拟器替代。另行安排实机验证。 |
| 真机热相机就绪到首条有效提示 P95 ≤ 1 s；摄像头断流恢复 | `NOT_RUN`。按专项指导改在另获真人、相机与数据路径书面准入后的 D.4/D.5 测量。 |
| 其他用户访问的课程站点、公开副本及生产商用 | 本轮 `BLOCKED`：归档权重/元数据及 npm WASM 的准确分发义务；清点第三方 NOTICE 与对应源码；审阅部署 CSP、无外联证明和交付受众。 |
| 真人效果、身份识别、作弊/活体拦截、认证门禁 | 未测试，既有检查点不变。D.2 程序合成验收不证明真人识别、活体、检测效果或可复现的人体动作精度。 |

进入 D.3 需 gem 独立复现、由小 g 复核并获 walker 另行放行。可复用的纯合成适配器、纯状态机与隔离 Mock 属于后续授权；真实候选引导资产仅可在明确批准的本机隔离范围引用，且锁定资产与 CSP 不变。任何向他人发送模型副本或接入产品页面仍须先解决分发和主站隔离门禁。没有修改 Java/Python/MySQL、FAPI、FR/BR/AC、M01–M14、正式阈值、前端业务或 P2-D 历史证据；未触及 Azure、真实相机或正式认证权重。若须撤销，按独立提交复核流程处理本轮两处白名单；本工具未介入应用启动、服务配置或团队共享分支。
