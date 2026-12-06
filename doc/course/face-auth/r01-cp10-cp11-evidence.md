# R01 · CP-10 / CP-11 施工与证据台账

阶段 F1-A/B，2026-12-06（Asia/Shanghai）。团队只读基线 `origin/integration/20261116-yixun` = `ad388e2f9e8c376cd035712597f607ee72cece22`；个人集成基准 `personal/walker/face-auth/integration` = `a5a62e3eb87a70366e639f01427810821f3a84d0`（已含 R00）。两条远端引用经 `git ls-remote` 复核。施工分支 `personal/walker/face-auth/r01`。指挥 Agent（gem）已于 2026-12-06 完成独立代码审阅与 E0/E1 实测复核（`pip check` 0 冲突、仓库外独立临时副本 `pytest` 140 passed / 0 failed / 0 skipped、工作区无模型/缓存/敏感泄露），结论：R01 无权重骨架与合同 E0/E1 通过，CP-10/CP-11 真机/真实模型/真人 PoC-01 部分与 G1 保持 BLOCKED；最终提交 SHA 与个人集成记录见 Git 历史与进度账本。

| 检查点 | 本轮证据 | 整体状态、依赖及解除条件 |
| --- | --- | --- |
| CP-10 / F1-A，资产、离线启动和 CPU 就绪 | **E0** 容器、生产/测试直接依赖版本、权限/端口、只读挂载和资产审查模板。**E1** 缺失、大小/哈希/版本错误、路径、损坏模型、CPU Provider 及探针在无权重条件下测试；Windows 隔离 venv 执行 ORT 合成 Identity，Linux CPython 3.11 amd64 wheels 可解析。 | **BLOCKED**：无完成审批的真实权重清单、无隔离 CPU 主机，本机无 Docker。赵书亚分配主机与只读挂载，张锦源补足每份权重许可、哈希和预处理来源，团队/校方确认用途，随后才验证真实挂载、Docker CPU-only、进程启动与预算。 |
| CP-11 / F1-B，PoC-01 检测、质量、对齐及 128 维识别 | **E0** 源码和预处理版本核对。**E1** 合成 JPEG、检测/识别替身、五点和向量，验证接口和失败关闭，不测模型准确率。未建立真人样本，未采集数据。 | **BLOCKED**：无法在未审批权重、未分配 CPU 环境、无授权参与者的条件下验证真正 YuNet/SFace 或实测同/异人指标。张锦源安排分离校准集和独立验证集，冻结门限再测，团队/校方批准同意和留存。 |

G1 未放行。R02 的主动动作、PAD 与连续性均未实现。默认生产应用即使资产就绪且视觉流程通过，也不会返回 PASS。

## 实测环境、命令及结果

Windows 11 amd64，Python 3.12.4；在仓库外的独立 venv 通过 wheel 安装 FastAPI 0.165.2、Uvicorn 0.55.0、python-multipart 0.0.34、NumPy 2.2.6、OpenCV headless 4.13.0.92、ONNX Runtime 1.32.0（CPU 分发包）、pytest 8.4.2、httpx 0.28.1、jsonschema 4.25.1 与 Pillow 12.2.0。未改 base Python。Linux CPython 3.11 只解析并取得相应 wheels，未启动 Linux 容器；全部合成测试在 Windows Python 3.12.4 运行。

参照 [README 复现步骤](../../../services/face-auth/README.md)，将服务目录和 R00 两份 fixture 复制到保持相对路径的仓库外临时树，再执行：

```powershell
$requirements = (Resolve-Path services/face-auth/requirements-dev.txt).Path
$runner = "$root/venv/Scripts/python.exe"
python -m venv "$root/venv"
& $runner -m pip install --disable-pip-version-check --only-binary=:all: -r $requirements
& $runner -m pip check
& $runner -m pip download --disable-pip-version-check --only-binary=:all: --platform manylinux_2_28_x86_64 --platform manylinux2014_x86_64 --platform manylinux_2_17_x86_64 --python-version 3.11 --implementation cp --abi cp311 --dest "$root/wheels-cp311-linux" -r $requirements
# 在临时副本 services/face-auth 下：
& $runner -B -m pytest -p no:cacheprovider --basetemp "$work/pytest-tmp" --junitxml "$work/junit.xml" -q tests
```

安装、依赖一致性与 Linux wheel 解析均退出 0。其中未下载模型；下载项为 Python 软件包。Pytest 使用本地数据和 TestClient，无公网 HTTP、无服务对外监听，不运行 Docker。

| E1 测试文件 | 通过 | 失败 | 错误 | 跳过 |
| --- | ---: | ---: | ---: | ---: |
| test_assets.py | 33 | 0 | 0 | 0 |
| test_ingress.py | 58 | 0 | 0 | 0 |
| test_vision.py | 22 | 0 | 0 | 0 |
| test_http_contract.py | 27 | 0 | 0 | 0 |
| **合计（pytest 退出 0，1.73 s）** | **140** | **0** | **0** | **0** |

本机证据：仓库外临时测试目录中的 `pytest.log`、`junit.xml`，未纳入 Git。测试依赖沿授权使用 httpx，Starlette 报一条 TestClient 兼容性弃用提示；无测试失败。

## 验证覆盖与限制

- **资产**：严格 JSON、重复键、清单/版本/角色、精确字节和流式 SHA-256 的成功与失败；损坏输入由真实 ORT 映射为安全类别，只允许实际 CPU 会话。测试在内存执行无参数 Identity 图，并用同一运行时验证未授权旁路张量文件被拒绝；这不是检测模型或人脸识别。Windows 当前账户不具备创建符号链接权限（WinError 1314），越界符号链接场景用模拟 lstat，且测试断言不打开链接或目标；路径穿越、不合法文件名与普通文件检查实际执行。最终应在部署环境复核实际链接与挂载。
- **输入**：保序 3～8 帧，增量累计字节、单帧边界、13 个禁入字段、重复/未知字段、假或坏 JPEG、超尺寸 SOF 解码前拦截与无 spool。没有采集/写入真人图像；测试中的无效 protobuf 和合成数据仅存在临时测试环境。
- **视觉**：单脸/多脸与拒绝分类，模糊、曝光、面积与裁切，112×112 对齐、粗姿态排序、严格维数/有限值/单位范数，合法模型原始向量才允许归一化。没有测得真人准确率/误受率/误拒率、CPU 主机性能或 PAD 指标。
- **HTTP**：使用 R00 Schema/fixture 对照 health、ready、四类 notReady、三个目的的替身 PASS 及九种 REJECT。覆盖鉴权不读体、过载拒绝、版本冲突和默认无 PAD 失败关闭。鉴权失败直接空 401；必须在读体前拒绝的 503（未就绪/并发耗尽）不能取 multipart requestId，使用 `srv-…` 服务端 ID；JSON 形状符合 Schema，但 ID 不做请求回显。Java 按 R00 校验时仍应失败关闭映射公开 503。建议指挥方在推进真实联调前明确这一传输边界，R01 未修改 R00 契约或夹具。

改动只有 `services/face-auth/` 和本文；原有 `.gitignore`、`scripts/windows/start_all.bat`、`.agent-teams/` 现场保留。未改 Java、前端、OCR/RAG、数据库、R00 契约和指导材料；未提交、推送或切换分支。恢复时先停用隔离服务，按授权处置新增内容或恢复已审核的版本；本轮没有运行时或库表变化需要逆转。
