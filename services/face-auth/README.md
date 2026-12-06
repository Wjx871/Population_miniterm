# 邑循私有 CPU 人脸推理服务（R02）

R02 将检测、质量检查、转头与回正、跨帧身份连续性、双模型被动活体和正脸特征校验串入同一私有 CPU 服务。Java 负责权限、挑战、参考模板、加密、最终 1:1 相似度及登录；Python 不接数据库，不接受浏览器 JWT 或参考模板。**仓库无真实权重，默认未就绪；本轮只完成无权重合成验证，未获得真实部署或 G1 放行。**

## 接口与运行边界

- 三个端点均验证单个 `X-Face-Internal-Token`。未配置、缺失、错误或重复的头直接返回空 401，不读取上传。Swagger/ReDoc/OpenAPI 均关闭。
- `GET /internal/v1/health` 返回 200 UP；`GET /internal/v1/ready` 仅在四份资产验证、CPU 会话和完整流水线初始化后返回 200 READY，任一失败为 503 NOT_READY。READY 不代表真人评测通过。
- `POST /internal/v1/face/analyze` 先鉴权、检查容量和就绪；使用 `python-multipart` 的低层回调解析事件，**不走 FastAPI Form/File/UploadFile，不触发 spool**。按实际收到的字节限流，严格保序。JPEG 在 OpenCV 解码之前检查 SOF 尺寸，忽略 EXIF 旋转元数据使预检与解码尺寸一致。只在内存处理。
- R00 的 ID 在 multipart 内。若并发满或运行时未就绪，接口按任务书在解析请求体之前拒绝，不能回显尚未解析的 ID。此类 503 使用 `srv-…` 服务端追踪 ID，使 JSON 形状符合 Schema；它不表示回显。Java 收到不同 ID 时继续按合同失败关闭，对外仍为 503。不使用任意额外头补造回显，也不为提取 ID 消耗已拒绝请求的上传资源。进入解析后，可信 ID 按合同回显。
- 解析完成后，JPEG 解码和推理由有界 CPU 工作池执行。分析超过配置预算返回 503 SERVICE_NOT_READY，回显已解析的 requestId，不返回向量。超时或调用方取消等待不会中断正在运行的原生计算；只有任务实际退出才释放并发许可。若所有工作线程卡住，服务继续拒绝新分析，不能靠缩短超时增加并发；部署方需监控并按规程重启。该超时不覆盖上传耗时。

## 双活体策略

- **三阶段动作**：按服务端挑战检查有序合格单脸序列中的正脸 → 指定方向峰值 → 回正。支持 3～8 帧，不信任客户端阶段标记或固定下标。任一多脸即整序列拒绝。候选正脸窗为绝对 yaw ≤0.12、roll ≤15°；动作需要同向增量 ≥0.13、绝对偏转 ≥0.20、roll ≤22°；反向偏转超过 0.17 即失败。正 yaw 表示鼻尖沿双眼轴偏向受试者左眼，候选 `yaw_sign_for_turn_left=+1` 适用于非镜像上传假设；**真实摄像头符号尚待校准**，数值为二维粗姿态而非精确三维角度。
- **连续性和最终特征**：每个合格帧五点对齐到 112×112；[原生 SFace 接口](https://github.com/opencv/opencv/blob/4.x/modules/objdetect/src/face_recognize.cpp) 将 BGR 转为 RGB float32（scale 1、零均值）。检查相邻合格帧及每帧对选定正脸的余弦相似度（候选 ≥0.45），并限制中心位移（较小边的 0.55 倍）和每轴尺度比（≤1.60）。输出复用最优合格正脸的 128 维有限单位向量，不选转头峰值。无效或零向量不会归一化后放行。
- **被动活体**：每个合格单脸帧都运行 V1SE（scale 4.0）和 V2（2.7），独立裁剪再转 BGR float32 NCHW `1×3×80×80`，不除 255。分别对三分类 logits 做 softmax，再等权平均。类别 1 须为唯一最高分且其融合概率 ≥0.65；每个合格帧都必须通过。没有单模型或 anti-spoof-mn3 自动降级。所有阈值都是校准候选，真实权重与上游输出的等价性未验证。
- 仅当质量、单脸、动作、连续性和双模型 PAD 所有门禁通过才返回 PASS。所有拒绝均无 `embedding`。策略编号绑定候选参数，不能仅改环境变量或清单来给旧参数贴新版本。合成序列结果不能证明抵御普通重放、虚拟摄像头、深伪或生产攻击。

## 隔离配置与只读挂载

| 环境变量 | 默认 / 约定 |
| --- | --- |
| `FACE_AUTH_INTERNAL_TOKEN` | 空即鉴权失败；从隔离部署的凭据来源注入可打印 ASCII，不进 Git 或镜像 |
| `FACE_AUTH_MODEL_DIR` | `/models`；本地离线目录，运行时只读 |
| `FACE_AUTH_MANIFEST_PATH` | 未配置则 NOT_READY；相对路径以模型目录为根，绝对路径也须在根内 |
| `FACE_AUTH_MODEL_BUNDLE_VERSION` | `r02-bundle-v1`，必须与经审核清单及私有请求一致 |
| `FACE_AUTH_POLICY_VERSION` | `r02-policy-v1`，必须匹配程序内启用的策略、清单及私有请求 |
| `FACE_AUTH_PREPROCESS_VERSION` | `r02-bgr112-sface-minifas80-v1`，必须匹配原生视觉/PAD 适配器、清单及私有请求 |
| `FACE_AUTH_MAX_INFLIGHT` | 2，同时限制收体与视觉编排；不用排队代替上限 |
| `FACE_AUTH_ANALYZE_TIMEOUT_MS` | 4500；允许 500～15000，变更时要与 Java 读取超时及上传预算协同 |
| `FACE_AUTH_ORT_INTRA_OP_THREADS`、`FACE_AUTH_ORT_INTER_OP_THREADS` | 2 / 1；Docker 另限制 OMP/OpenBLAS/MKL 各 2 |

固定协议上限 3～8 帧，每帧 ≤204800 B、≤640×480，完整请求含 multipart 开销 ≤3145728 B。仅 Java/运维探针通过回环或受信任的容器私网访问；不要将 8870 映射公网。Docker 单 worker、非 root uid/gid 10001，只复制应用源码和生产依赖清单，不打包资产。默认镜像未配置 manifest；缺文件/损坏、散列或大小有误、配置版本错配或 CPU 初始化失败均保持 NOT_READY。无任何联网拉取逻辑。

仅在团队批准资产和主机后：先按 [资产记录](MODEL_ASSETS.md) 核对四份资产授权、文件、SHA-256 和版本，再由部署方在隔离主机上建只读目录并导入审核后的 manifest。以 `services/face-auth` 为构建上下文；启动时用 `--mount type=bind,src=<approved-model-directory>,dst=/models,readonly`、`--env FACE_AUTH_MANIFEST_PATH=manifest.json` 和既有凭据注入方式，加入专用网络但不添加公网端口映射。挂载供 uid 10001 读取，宿主写权限限部署方；资产更新时换目录和容器，避免验完后原地改写。未经批准不替换模板待核验项。目标 Linux 性能、可写层不落盘和真实 PoC-02 结果仍待实检。

## 在仓库外复现无权重测试

在 Windows PowerShell 的仓库根目录运行以下命令。Python 3.11/3.12 均有对应 CPU 依赖；仅首次准备环境需软件包仓库访问或预置 wheelhouse，pytest 不访问外部服务，也不安装模型。

```powershell
$work = Join-Path $env:TEMP ("yixun-r02-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path "$work/services","$work/doc/course/face-auth" | Out-Null
Copy-Item -LiteralPath services/face-auth -Destination "$work/services" -Recurse
Copy-Item -LiteralPath doc/course/face-auth/fixtures -Destination "$work/doc/course/face-auth" -Recurse
python -m venv "$work/venv"
$runner = "$work/venv/Scripts/python.exe"
& $runner -m pip install --only-binary=:all: -r "$work/services/face-auth/requirements-dev.txt"
# 已有离线 wheelhouse 时可在上条命令增加 --no-index --find-links <wheelhouse>
& $runner -m pip check
Push-Location "$work/services/face-auth"
try {
    & $runner -B -m pytest -p no:cacheprovider --basetemp "$work/pytest-tmp" -q tests
} finally {
    Pop-Location
}
```

R00 JSON 直接作为合同输入；测试中的 JPEG、五点、检测结果及向量均为合成，或使用纯内存模型运行时烟测。Windows 的测试和 Linux CPython 3.11 wheel 可解析性均不等价于容器实跑、CPU 资源实测、真实模型就绪或真人识别指标。
