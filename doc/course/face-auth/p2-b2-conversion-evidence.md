# P2-B.2 云端来源核验与转换停工证据

**最终状态（2026-12-07）：** v1 等价性复验因阈值上侧覆盖不足维持 FAIL（§7）；经批准的 v2 均匀加密复验、四模型静态检查和生产依赖烟测随后通过（§8）。gem 已独立复核四份资产并在云端只读落位（§9）。P2-C 使用同一组资产在云端回环部署，启动和后续验证见 [P2-C 推理运行证据](p2-c-runtime-verification-evidence.md)。合成结果不替代真人 PoC-01/02，不构成 G1 放行。

**来源完整性通过；转换停于 ZIP 门禁（退出 42）。** 两份固定 MiniFASNet 原件的长度和 Git blob SHA-1 均与上游一致，但都不是本轮准入规程要求的 ZIP 容器。没有反序列化、模型推理或 ONNX 导出。四角色联合可加载性及等价性保持 `BLOCKED`。

- 施工基线：`personal/walker/face-auth/p2-b-model-admission` @ `5ff9704bd99dbaf7ea3f01fded4e7fcaa1d52dad`。按 [P2-B.1 §4](p2-b-model-admission-evidence.md#4-minifasnet-转换与数值等价性验收设计尚未执行) 的冻结流程，在授权 Azure 主机开展非商业、私有隔离、无真人数据的核验。
- 取证时间：2026-12-07，原件核验结束 18:52:05、收尾复核 18:52:44（北京时间；云端 JSON 使用 UTC）。

## 1. SSH 与运行前核验

PowerShell 以 `ssh-keygen -F 20.247.49.90 -f <known_hosts>` 选取唯一 Ed25519 记录，并用 `ssh-keygen -lf - -E sha256` 核对指纹：`SHA256:Ap0EyLD8gSqbjC6f/bBFvLrOSzG4L1+VMMnK5YvR978`，与既定值一致。首次远端预检和后续两次只读探测均退出 `255`；带 `-v` 的探测表明 TCP/22 已建立，但远端在交换 SSH 标识和认证前断开，原因未证实。收到路径恢复通知后，在相同固定密钥与 `StrictHostKeyChecking=yes`、`IdentitiesOnly=yes`、`HostKeyAlgorithms=ssh-ed25519`、`UserKnownHostsFile` 条件下，经标准输入传递 `bash -s` 预检，退出 `0`。

| 项目 | 实测 |
| --- | --- |
| 主机 | `yixun-face-auth`，Ubuntu 24.04.5 LTS；内核 `7.0.0-1020-azure`；x86-64 |
| CPU | AMD EPYC 7763，2 vCPU，AVX2 和 FMA 均存在 |
| 内存与盘 | `MemTotal=3949032 KiB`，`MemAvailable=3391900 KiB`，Swap 0 B；可用盘 `29448527872` B，符合起跑线 |
| Docker 与端口 | Docker `29.10.1` (`c48360f`)，服务 `active`，容器 0；非回环只监听 TCP/22 |
| 基础目录 | `/opt/yixun/face-auth/models` 0755、root 所有、为空；`deploy`、`evidence`、`build` 为专用账户所有，0750 |

## 2. 云端原件核验

本机只发送源码字节，通过严格 SSH 在远端执行 [`fetch_originals.py`](../../../services/face-auth/tools/p2_b2_convert/fetch_originals.py)（`python3 -B -`，退出 `0`）。仅 GET 固定 URL，在远端限长写入，核验后以 0400 留存在 `/opt/yixun/face-auth/build/p2-b2/raw/`。以下是实际下载内容的散列，保留上游验证依据的算法区别。

| 原件 | 实测字节 | 实测文件 SHA-256 | 比对结果 |
| --- | ---: | --- | --- |
| `face_detection_yunet_2023mar.onnx` | 232589 | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` | 长度及 SHA-256 与上游 Git LFS 承诺一致 |
| `face_recognition_sface_2021dec.onnx` | 38696353 | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` | 长度及 SHA-256 与上游 Git LFS 承诺一致 |
| `4_0_0_80x80_MiniFASNetV1SE.pth` | 1856130 | `84ee1d37d96894d5e82de5a57df044ef80a58be2b218b5ed7cdfd875ec2f5990` | 长度及 Git blob SHA-1 `55a25b316ef33ced3925687007a31a5e306990db` 与上游树一致 |
| `2.7_80x80_MiniFASNetV2.pth` | 1849453 | `a5eb02e1843f19b5386b953cc4c9f011c3f985d0ee2bb9819eea9a142099bec0` | 长度及 Git blob SHA-1 `47c4af2023fb072c0f5b0e0ade4824053a0558e1` 与上游树一致 |

固定许可证文本也写入云端 `licenses/`（0400）：YuNet 1085 B，SHA-256 `c83b8120c50ccbd4c4f96edf53141bdd566ebb8f8e9227e415326aa1b1aba958`；SFace 11358 B，`cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`；Minivision 11340 B，`daf94bf1dc9cc5700fe5af2c7c0cbd1836e70d509ed78fd0bebef7432edee6fb`。

云端 `logs/raw_provenance.json` 记录 URL、提交、长度和散列（SHA-256 `d7149071ead56fcdf2077c4a6bd76aed2dbc22a3108edab7d4b1991400652976`）。收尾经远端 `python3 -B -` 重新计算四份原件的 SHA-256、检查目录和 `docker ps -a -q`，退出 `0`；脱敏回执 `logs/zip_preflight.json` 的 SHA-256 为 `cf250e51e52a825042b4374e67be542b3b632378adae704ee6247190f25ae554`。

## 3. 停工点与未执行项

远端在任何加载前以 Python 标准库执行只读检查：文件首四字节是否为 ZIP local header，以及 `zipfile.is_zipfile` 是否识别为 ZIP。V1SE 和 V2 两项均为 `false`，退出码 `42`。这证实固定原件不匹配已批准的 ZIP 专用链，无法进入条目与 `pickletools` 扫描；不能据此断言原件含恶意代码，也不能用源散列正确代替门禁。未调用 `torch.load`，未读取或执行 pickle 指令，未更换版本、来源、容差或安全规程。

- 公开索引在审查时列出 Linux x86-64 CPython 3.11 的 [Torch 2.15.0+cpu](https://download.pytorch.org/whl/cpu/torch/)、[ONNX 1.23.2](https://pypi.org/project/onnx/1.23.2/)、[ONNX Runtime 1.32.0](https://pypi.org/project/onnxruntime/1.32.0/)、[NumPy 2.2.6](https://pypi.org/project/numpy/2.2.6/)。PyTorch 的两项既定公告分别列出 [2.10.0](https://github.com/pytorch/pytorch/security/advisories/GHSA-63cw-57p8-fm3p) 和 [2.15.0](https://github.com/pytorch/pytorch/security/advisories/GHSA-v32g-mr63-3j83) 为修复版本。ORT 官方 GitHub 公告页未能核实。索引或公告调查不能代替目标机传递依赖解析、wheel 审计、安装和镜像构建。
- 因格式门禁先触发，未锁定或拉取基础镜像，未下载 wheel、生成依赖实测锁或构建镜像，生产依赖验证未执行。现有本地工具文件仅为准备稿，未上传冻结或执行模型，不能作为可运行或已经验收的转换链。
- 两份转换 ONNX 均未产生；无成品长度、SHA-256、IR/opset 或 CPU 加载结果。256 个基础张量组与 1040 个插值探测均未进行模型推理，边界覆盖、误差、argmax、决策翻转、watchdog 容器资源峰值与耗时均为**未测**，不是零。
- 收尾：`out/`、`verified/`、两个 wheelhouse 均 0700、0 项；`models/` 0755、0 项；容器 0。原始资产和脱敏日志保留，未生成运行清单，未启动 HTTP 服务，未进入 P2-C。

**证据判定：** E0 为工具和来源审查；隔离主机上的实测只证明来源完整性与格式拒绝，不能计为 E2 转换、合成等价或生产容器自检通过。CP/G 门禁没有变化。若要继续，由 gem 和 walker 先复核新的安全路线或取得权利方提供且可重新核验的合规格式资产，另行审批后再执行；不得自动启用备选或降级。

## 4. 本地收尾

| 检查 | 结果 |
| --- | --- |
| `git --no-optional-locks status --short --branch`；`git rev-parse HEAD`；`git diff --stat`；`git diff --check`；`git diff --cached --name-only` | 均退出 `0`；HEAD 与分支不变，无暂存项。除三份证据文档和工具准备稿外，只见原有本地改动。 |
| `git diff --exit-code -- src services/face-auth/app services/face-auth/requirements.txt services/face-auth/Dockerfile services/face-auth/model_manifest.template.json doc/course/face-auth/p2-b-sample-governance-plan.md`；受保护文件逐字节 SHA-256 对照 | 退出 `0`；受保护文件未改，`MODEL_ASSETS.md` 的运行时清单段落与 HEAD 一致。 |
| `python -B -` 静态检查 AST、JSON、相对链接、末尾空格、工作区文件 | 复核退出 `0`；首次按文件名泛查把 20 份既有 issue78 导出报告 `manifest.json` 误计作模型文件，复核了路径和结构，未改动这些文件。未见模型、wheel、私钥或真实模型运行清单。 |
| `bash -n services/face-auth/tools/p2_b2_convert/run_with_watchdog.sh` | 退出 `0`，仅验证语法，未执行容器。 |
| 在 `services/face-auth` 使用既有目录外 venv 执行 `python -B -m pytest -q -p no:cacheprovider` | 退出 `0`，230 通过；1 条 Starlette TestClient 弃用提示。既有单测结果不替代四角色真实模型自检。 |

留作下一轮审查的本地准备稿（均未作为冻结后的云端转换输入）：

| 准备文件 | SHA-256 |
| --- | --- |
| `Dockerfile.convert` | `15a96b99784f3af7d2527d95cbe0673fec4c53cc614eddcb6477daff869c6e30` |
| `equivalence_spec.json` | `dd7a13ca66feb0c667c2fc2c43da2398ddfb299aaf20e92b506f1292c3d20092` |
| `fetch_originals.py` | `213ca692afa2716f2746282a7ab7551acc7e8a1b80b5712f069decb79183f611` |
| `lock_wheelhouse.py` | `2f6ec140f079babb9b9a86437b111e97d384a7add03567406396271f3e0f0b92` |
| `minifasnet_arch.py` | `8e607dc018e354ae62cef6551d0d6ef0e8f641cf2fef28efc46205089e0629f4` |
| `run_with_watchdog.sh` | `7e23e53ea90979bf7cd2dc8f0523d20af93c17429c50c88f73eb6d0b5e5a686e` |

仅来源下载脚本已在云端执行，未加载模型。转换入口、等价性执行器及生产依赖验收脚本未完成冻结或上线验收。

## 5. 方案 A：固定原件的 legacy 五流准入

第 1–4 节保留首次 `BLOCKED_CHECKPOINT_NOT_ZIP` 历史，不用后续结果替换。gem 复核前 16 字节后，小 g 对照 [PyTorch v2.15.0 序列化实现](https://github.com/pytorch/pytorch/blob/v2.15.0/torch/serialization.py)，与 walker 批准仅对本页两份确切原件增加 legacy 五流准入。原 ZIP 默认、受限加载、等价性门槛及落位限制均继续适用。

本机既有外部 venv 运行 `python -B -m pytest -q -p no:cacheprovider services/face-auth/tools/p2_b2_convert/test_legacy_audit.py`，退出 `0`、28 通过。使用纯合成字节，覆盖标量/多维张量、截断、禁止 opcode/全局符号、索引和长度不闭合、非法前缀、错误来源散列、ZIP/TAR/未知格式、尾随数据和非普通文件。审计器不调用反序列化器，不导入 PyTorch。

已按原 Ed25519 指纹重新验证连接，经严格 SSH 将审计脚本字节送到远端 `python3 -B - raw/4_0_0_80x80_MiniFASNetV1SE.pth raw/2.7_80x80_MiniFASNetV2.pth`，退出 `0`。原 `logs/raw_provenance.json` 和 `logs/zip_preflight.json` 经 `sha256sum -c` 与上节散列完全一致。新回执 `logs/legacy_audit.json` SHA-256：`0d81faa11cf111a58aea41777283a049774e4981511082740b1864d0033d8102`。

| 角色 | 5 个流结束偏移 | storage 数 / 计数头 B / 数据 B | 精确 EOF |
| --- | --- | --- | ---: |
| V1SE | 15、21、137、66383、74506 | 370 / 2960 / 1778664 | 1856130 |
| V2 | 15、21、137、59410、66669 | 334 / 2672 / 1780112 | 1849453 |

两份均为 Pickle protocol 2、序列化协议 1001、小端，`short=2/int=4/long=4`。每个 storage 的原始记录使用 PyTorch 固定 8 字节 int64 计数头，与 C `long` 的声明尺寸不同。两份的实测 opcode 集合相同：`APPENDS BINGET BININT BININT1 BININT2 BINPERSID BINPUT BINUNICODE BUILD EMPTY_DICT EMPTY_LIST EMPTY_TUPLE GLOBAL LONG1 LONG_BINGET LONG_BINPUT MARK NEWFALSE NEWTRUE NONE PROTO REDUCE SETITEM SETITEMS STOP TUPLE TUPLE1 TUPLE2`。全局符号只在第 4 流出现：`collections.OrderedDict`、`torch.FloatStorage`、`torch.LongStorage`、`torch._utils._rebuild_tensor_v2`。审计只对其作抽象解释。

实际拉取的 Linux amd64 基础镜像是 `docker.io/library/python@sha256:807598ca5fc229ee3c3df79960185d05138befcd43ebc337d0a0ac3d19612285`（CPython 3.11.18）。云端两套 `pip download --only-binary=:all:` 都退出 `0`，日志 `logs/wheels-convert.log`、`logs/wheels-prod.log`。转换工具加用生产版 OpenCV，以便直接导入只读的冻结 PAD evaluator；生产环境的直接依赖维持原文件六项。PyTorch 两项指定公告复查；ONNX 官方公告及补充 [OSV 记录](https://osv.dev/vulnerability/GHSA-m4pr-6v3c-6fgr)显示 1.23.2 已验证不受所列样本影响。官方 ORT GitHub 公告页仍不可达；[OSV](https://osv.dev/) 精确版本查询 Torch 2.15.0、ONNX 1.23.2、ORT 1.32.0、NumPy 2.2.6、OpenCV-headless 4.13.0.92 均无命中。这是查询结果，不是零漏洞证明。

| 环境 | 实测锁文件 SHA-256 | 构建 Image ID |
| --- | --- | --- |
| 转换（18 wheels） | `01fb6d127481a6905c5091cb76da5ff6627bdc61982c614c727a41f76ca58e25` | `sha256:b01f9e444483c2022a5071a2463da7cb1a6307d0070044cd45d6dbc7de624b2f` |
| 生产验证（21 wheels） | `a72a4fde93708381371f67c488b9fc64a8b9889aaa8ebda303721a2aed611f99` | `sha256:ef17995c1476befcd8ab97b8c996dde417c4ff43fec62961f670fbc46f2c7de3` |

完整版本、文件名与内容散列见 [转换锁](../../../services/face-auth/tools/p2_b2_convert/requirements-convert.lock)及[生产验证锁](../../../services/face-auth/tools/p2_b2_convert/requirements-prod-verify.lock)。同一基础镜像以 `docker build --pull=false --platform linux/amd64 --network=none` 分别构建；`pip install --no-index --only-binary=:all: --require-hashes` 和 `pip check` 均退出 `0`，镜像默认用户均为 `10001:10001`。构建日志保留在 `logs/image-convert.log` 和 `logs/image-prod.log`。

**方案 A 停工点：步骤 2 实装版本核验，退出 43。** 在短命、无网、只读、非 root 转换镜像中，以 `importlib.metadata.distributions(name=...)` 逐包比对唯一版本，发现 `setuptools==84.2.1` 与镜像原有的 `79.0.1` 共存。日志 `logs/env-convert.json`（SHA-256 `8d5b2c0ca372ba39ed92275c1728cac0bbf4e32f5125b59370917eb1232c3097`）。这表明当前镜像未满足依赖唯一锁定，尽管 `pip check` 没有报错。保留失败镜像及日志；按本轮硬停工规则未改锁、未重建、未越门禁。建议下一轮在同一锁和基础 digest 下安装到不继承系统包的空 venv，再重新核验每项锁定依赖的唯一版本和本地库加载。

步骤 3–6 未启动，无冻结后的云端运行散列、无 `torch.load`、转换产物、等价性覆盖或误差数据、watchdog 实测、生产模型加载与负例结果。未生成运行时清单。严格 SSH 收尾检查退出 `0`：首次两个回执和新五流回执均仍匹配；`out/` 和 `verified/`（0700）、`models/`（0755）各 0 项，`docker ps -aq` 为空。真人 PoC-01/02、P2-C 与 CP/G 状态不变。

### 方案 A 本地文件核对

既有外部 venv 运行 `python -B -m pytest -q -p no:cacheprovider tests tools/p2_b2_convert/test_legacy_audit.py`（目录 `services/face-auth`），退出 `0`：原有 230 项 + 新增静态审计 28 项，合计 258 通过；1 条既有 Starlette 弃用提示。下表是本地审阅散列，不能视为步骤 3 的云端执行冻结记录。

| 本地文件 | SHA-256 |
| --- | --- |
| `audit_legacy_checkpoint.py` | `487043f8fe9291ca20ef1309da7b69d60dfe079ea1745fe56eb4b0c3778a45e3` |
| `convert_minifasnet.py` | `a0d8b49a5ed49074eac8903bf939871037b184de445f2a49ce3ffe4afa5f13dd` |
| `Dockerfile.convert` | `15a96b99784f3af7d2527d95cbe0673fec4c53cc614eddcb6477daff869c6e30` |
| `equivalence_spec.json` | `dd7a13ca66feb0c667c2fc2c43da2398ddfb299aaf20e92b506f1292c3d20092` |
| `fetch_originals.py` | `213ca692afa2716f2746282a7ab7551acc7e8a1b80b5712f069decb79183f611` |
| `lock_wheelhouse.py` | `2f6ec140f079babb9b9a86437b111e97d384a7add03567406396271f3e0f0b92` |
| `minifasnet_arch.py` | `8e607dc018e354ae62cef6551d0d6ef0e8f641cf2fef28efc46205089e0629f4` |
| `requirements-convert.lock` | `01fb6d127481a6905c5091cb76da5ff6627bdc61982c614c727a41f76ca58e25` |
| `requirements-prod-verify.lock` | `a72a4fde93708381371f67c488b9fc64a8b9889aaa8ebda303721a2aed611f99` |
| `run_with_watchdog.sh` | `2e9e57cce6f599086d57a379f0cd93649134cffddcfbfd07c7b9f314107b1879` |
| `test_legacy_audit.py` | `f4b506c6b4150ded68714bdcb0f935f92caf941cc3ff70d7be93d94fa264056f` |
| `verify_equivalence.py` | `2f57210408f07867fbc4fee5c375d94bb4eee618c76d0f789ffc918b8d9154aa` |
| `verify_prod_onnx.py` | `190833c2fbe053f34a4f3617290149fd684ffa8742c1a71c2f63c700bd974269` |

## 6. 方案 A 定向返工：干净 venv 通过，V1SE 加载前停工

**2026-12-07 实测结论：步骤 2、3 通过；步骤 4 的 V1SE 在 `torch.load` 前以 `TORCH_USER_GLOBALS_PRESENT` 拒绝。** 首次 ZIP 拒绝、五流审计及退出 43 的历史全部保留，未修改原件、权重散列、候选工具版本或等价性门槛。

### 干净 venv 与预运行冻结

在同一 Linux amd64 基础镜像 digest 上，以 `python -m venv --without-pip /opt/venv` 创建不继承系统包的环境，通过基础 pip 的 `--python /opt/venv/bin/python` 离线安装，原两个 wheelhouse 与锁文件未改。两次 `docker build --pull=false --platform linux/amd64 --network=none`、带散列的离线安装、`pip check` 和独立实装探针均退出 0。探针在 `/opt/venv/bin/python` 下与锁文件比较完整分发名称及版本集合，同时做原生库导入，不加载模型。

| 镜像 | 新 Image ID | 实装与原生导入 | 新回执 SHA-256 |
| --- | --- | --- | --- |
| `p2b2-convert:venv` | `sha256:f6d013c75ad3ef39e2bd4c3ee199e51d2ab1b72fc34ba9e691f818ca259060eb` | 18/18，无多余或重复版本；CPU Torch 2.15.0+cpu、ONNX 1.23.2、ORT 1.32.0、NumPy 2.2.6、OpenCV 4.13.0 导入通过 | `logs/env-convert-venv.json`: `9ed1f96711c35abb4517f3eb7d29558ac05a6f4e7c2dfd469914c7ef19ee8a8b` |
| `p2b2-prod-verify:venv` | `sha256:5f5964dff65b51c0269837288846bfacfb0e595e9edc0ec5298a8e1d5356fc04` | 21/21，无多余或重复版本；ORT、NumPy、OpenCV 导入通过，无 Torch 或 ONNX 工具包 | `logs/env-prod-venv.json`: `b95db18dda7c12828130bd315d2bd954c375f4054664e200bf617ef04cd8f61b` |

两镜像均实测 `cv2.setLogLevel` 不存在。生产验收脚本改为导入前设置 `OPENCV_LOG_LEVEL`，再按可调用性决定是否调用旧 API；未改生产应用。watchdog 直接调用新 venv 解释器。首次模型调用前按本地逐文件 SHA-256 上传并逐件复核，冻结 `tools-a/`（13 个文件）和 `service-a/`（10 个应用文件），文件 0400、目录 0500，容器以只读方式挂载。两份冻结回执：

- `logs/plan-a-tools.sha256`：`a3df49c7199e701c0288bf0907035adab7d9c9bb313b1dfe7c4bdd84d0549f10`（退出 0）。
- `logs/plan-a-app.sha256`：`96f36dab88394215ecf88e22f8e6cb22549e40d413b1a31ce8d0954471281a03`（退出 0）。

上节本地散列除下列三项外均与本次冻结工具一致：

| 本次修改 | 新 SHA-256 |
| --- | --- |
| `Dockerfile.convert` | `04a51b1ed679d83a7d148a6b5887cdbc13e9dc1d03a884d8aa582335e7b9a90a` |
| `run_with_watchdog.sh` | `423ad87b445bb165e23489048c5fb5b13da0693c52da97de92d4240caeb74c1b` |
| `verify_prod_onnx.py` | `d93a25b364ccf09d81ccc1c86c5938de4435dd664c1dcfcf2b9881ccb405ab6a` |

### V1SE 首次隔离运行

`bash tools-a/run_with_watchdog.sh convert-v1se` 使用上述新转换镜像、只读冻结挂载和 `TORCH_FORCE_WEIGHTS_ONLY_LOAD=1`。wrapper 与容器均退出 1，脱敏码 `TORCH_USER_GLOBALS_PRESENT`。冻结脚本先对输入快照通过静态审计，再导入锁定 CPU Torch；检查 [`torch.serialization.get_safe_globals()`](https://github.com/pytorch/pytorch/blob/v2.15.0/torch/serialization.py#L257) 返回非空即拒绝。失败回执没有枚举符号，当前证据不能断定其注册来源，也不能说是 checkpoint 被加载后注册的。未清除或更改列表、未调用 `torch.load`、未重试。请 gem 复审后决定是否在同一无模型挂载镜像做只读的导入和注册来源诊断；未经审批不得更改检查。

| 失败留档 | SHA-256 |
| --- | --- |
| `logs/convert-v1se.D36gFyn2.container.log` | `3a120ebd6b2816b90d2f7389cf95f496d63dee7ca728b2f41b94f6b70dfcd8bd` |
| `logs/convert-v1se.D36gFyn2.state.json` | `620cd0413a875cdf0fb87eb618e9576c01a2050eceeaa296fc8143628ee81565` |
| `logs/convert-v1se.D36gFyn2.resources.csv` | `afac18223ccc9fc851a46d0f3150789dfed2cfadf66373c317079535f6a68bf7` |

容器起止约 1.97 秒，`OOMKilled=false`。两次 watchdog 样本记录 CPU 累计用时最高 1201231 μs、cgroup 内存最高 147795968 B、RSS 最高 205016 KiB、宿主可用内存最低 3155820 KiB、盘可用最低 20076167168 B；未触发资源停止线。这些只覆盖加载前失败短程，不能作为完整转换性能。V2、等价性、结构自检、生产四角色与负例、产物散列及 1040 探测覆盖均未执行或未产生。

收尾严格 SSH 退出 0：`docker ps -aq` 空；本次输出目录只有 `FAILED` 标记，`verified/`（0700）和 `models/`（0755）仍均 0 项。同一收尾命令对 `raw_provenance.json`、`zip_preflight.json`、`legacy_audit.json` 和 `env-convert.json` 作 SHA-256 核对，四项与原值一致。CP/G 保持不变，未进 P2-C。

## 7. 第二轮定向返工：转换通过，阈值上侧覆盖不足

**2026-12-07 实测：步骤 3、4 通过；步骤 5 退出 1（`THRESHOLD_COVERAGE_INSUFFICIENT`）。** 两个固定原件已使用安全加载路径导出，合成数值/决策比较均满足既定容差；第二个边界区间仅 4 个不同探测 ID，未达到至少 5 个的门限。因此整个预注册验收仍为 FAIL，步骤 6 未执行。

### 误判诊断和重新冻结

gem 在同一转换镜像、零模型挂载下确认：上轮非空列表来自 PyTorch 2.15.0 自身的 [`torch/distributed/device_mesh.py`](https://github.com/pytorch/pytorch/blob/v2.15.0/torch/distributed/device_mesh.py) 注册，只含 `torch.distributed._mesh_layout._FlatLayout` 与 `torch.distributed._mesh_layout._MeshLayout`。此次只修改转换器的判定：仅允许这两个完全匹配模块名和限定名的类对象，拒绝其他模块、符号、非类对象和重命名元组；不改变 PyTorch 注册表、加载器或白名单。云端两份原件历史五流审计的全局符号仍只有 `collections.OrderedDict`、`torch.FloatStorage`、`torch.LongStorage`、`torch._utils._rebuild_tensor_v2`，无两种布局类。本地使用隔离的纯 Python 模拟验证了 6 个接受/拒绝对照，没有导入 Torch 或加载模型。

以严格 SSH 核验并重冻结退出 0：保留旧源 `tools-a/` 和上轮全部回执，将旧工具清单字节原样归档为 `logs/plan-a-tools.pre-mesh-fix.sha256`（`a3df49c7199e701c0288bf0907035adab7d9c9bb313b1dfe7c4bdd84d0549f10`）。新树 `tools-a-mesh/` 共 13 项，文件 0400、树目录 0500；仍只读挂载。新 `logs/plan-a-tools.sha256` SHA-256：`1026b02ed3b260719366f98382b11516b081463a0c6857e3a408f4442e51b6c5`；10 项冻结应用未变（总清单 SHA-256 `96f36dab88394215ecf88e22f8e6cb22549e40d413b1a31ce8d0954471281a03`）。13 项中仅 `convert_minifasnet.py` 改为 `10e162e9a8b85cac3ea0f9be8c79aef9c8adf1ef9eb81e35b8f5ed8985ebfc0a`。规范仍是 `dd7a13ca66feb0c667c2fc2c43da2398ddfb299aaf20e92b506f1292c3d20092`，沿用上节两个通过 venv 核验的不可变镜像及原锁，没有新拉取、重建或调整容差。

### 串行转换实测

分别经冻结 watchdog 的 `convert-v1se`、`convert-v2` 入口，`TORCH_FORCE_WEIGHTS_ONLY_LOAD=1`，原件静态复核后仅 `torch.load(..., map_location="cpu", weights_only=True)`，按精确状态键和张量形状/dtype/有限性复核后 `strict=True`，CPU eval，退出均为 0。随后检查导出内容无外部张量、无非默认域或未批准节点，并通过 `onnx.checker.check_model(..., full_check=True)`。两份均为 IR 8 / opset 17、输入 `images` float32 `[1,3,80,80]`、输出 `logits` float32 `[1,3]`。以下只是在 `out/` 留作审核的 0400 产物。

| 角色 | 产物 B / 节点数 | SHA-256 | 云端输出及摘要 |
| --- | --- | --- | --- |
| V1SE | 1742705 / 117 | `6be38f400148acbdcab7dd8f0bea0896f109421104b1c8cb50b4afd4d01397e5` | `out/convert-v1se.x992ruNX/minifasnet_v1se.onnx`；`logs/mesh-convert-v1se.json`：`495be0fa021fdf14f92040b475b12213114b41e97356a14a7c49a06604d531b0` |
| V2 | 1743537 / 99 | `be6bcfaf3761382444f15cde7a8291692be51d63a24f85c0d02ee27857bde7fe` | `out/convert-v2.4hS82uzk/minifasnet_v2.onnx`；`logs/mesh-convert-v2.json`：`b88f6bfdffa997c76b880b6a016f3d378bba1aaccf11714da8ea9aeeb9d940e7` |

### 冻结合成等价性实测

经 watchdog 的 `equivalence` 入口，将两路 Torch CPU eval 对照 ORT `1.32.0` `CPUExecutionProvider`（2/1 线程）。各角色实际跑满 `256+1040=1296` 个样本、各有 1040 个互异探测张量，融合对照 1296 对。逐元素 logit 容差均通过，最大绝对误差为 `2.2411346435546875e-05`（全局门限 `2e-3`）；单路及融合概率差均低于 `2e-4`。两个角色及融合的 argmax 不一致均 0，生产 PAD 判定翻转 0，非有限值 0。融合只定义概率，不定义融合 logits。

| 比较 | 最大绝对 logit 差 | 最大绝对概率差 | Torch float32 与生产 float64 Softmax 最大差 |
| --- | ---: | ---: | ---: |
| V1SE | 1.3113021850585938e-05 | 4.584210712144099e-06 | 1.2594848852742757e-07 |
| V2 | 2.2411346435546875e-05 | 3.9043557188422895e-06 | 1.235953864808792e-07 |
| 等权融合 | 不适用 | 2.9275417592344866e-06 | 不适用 |

| 独立探测覆盖 | 实际 / 要求 | 判定 |
| --- | --- | --- |
| `[0.64,0.65)` | 6 / ≥5：`probe-18-17`、`probe-28-01`、`probe-29-24`、`probe-30-11`、`probe-33-08`、`probe-40-14` | PASS |
| `[0.65,0.66]` | 4 / ≥5：`probe-02-15`、`probe-20-20`、`probe-33-09`、`probe-33-17` | FAIL |

容器和 wrapper 均退出 1，`logs/equivalence.lD85arTX.container.log` SHA-256 为 `873b2b185298590197155b4e623aaa6f6f6e78d436d0dc66276cdf91a255eb70`；`.state.json` 为 `20ae0a5a758e2a0b9c2a588d001b0190eda2f14df262f0bea02fee186d6aa6f4`。未补样、重跑或更改区间。表中结果只适用于受控合成比较，不能推断真人识别或活体准确率。

### 实测资源与收尾

下列为每秒采样峰值或最低余量，不保证捕捉两次采样间的瞬时峰值。三个容器均无 OOM、未触发 watchdog 资源停止线，结束后已删除。

| 运行 | 样本数 / 耗时 s | 累计 CPU 采样最高 μs | cgroup 最高 B / RSS 最高 KiB | 宿主可用内存最低 KiB / 盘最低 B |
| --- | --- | ---: | --- | --- |
| `convert-v1se.x992ruNX` | 3 / 2.882071 | 2302354 | 174997504 / 253080 | 3115264 / 20075986944 |
| `convert-v2.4hS82uzk` | 3 / 2.829677 | 2320159 | 172032000 / 253352 | 3121108 / 20074209280 |
| `equivalence.lD85arTX` | 84 / 89.690664 | 171144774 | 241135616 / 323320 | 3044992 / 20065206272 |

三份 `.resources.csv` 的 SHA-256 依次为 `5ea0bcd4d9a9c7a33259879227fb586fefc40726753d4d8b7aa8df035a4d41ad`、`f4590a2741253d8813c07e23b6c91e021613469d8a885c8f6ed3b71745fb7e8c`、`e2cfe9f646f58a82fcb8229582e76815e9d7eed5f253621d31c0a805a8caa18a`。严格 SSH 收尾退出 0：原始回执、历史退出 43 回执、两个 venv 回执及上轮失败三件日志散列全匹配。未运行四角色生产自检、未跑其符号链接/散列/字节/缺角色负例；`verified/` 和 `models/` 均 0 项，`docker ps -aq` 为空。未改变 CP/G，不进 P2-C。需 gem 复核本次失败证据，任何新一轮预注册须另行审批，不能用于将本次结果改记为通过。

本地从 `services/face-auth` 用既有仓库外 venv 执行 `python -B -m pytest -q -p no:cacheprovider tests tools/p2_b2_convert/test_legacy_audit.py`：退出 0，258 通过，1 条既有弃用提示。受保护文件和 HEAD 保持不变。

## 8. v2 均匀加密复验与四角色生产依赖验收

**2026-12-07 实测：v2 等价性、四角色 ONNX 静态检查与纯生产依赖 CPU 烟测均通过，容器和 watchdog 分别退出 0。** 四份资产仅在云端 `build/p2-b2/verified/` 等待 gem 独立复核，未落位、未启动服务、未进入 P2-C。§7 的 v1 `FAIL`（`THRESHOLD_COVERAGE_INSUFFICIENT`）不变。v2 是针对 v1 覆盖不足的预注册均匀加密复验，不是独立盲测；互异张量对只说明内容去重，数量不等于统计独立样本量。此次验证不替代真人 PoC-01/02。

### 冻结、原件与复验规则

本地分支 `personal/walker/face-auth/p2-b-model-admission` 保持在 `5ff9704bd99dbaf7ea3f01fded4e7fcaa1d52dad`。SSH 连接前校验 Ed25519 指纹 `SHA256:Ap0EyLD8gSqbjC6f/bBFvLrOSzG4L1+VMMnK5YvR978`，启用严格主机密钥检查。运行前逐件核对四个原件和 §7 两份 ONNX 的字节数、SHA-256，全部匹配；未重新转换，未重拉或重建镜像，沿用 §6 的两个不可变 venv 镜像（转换 18/18、生产验证 21/21）。

- 旧 `logs/plan-a-tools.sha256` 已原样归档为 `logs/plan-a-tools.v1-equiv.sha256`（`1026b02ed3b260719366f98382b11516b081463a0c6857e3a408f4442e51b6c5`）；`tools-a/`、`tools-a-mesh/` 未改。
- 新 `tools-a-v2/` 有 14 项，文件 0400、目录 0500；全部 14 项与本地逐文件核对。新工具清单 SHA-256 `4867264dd82efa14fd576a18928853a96d0d27814b82d03e477eb0ef2294ccfe`；10 项应用源与本地相符，应用清单 SHA-256 仍为 `96f36dab88394215ecf88e22f8e6cb22549e40d413b1a31ce8d0954471281a03`。
- `equivalence_spec.json` v1 未改（`dd7a13ca66feb0c667c2fc2c43da2398ddfb299aaf20e92b506f1292c3d20092`）。新增 v2 规范 SHA-256 `c04383ce47bdb9e651b1c0b715d8955392391433fb03d10c3cfb2586eb5a0ff9`；更新的验证器 SHA-256 `212e5938e78b36f815a792ca09e171227a2c50ffc0100690ea680d6dfe8b0123`。
- 两版沿用同一 PCG64 种子 `20261207`、角色步幅、256 个基础样本及全部 20 个端点和 40 对组合。每对端点由 26 步均匀加密为 52 步，`a=step/53`，无自适应选点。验收容差和两个区间各 ≥5 的门槛不变。新增对每个命中 ID 所对应的两路张量（规范化小端 float32 C 序）做 SHA-256；每侧命中 ID 数须与互异张量对指纹数相等。

### v2 实测

经 `run_with_watchdog.sh equivalence` 调用两个已锁定原件与 ONNX，在转换镜像中用 `--spec /tools/equivalence_spec_v2.json --spec-sha256 c04383ce47bdb9e651b1c0b715d8955392391433fb03d10c3cfb2586eb5a0ff9`。两路各比较 2336 个样本（256 基础 + 2080 插值，各角色 2080 个互异探测），融合比较 2336 对。逐元素 `|Δ_logit| ≤ 2e-4 + 1e-4 × |ref|`、全局绝对 logit 差 ≤ `2e-3`、单路与融合各类概率差 ≤ `2e-4` 均通过；两路与融合 argmax 不一致均 0，冻结 `pad_r02` 决策翻转 0，非有限值 0。

| 比较 | 最大绝对 logit 差 | 最大绝对概率差 | Torch float32 与生产 float64 Softmax 最大差 |
| --- | ---: | ---: | ---: |
| V1SE | 0.000021219253540039062 | 0.0000038789199137134744 | 1.3066734805278202e-7 |
| V2 | 0.000022411346435546875 | 0.000004180020413468988 | 1.2536520532790973e-7 |
| 等权融合 | 不适用 | 0.0000029275417592344866 | 不适用 |

| 区间 | 命中 ID / 互异张量对 | 全部命中 ID |
| --- | ---: | --- |
| `[0.64,0.65)` | 11 / 11 | `probe-02-29`、`probe-07-04`、`probe-15-16`、`probe-17-28`、`probe-29-47`、`probe-30-14`、`probe-33-15`、`probe-33-16`、`probe-33-17`、`probe-33-34`、`probe-36-26` |
| `[0.65,0.66]` | 8 / 8 | `probe-09-17`、`probe-17-18`、`probe-18-33`、`probe-20-39`、`probe-31-04`、`probe-33-18`、`probe-33-19`、`probe-40-28` |

完整 JSON 保留每个命中 ID 的两路张量 SHA-256。`logs/p2-b2-v2-equivalence-receipt.json` SHA-256：`c6b32339847e8ff2491b3025419a1653e5942984e8eb88b295e6b639fe96a4a8`。

### 步骤 6：静态自检、CPU 加载与失败关闭

使用 `stage-s6/` 只读输入，四资产按固定实测值逐件校验。`stage-s6/reviewed-models.json` 的审核 ID 为 `p2-b2-plan-a-v2-20261207`，SHA-256：`85f369c4772dd6e91e73e9f29aa1741981913af7ceb924c691145002854be69a`。

- 通过转换镜像的 `run_with_watchdog.sh structure-check ... --check-onnx-only`：四份 ONNX 均为自包含文件，无外部张量引用，ONNX checker 全部通过；两份 PAD 另做 `full_check=True`，仍为 IR 8 / opset 17，图张量规格与 §7 一致。`stage-s6/onnx-static-receipt.json`（0400）SHA-256：`9e838c9bd691daf54e478a3e49958ba85dc58658b8ae2d0123129d1a9317df4a`。
- 通过纯生产镜像的 `run_with_watchdog.sh production-smoke ... --onnx-receipt /input/onnx-static-receipt.json`：核对静态回执绑定的四份字节。生产镜像没有 PyTorch、ONNX 检查包或 GPU 运行时；`AssetVerifier` 四角色会话均为 `CPUExecutionProvider`。YuNet OpenCV 适配器与 ORT 图输出、SFace 128 维输出及 L2 归一化、两个 MiniFASNet logits 与双路 PAD 融合均在纯合成输入下通过。
- Linux 容器 tmpfs 内的 4 项负例：符号链接 `MODEL_PATH_INVALID`，SHA-256 失配 `MODEL_HASH_MISMATCH`，字节数失配 `MODEL_SIZE_MISMATCH`，缺角色 `MANIFEST_INVALID`。每项均在初始化模型会话前拒绝；`logs/p2-b2-v2-production-smoke-receipt.json` SHA-256：`104f7b5a92b96a09ff313b04108520677d78d979672e0bffea9d6a69844bbbd0`。

### Watchdog 资源与日志

资源为每秒采样中观察到的最大值或最低余量，不是瞬时峰值；生产烟测仅采到 1 个运行点。壁钟由 Docker 容器起止时间计算，CPU 为采样到的最大累计值。三阶段未越线、无 OOM。

| 阶段 / 运行 ID | 样本数 / 壁钟 s | 累计 CPU 采样最高 μs | cgroup 最高 B / RSS 最高 KiB | 宿主可用内存最低 KiB / 盘可用最低 B |
| --- | --- | ---: | --- | --- |
| v2 等价性 `equivalence.aEOxP8sv` | 147 / 157.490625 | 303436903 | 210653184 / 325756 | 3065160 / 20057735168 |
| 结构自检 `structure-check.tW6jawim` | 2 / 1.365779 | 1225679 | 170217472 / 97240 | 3127648 / 20015243264 |
| 生产烟测 `production-smoke.M0D4x5UH` | 1 / 1.130576 | 105238 | 10518528 / 14688 | 3267612 / 20015190016 |

| `logs/` 文件前缀 | `.container.log` SHA-256 | `.state.json` SHA-256 | `.resources.csv` SHA-256 |
| --- | --- | --- | --- |
| `equivalence.aEOxP8sv` | `1fd41317692dd3e50795db6d8951fd8d4cc804b21948fce434c59eff7af6e99e` | `0f735afaf47b07a37e04bc16b4084203efd3f4d0b7e1938da93bbdf9be3ce460` | `3ab448105fdf1dfd032932e293fc3f9332c03223229dc18e8cf7bbdcb9da5962` |
| `structure-check.tW6jawim` | `9e838c9bd691daf54e478a3e49958ba85dc58658b8ae2d0123129d1a9317df4a` | `ff00099b05b1e6b3eb8d483dd07ac924d864fc768ddd7a6a39b116bbcdb8de94` | `9eb8bbc26b3328bf4ef152822cee69a5618b347252c16fbd46613be2b98fb83f` |
| `production-smoke.M0D4x5UH` | `c72157ab1e7923ef54bac9b62105cdfb3c5fce8e709bce525f1fadd2c61519fb` | `9b951c8fba0290e997b70d7c96d0815268a55dd2c947ecbdc06f91ad92e9fdea` | `0073e2005fb3f0f08979f3df523f8549c341dd08201a02dc020e460b271d7286` |

### 仅暂存待审

四份成品确认模式 0400，复制后重算散列，与以下审核值一致。`verified/` 目录模式 0700。

| `build/p2-b2/verified/` 文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `face_detection_yunet_2023mar.onnx` | 232589 | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |
| `face_recognition_sface_2021dec.onnx` | 38696353 | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` |
| `minifasnet_v1se.onnx` | 1742705 | `6be38f400148acbdcab7dd8f0bea0896f109421104b1c8cb50b4afd4d01397e5` |
| `minifasnet_v2.onnx` | 1743537 | `be6bcfaf3761382444f15cde7a8291692be51d63a24f85c0d02ee27857bde7fe` |

收尾 SSH 退出 0：从 `logs/plan-a-v2-history-before.json` 逐件核对的 86 个历史文件 SHA-256 全匹配（清单 SHA-256 `c0ff1c71e60a3e81f4ac59486f28c347fb508cb847c67d4c72a2727837e44b01`），包括 v1 失败日志、两版旧工具和全部原件。`docker ps -aq` 为空，非回环监听只有 TCP/22；`/opt/yixun/face-auth/models/` 与 `/opt/yixun/face-auth/evidence/` 各 0 项。等待 gem 独立验收后落位，并待小 g 远端终审；运行时清单模板仍为 `PENDING_VERIFICATION`。正式 CP 仍为 10/28 PASS，本次不改变 CP/G 状态。

本地用既有仓库外 venv 执行 `python -B -m pytest -q -p no:cacheprovider tests tools/p2_b2_convert/test_legacy_audit.py`（工作目录 `services/face-auth`）：258 通过，1 条既有弃用提示，退出 0。验证器 v1、v2 的 `--generate-only` 均退出 0，分别生成 1296 和 2336 个每角色样本，含 1040 与 2080 个每角色互异探测张量，值域 `[0,255]`，非有限值 0；本机未存放或加载权重。

## 9. gem 独立验收、云端只读落位与证据归档

**2026-12-07 实测：指挥 Agent gem 已完成本地与云端双侧独立核验、四份正式 ONNX 只读落位及脱敏证据归档，全项退出 0。**

1. **本地独立复核**：核对分支 `personal/walker/face-auth/p2-b-model-admission` 基线 `5ff9704bd99dbaf7ea3f01fded4e7fcaa1d52dad`；受保护业务/模板/治理文件 `git diff --exit-code` 退出 0；`equivalence_spec.json`（v1）未改，v1 与 v2 规范逐键对比仅变更 `spec_id`、`approval` 及均匀插值步数（`26→52`、`a=step/53`、`probe_count: 1040→2080`），种子 `PCG64(20261207)`、20 端点、40 端点对、256 基础样本及全部容差完全一致；`pytest` 258 passed（退出 0）；v1/v2 `--generate-only` 跨平台生成的 `id_tensor_stream_sha256` 与云端实测逐位一致（V1SE v2 `cca427970893ae5179af3b54251a3b78f4f406fb577db9f7e31cb8928786c7c4`，V2 v2 `34c107f7b354aa403c7cd9ee943dd7686e26967b9eb5293deaff7f0fe1ae7773`）；`services/face-auth/tools/p2_b2_convert/` 14 项文件与云端 `tools-a-v2/` SHA-256 逐一相等。
2. **云端独立复核**：严格 SSH 重核 `logs/plan-a-v2-history-before.json` 所列 86 个历史文件 `BAD=0`；独立解析 `p2-b2-v2-equivalence-receipt.json`（`status=PASS`、`failure_reasons=[]`、`comparable_pairs=2336`、重算 `[0.64,0.65)` 互异张量对 `11/11`、`[0.65,0.66]` 互异张量对 `8/8`）、`structure-check.tW6jawim.container.log`、`p2-b2-v2-production-smoke-receipt.json` 及三份 `.state.json`（均 `ExitCode=0`、`OOMKilled=false`）。
3. **云端只读落位（`/opt/yixun/face-auth/models/`，目录 `0755 root:root`）**：仅通过 `sudo install -o root -g root -m 0644` 将四份已验 ONNX 从 `build/p2-b2/verified/` 落位并逐件重算字节数与 SHA-256，全部精确匹配；**未放置 `manifest.json`**（运行时模板仍为 `PENDING_VERIFICATION`，留待 P2-C 获批后派生）：
   - `/opt/yixun/face-auth/models/face_detection_yunet_2023mar.onnx`（`0644 root:root`、`232589` B、`8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`）
   - `/opt/yixun/face-auth/models/face_recognition_sface_2021dec.onnx`（`0644 root:root`、`38696353` B、`0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79`）
   - `/opt/yixun/face-auth/models/minifasnet_v1se.onnx`（`0644 root:root`、`1742705` B、`6be38f400148acbdcab7dd8f0bea0896f109421104b1c8cb50b4afd4d01397e5`）
   - `/opt/yixun/face-auth/models/minifasnet_v2.onnx`（`0644 root:root`、`1743537` B、`be6bcfaf3761382444f15cde7a8291692be51d63a24f85c0d02ee27857bde7fe`）
4. **云端证据归档（`/opt/yixun/face-auth/evidence/p2-b2/`，目录 `0750 azureuser:azureuser`，文件 `0440`）**：共归档 40 个文件（`licenses/` 3 份官方许可文本 + `receipts/` 35 份全流程脱敏 JSON/CSV/SHA-256 历史与终验回执 + `promoted-models.sha256` SHA-256 `b1d8f722e2ff737979decee8f5fe406a9e4f0e22e8fa0ed476eba6e33398c928` + `archive-manifest.sha256` SHA-256 `e0110d93b6f34fc2dbcb51bd5c2f861d3b1a0691c07aabcf5602f3a48842b4d3`），确认目录内无任何 `.onnx`/`.pth`/`.whl`/私钥/`manifest.json` 或真人数据。
5. **收尾状态与边界**：`docker ps -aq` 为 0，非回环仅监听 TCP/22，根盘可用 `19930206208` B，宿主可用内存 `3253196` KiB、Swap 0。本阶段仅完成轨道一模型与合成核验并交付小 g 远端终审，不替代真人 PoC-01/02，不改变正式 CP（仍 `10/28 PASS`）与 `G0`–`G3` `BLOCKED` 状态，不提前进入 P2-C。
