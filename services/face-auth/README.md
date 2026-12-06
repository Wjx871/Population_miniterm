# 邑循私有 CPU 人脸推理服务（R01）

R01 提供上传边界、离线资产校验、CPU 检测/质量筛选/对齐/特征骨架。**不提供真实人脸认证。** Java 仍负责权限、挑战、参考模板、加密、1:1 相似度以及登录；Python 不接 DB、不接受浏览器 JWT 或模板。R01 无 PAD/动作/连续性实现：默认应用即使加载完资产、视觉通过，也记录 `PAD_NOT_IMPLEMENTED_IN_R01` 并返回 503；只有进程内显式注入的测试运行时同时提供视觉和活体替身，才允许测试产出合成 PASS。没有配置项或 HTTP 开关能启用它。

## 接口与运行边界

- 三个端点均验证单个 `X-Face-Internal-Token`。未配置、缺失、错误或重复的头直接返回空 401，不读取上传。Swagger/ReDoc/OpenAPI 均关闭。
- `GET /internal/v1/health` 返回 200 UP，`GET /internal/v1/ready` 返回 200 READY 或 503 NOT_READY；READY 指已校验并初始化 CPU 视觉资产，不承诺 R01 可以通过活体。
- `POST /internal/v1/face/analyze` 先鉴权、检查容量和就绪；使用 `python-multipart` 的低层回调解析事件，**不走 FastAPI Form/File/UploadFile，不触发 spool**。按实际收到的字节限流，严格保序。JPEG 在 OpenCV 解码之前检查 SOF 尺寸，忽略 EXIF 旋转元数据使预检与解码尺寸一致。只在内存处理。
- R00 的 ID 在 multipart 内。若并发满或运行时未就绪，接口按任务书在解析请求体之前拒绝，不能回显尚未解析的 ID。此类 503 使用 `srv-…` 服务端追踪 ID，使 JSON 形状符合 Schema；它不表示回显。Java 收到不同 ID 时继续按合同失败关闭，对外仍为 503。不使用任意额外头补造回显，也不为提取 ID 消耗已拒绝请求的上传资源。进入解析后，可信 ID 按合同回显。
- 视觉首轮按检测置信度、面积、Laplacian 方差、亮度及裁切筛选。多脸序列拒绝；只在合格单脸帧内排序并选正脸。滚转和鼻尖相对双眼的位置只用于粗略择优，不是三维角度或活体证明。预处理 `r01-bgr112-sface-native-v1`：BGR uint8、有序五点仿射到 112×112；[原生 SFace 接口](https://github.com/opencv/opencv/blob/4.x/modules/objdetect/src/face_recognize.cpp) 内部转 RGB float32（scale 1、零均值，不重复转换）。有效有限模型向量才做 L2 归一化，已生成响应向量必须满足 R00 范数范围，坏向量不修补。

## 隔离配置与只读挂载

| 环境变量 | 默认 / 约定 |
| --- | --- |
| `FACE_AUTH_INTERNAL_TOKEN` | 空即鉴权失败；从隔离部署的凭据来源注入可打印 ASCII，不进 Git 或镜像 |
| `FACE_AUTH_MODEL_DIR` | `/models`；本地离线目录，运行时只读 |
| `FACE_AUTH_MANIFEST_PATH` | 未配置则 NOT_READY；相对路径以模型目录为根，绝对路径也须在根内 |
| `FACE_AUTH_MODEL_BUNDLE_VERSION` | `r01-bundle-v1`，必须与经审核清单及私有请求一致 |
| `FACE_AUTH_POLICY_VERSION` | `r01-policy-v1`，同上 |
| `FACE_AUTH_PREPROCESS_VERSION` | `r01-bgr112-sface-native-v1`，必须匹配原生视觉适配器 |
| `FACE_AUTH_MAX_INFLIGHT` | 2，同时限制收体与视觉编排；不用排队代替上限 |
| `FACE_AUTH_ORT_INTRA_OP_THREADS`、`FACE_AUTH_ORT_INTER_OP_THREADS` | 2 / 1；Docker 另限制 OMP/OpenBLAS/MKL 各 2 |

固定协议上限 3～8 帧，每帧 ≤204800 B、≤640×480，完整请求含 multipart 开销 ≤3145728 B。仅 Java/运维探针通过回环或受信任的容器私网访问；不要将 8870 映射公网。Docker 单 worker、非 root uid/gid 10001，只复制应用源码和生产依赖清单，不打包资产。默认镜像未配置 manifest；缺文件/损坏、散列或大小有误、配置版本错配或 CPU 初始化失败均保持 NOT_READY。无任何联网拉取逻辑。

仅在团队批准资产和主机后：先按 [资产记录](MODEL_ASSETS.md) 核对授权、文件、SHA-256 和版本，再由部署方在隔离主机上建只读目录并导入审核后的 manifest。以 `services/face-auth` 为 build context 建镜像；启动时用 `--mount type=bind,src=<approved-model-directory>,dst=/models,readonly`、`--env FACE_AUTH_MANIFEST_PATH=manifest.json` 和既有凭据注入方式，加入专用网络但不添加公网端口映射。挂载内容供 uid 10001 读取，宿主写权限限部署方；更新资产时换目录和容器，避免验完后原地改写。检查受鉴权的存活、就绪；**即使就绪，R01 也不能提供真实 PASS**。未经批准不应替换清单中的待核验项。

## 在仓库外复现无权重测试

在 Windows PowerShell 的仓库根目录运行以下命令。Python 3.11/3.12 均有对应 CPU 依赖；仅首次准备环境需软件包仓库访问或预置 wheelhouse，pytest 不访问外部服务，也不安装模型。

```powershell
$work = Join-Path $env:TEMP ("yixun-r01-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path "$work/services","$work/doc/course/face-auth" | Out-Null
Copy-Item -LiteralPath services/face-auth -Destination "$work/services" -Recurse
Copy-Item -LiteralPath doc/course/face-auth/fixtures -Destination "$work/doc/course/face-auth" -Recurse
python -m venv "$work/venv"
$runner = "$work/venv/Scripts/python.exe"
& $runner -m pip install --only-binary=:all: -r "$work/services/face-auth/requirements-dev.txt"
# 已有离线 wheelhouse 时可在上条命令增加 --no-index --find-links <wheelhouse>
Push-Location "$work/services/face-auth"
try {
    & $runner -B -m pytest -p no:cacheprovider --basetemp "$work/pytest-tmp" -q tests
} finally {
    Pop-Location
}
```

R00 JSON 直接作为合同输入；测试中的 JPEG、五点、检测结果及向量均为合成，或使用纯内存模型运行时烟测。Windows 的测试和 Linux CPython 3.11 wheel 可解析性均不等价于容器实跑、CPU 资源实测、真实模型就绪或真人识别指标。
