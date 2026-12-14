# P2-B.1 模型资产准入审查证据

**2026-12-07 E0 口径修订：四个首选模型均为 `RECOMMEND_DOWNLOAD`；条件备选 `anti-spoof-mn3.onnx` 仍为 `BLOCKED`。** 邑循仅用于非商业专业工程实训课程研究、私有隔离测试和合成数据验证，不公开再分发原始或衍生权重，不接入真实人口数据库，不对外提供正式业务服务。商业使用、对外服务或公开再分发均须重新完整审查。模型资产许可和真人样本、跨境合规分别管理，不相互阻塞；真人样本准入及内地 → 香港 Azure 真人处理仍 `BLOCKED`。本轮未开机、未下载、未加载、未转换或部署权重。

- 首稿工程基线：`62961e394f4b437ffedc0ae1b9b3f92939a993ed`；增量修订基线：`personal/walker/face-auth/p2-b-model-admission` @ `78d708efe32d994bd51e648f4eb453b1a6a9d05c`。公共接口 v1.0 已冻结，P1 独立 MySQL 8.4 E2/E3 已验收，P2-A 已准备隔离 CPU 环境。R00–R06、P1、P2-A 均为既有证据，不是本轮复测。
- 证据范围：固定版本的公开源码、发布说明、许可证、上游提交/树/LFS 指针、问题讨论与本仓冻结代码。结论采用指挥 Agent gem 对 A/B/C/D 四路及关键一手资料的 **2026-12-07 独立交叉复核**。未连接 Azure，未请求下列权重二进制 URL，未下载、加载、转换、部署模型，未接触真人样本，也未生成运行时清单。
- 配套：[资产准入清单](../../../services/face-auth/MODEL_ASSETS.md) · [样本治理与跨境方案](p2-b-sample-governance-plan.md) · [F0 契约 §3–5](f0-construction-contract.md)。源码许可、指定权重及派生文件许可、训练数据权利分别记录。此次依据具体发布证据给出限定用途的权重准入建议；训练数据来源不确定性仍保留，不等于已经确认完整权利链或获得真人数据处理授权。

## 1. 四个正式角色的内部审查建议

| 角色 | 固定候选产物 | P2-B 内部建议 | 直接许可依据与保留记录的局限 |
| --- | --- | --- | --- |
| `yunet` | `face_detection_yunet_2023mar.onnx` | `RECOMMEND_DOWNLOAD` | 目录 README 和 MIT 明确覆盖权重；保留版权及许可。精确 checkpoint 与 WIDER Face、SCRFD `labelv2` 权利链未逐项确认。 |
| `sface` | `face_recognition_sface_2021dec.onnx`（FP32） | `RECOMMEND_DOWNLOAD` | 目录 README 和 Apache-2.0 明确覆盖权重，Zoo #318 维护者重申；保留许可。精确 FP32 权重的训练数据和上游授权链仍有证据缺口。 |
| `minifasnet_v1se` | `4_0_0_80x80_MiniFASNetV1SE.pth` → `minifasnet_v1se.onnx` | `RECOMMEND_DOWNLOAD` | 官方开源模型说明、根 Apache-2.0 与实际权重发布记录共同支持私有使用和安全转换；精确训练 run 和非公开数据权利链未确认。 |
| `minifasnet_v2` | `2.7_80x80_MiniFASNetV2.pth` → `minifasnet_v2.onnx` | `RECOMMEND_DOWNLOAD` | 同一官方发布和 Apache-2.0 依据支持私有使用、隔离转换；单独保留 V2 训练 run 与数据来源缺口，不能承接 V1SE 的散列或验收证据。 |

`RECOMMEND_DOWNLOAD` 为 P2-B.1 E0 内部建议，四项均限非商业课程私有隔离和合成验证、不公开再分发；MiniFASNet 还可在获准后做安全的私有 ONNX 转换。该建议不授权下载、不改变 CP/G 状态。进入 P2-B.2 必须经小 g 远端复核和 walker 明确书面放行；部署须四个角色同时通过核验并就绪，缺一不得降级。

### 散列和长度如何入账

| 字段 | 可证明什么 | 不能替代什么 |
| --- | --- | --- |
| Git commit SHA | 固定仓库、提交和树的版本；与路径一起定位资产记录 | 权重内容 SHA-256 |
| Git blob SHA-1 | Git 树内的 blob 对象标识，计算对象含 Git 头；对 LFS 文件仅标识文本指针 | LFS 大文件或普通文件的实测 SHA-256 |
| LFS `oid sha256` 和 size | 上游指针对目标内容承诺的预期 SHA-256、字节数 | 合法来源及下载后本项目实测 |
| OMZ SHA-384 和 size | OMZ 清单对某个备选文件指定的算法/预期值 | 运行时需要的 SHA-256 |
| 获准后本项目实测 SHA-256、长度 | 从受控路径实际读取并核对的已审批原件/产物；须逐文件留证 | 不反向证明许可、训练来源或识别性能 |

**所有下载后实测 SHA-256、转换产物 SHA-256 仍未取得。** 真实运行时模板仍保持 `PENDING_VERIFICATION`；不以任一预期值、提交、Git blob 或 SHA-384 填充正式 SHA-256。

以上为 P2-B.1 审查时点。**P2-B.2 后续记录：** 2026-12-07 在隔离 Azure 主机取得四份原件的实测字节数和 SHA-256，均通过上游来源完整性核验，见 [P2-B.2 云端实测与停工证据](p2-b2-conversion-evidence.md#2-云端原件核验)。两份 MiniFASNet 原件首次未通过 ZIP 门禁并留档停止；随后经小 g 与 walker 批准方案 A（legacy 五流静态审计）与 v2 均匀加密复验，已完成安全隔离转换、v2 合成等价性（2336 对/路、两侧 11/8 互异张量对、零翻转）、四角色纯生产依赖 CPU 加载与 4 项负例验收，并由 gem 独立验收后将四份正式 ONNX 以只读权限落位至 `/opt/yixun/face-auth/models/`（见 [§8](p2-b2-conversion-evidence.md#8-v2-均匀加密复验与四角色生产依赖验收) 与 [§9](p2-b2-conversion-evidence.md#9-gem-独立验收云端只读落位与证据归档)）；运行时模板仍为 `PENDING_VERIFICATION`，未生成正式 `manifest.json`，待小 g 远端终审后再决定是否进入 P2-C。

## 2. 正式资产逐项审查

### OpenCV 共用源码与工具层

- Zoo [固定快照](https://github.com/opencv/opencv_zoo/tree/48b10fa505aeb51fbd127fc60a5c660040e823b7) `48b10fa505aeb51fbd127fc60a5c660040e823b7`（2026-10-20 15:55:38 UTC）。gem 核对该两份权重在官方 [4.9.0](https://github.com/opencv/opencv_zoo/tree/80f7c6aa030a87b3f9e8ab7d84f62f13d308c10f)（`80f7c6aa030a87b3f9e8ab7d84f62f13d308c10f`）和 [4.10.0](https://github.com/opencv/opencv_zoo/tree/f88e9b2bafd21f1cad242fb5af6d78f2bcba16a3)（`f88e9b2bafd21f1cad242fb5af6d78f2bcba16a3`）相应树指针一致，不代表整棵仓库树一致。[根 LICENSE](https://github.com/opencv/opencv_zoo/blob/48b10fa505aeb51fbd127fc60a5c660040e823b7/LICENSE) Apache-2.0；[根 README](https://github.com/opencv/opencv_zoo/blob/48b10fa505aeb51fbd127fc60a5c660040e823b7/README.md) 提示按模型分查许可。
- OpenCV 本体 [4.13.0 LICENSE](https://github.com/opencv/opencv/blob/4.13.0/LICENSE) 为 Apache-2.0。Python 打包脚本 tag `92` 固定 `4ddfc013fd1f13d9b9e379dbebf2cdbeb052e7f8` → OpenCV 子模块 `b4c5ec4042f097e2a5b386b9d413ec7333d0a184`。打包脚本 [MIT LICENSE](https://github.com/opencv/opencv-python/blob/4ddfc013fd1f13d9b9e379dbebf2cdbeb052e7f8/LICENSE.txt) 和 [第三方声明](https://github.com/opencv/opencv-python/blob/4ddfc013fd1f13d9b9e379dbebf2cdbeb052e7f8/LICENSE-3RD-PARTY.txt) 不能替代权重许可。若将来再分发，分别保留适用的版权声明、许可证、第三方清单及 Apache-2.0 要求的修改说明/适用 NOTICE，不推导商标、数据或肖像权利。

### 2.1 YuNet · `RECOMMEND_DOWNLOAD`

- **直接权重许可依据（gem 2026-12-07）**：`models/face_detection_yunet/face_detection_yunet_2023mar.onnx`；[引入提交](https://github.com/opencv/opencv_zoo/commit/f12e12798e8314f7c074a6656816c048dcc95b7a) `f12e12798e8314f7c074a6656816c048dcc95b7a`，2023-06-06，[PR #151](https://github.com/opencv/opencv_zoo/pull/151)（update yunet to v2）。[固定目录 LICENSE](https://github.com/opencv/opencv_zoo/blob/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_detection_yunet/LICENSE) MIT，版权署名 Shiqi Yu（2020）；[目录 README](https://github.com/opencv/opencv_zoo/blob/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_detection_yunet/README.md) 明示 “All files in this directory are licensed under MIT License.”，与目录 LICENSE 一起作为该目录指定权重的直接许可依据；`yunet.py`/`demo.py` 源码另署 AIRS（2021）。限范围使用须保留 MIT 版权和许可声明，不公开再分发。
- **预期值，不是下载实测**：Git blob SHA-1 `2d8804a5986e229f1fde3a1994feacc66c91b58b`（131 B LFS 文本指针）；上游内容长度 `232589` B，LFS 预期 SHA-256 `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`。候选锁定地址（仅登记未请求）：`https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_detection_yunet/face_detection_yunet_2023mar.onnx`。
- **线索，不是定论**：旧训练项目链接的 [`a61a428929148171b488f024b5d6774f93cdbc13`](https://github.com/ShiqiYu/libfacedetection.train/tree/a61a428929148171b488f024b5d6774f93cdbc13) `yunet.onnx` 是 344,799 B，与目标不同。[同期 `00f7a714118166c45f796cfee7e8ffb83b83472e` 训练配置](https://github.com/ShiqiYu/libfacedetection.train/blob/00f7a714118166c45f796cfee7e8ffb83b83472e/configs/yunet_s.py) 指向 WIDER Face 加 SCRFD `labelv2`，该提交 `onnx/yunet_s_640_640.onnx` 恰为 232,589 B、AP 一致。这是强线索，不证明同一二进制或训练 run。[InsightFace 条款](https://github.com/deepinsight/insightface#license) 将标注数据与其衍生模型限制在非商业研究；[WIDER Face 来源](http://shuoyang1213.me/WIDERFACE/)的原始数据权利与标注适用范围应分别确认。
- **保留记录的局限**：该 LFS 对象的具体 training run、数据/标注版本及 WIDER Face 与 SCRFD `labelv2` 适用边界未由权利人逐项书面确认。Zoo [#326](https://github.com/opencv/opencv_zoo/issues/326) / [#320](https://github.com/opencv/opencv_zoo/issues/320) 在原复核时 open、0 回复。基于目录直接许可，此缺口不作为限定课程实验的硬阻塞；用途扩大须重新完整审查。
- **P2-B.2 执行门槛**：小 g 远端复核和 walker 书面放行后，按固定地址取得原版 FP32 ONNX，实测字节数与 SHA-256 对照 LFS 预期值、只读挂载并执行 §5 适配和失败关闭检查；不自行换量化或 2026may 动态版，不作转换。

### 2.2 SFace · `RECOMMEND_DOWNLOAD`

- **直接权重许可依据（gem 2026-12-07）**：`models/face_recognition_sface/face_recognition_sface_2021dec.onnx`。[引入提交](https://github.com/opencv/opencv_zoo/commit/ba91a3b91d00d76e86540d4013f944bd6b514e39) `ba91a3b91d00d76e86540d4013f944bd6b514e39`，2022-01-06，[PR #35](https://github.com/opencv/opencv_zoo/pull/35)（update sface: quantization ready）。贡献者 Yaoyao Zhong，ONNX 转换 Chengrui Wang；`sface.py`/`demo.py` 源码署 AIRS（2021）。[目录 LICENSE](https://github.com/opencv/opencv_zoo/blob/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_recognition_sface/LICENSE) 为 Apache-2.0，[目录 README](https://github.com/opencv/opencv_zoo/blob/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_recognition_sface/README.md) 明示 “All files in this directory are licensed under Apache 2.0 License.”，与目录 LICENSE 一起作为该 FP32 权重的直接许可依据，[Zoo #318](https://github.com/opencv/opencv_zoo/issues/318) 的维护者亦重申 Apache-2.0；限范围使用须保留许可声明和适用 NOTICE，不公开再分发。
- **预期值，不是下载实测**：Git blob SHA-1 `5817e559d509b2c1d5069f3c49a388bc45d4395f`（133 B LFS 文本指针）；上游内容长度 `38696353` B，LFS 预期 SHA-256 `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79`。候选锁定地址（仅登记未请求）：`https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_recognition_sface/face_recognition_sface_2021dec.onnx`。
- **线索，不是定论**：[`zhongyy/SFace` 固定 `cb5ffb3c4863eecb3abf6a80529daffb05a0e820`](https://github.com/zhongyy/SFace/tree/cb5ffb3c4863eecb3abf6a80529daffb05a0e820) 的论文摘要/MXNet 列 CASIA-WebFace、VGGFace2（Google Image Search 来源）、MS-Celeb-1M / InsightFace MS1MV2；ResNet50/100 示例和 InsightFace 非商业研究限制不可直接贴给这个特定的 FP32 MobileNet。Zoo [#107](https://github.com/opencv/opencv_zoo/issues/107) 只确认 MobileNet 架构；[#313](https://github.com/opencv/opencv_zoo/issues/313)（open、11 评论）与 [#318](https://github.com/opencv/opencv_zoo/issues/318)（成员提到 Apache 2）没有确认精确训练与权利链。
- **保留记录的局限**：FP32 对应 training run、数据权利、上游转换和发布授权链未获逐项书面确认；不能用 INT8 条目、论文实验或发行目录标签替代溯源。基于目录直接许可，此缺口不作为限定课程实验的硬阻塞；商业使用、对外服务、公开再分发均须重新完整审查。
- **P2-B.2 执行门槛**：小 g 远端复核与 walker 书面放行后，只取固定 FP32 原版 ONNX，实测字节数与 SHA-256 对照 LFS，不转换；验证只读挂载、输入输出和失败关闭。保留 §5 的五点对齐微差，必须在真实样本另行获准后按本仓预处理校准阈值。

### 2.3 MiniFASNet V1SE / V2 · 各自 `RECOMMEND_DOWNLOAD`

- **已核共同事实（gem 2026-12-07）**：[固定快照](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/tree/b6d5f04ad78778917853b25c778acef6d5626d15) `b6d5f04ad78778917853b25c778acef6d5626d15`（2020-08-05）；同一[入库提交](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/commit/f679b7c96ad407d1114182847d3e0c20619a76d0) `f679b7c96ad407d1114182847d3e0c20619a76d0`（2020-07-14T08:56:46Z，2020-07-14 update model）。[根 LICENSE](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/b6d5f04ad78778917853b25c778acef6d5626d15/LICENSE) 标准 Apache-2.0、Copyright 2020 Minivision，`ed12d8927c3a66eb7e9c9fcaa1cad2151a4ab83b` 早于模型入库；无除外或限制性权重条款、独立权重许可证、NOTICE、tag/Release 或 `.gitattributes`。权重为普通 Git blob，不走 LFS。[中文 README](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/b6d5f04ad78778917853b25c778acef6d5626d15/README.md) 和 [README_EN](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/b6d5f04ad78778917853b25c778acef6d5626d15/README_EN.md) 声明开源静默活体模型，性能表将 APK 模型标为 `Open Source`，与高精度私有模型有别；测试直接指向 `./resources/anti_spoof_models` 的融合模型。两份权重由官方仓库随该许可直接发布。
- **指定权重的使用及私有转换依据**：以上发布记录与 Apache-2.0 §1 对 Object form/衍生作品的定义、§2 对复制及制作衍生作品的许可共同支持限定课程私有隔离使用和安全 ONNX 转换。不公开再分发 `.pth` 或 `.onnx`；保留 Apache-2.0 许可、版权归属、内部转换修改说明及适用的第三方义务。此结论不覆盖明确未开放的私有模型。
- **V1SE**：`resources/anti_spoof_models/4_0_0_80x80_MiniFASNetV1SE.pth`（4.0× / 80×80）→ `minifasnet_v1se.onnx`；Git 树预期 `1856130` B；Git blob SHA-1 `55a25b316ef33ced3925687007a31a5e306990db`；原始与转换后文件 SHA-256 均 `PENDING_VERIFICATION`。候选锁定地址（仅登记未请求）：`https://raw.githubusercontent.com/minivision-ai/Silent-Face-Anti-Spoofing/b6d5f04ad78778917853b25c778acef6d5626d15/resources/anti_spoof_models/4_0_0_80x80_MiniFASNetV1SE.pth`。文件名的 `4_0_0` 是上游字面值，不能用裁剪倍率写法代替。
- **V2**：`resources/anti_spoof_models/2.7_80x80_MiniFASNetV2.pth`（2.7× / 80×80）→ `minifasnet_v2.onnx`；Git 树预期 `1849453` B；Git blob SHA-1 `47c4af2023fb072c0f5b0e0ade4824053a0558e1`；原始与转换后文件 SHA-256 均 `PENDING_VERIFICATION`。候选锁定地址（仅登记未请求）：`https://raw.githubusercontent.com/minivision-ai/Silent-Face-Anti-Spoofing/b6d5f04ad78778917853b25c778acef6d5626d15/resources/anti_spoof_models/2.7_80x80_MiniFASNetV2.pth`。
- **线索与限度**：维护者 `zhuyingSeu` 在 [#25](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/issues/25) 称自建数据约每类 500 万张、未用开源集，CelebA 只是类别例子；[#29](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/issues/29) 表示因法律隐私因素不公开数据。不能外推为两份具体 checkpoint 的训练 run 和采集/用途权利证明。[#146](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/issues/146)、[#147](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/issues/147) 复核时 open、均 0 回复；[#125](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/issues/125) 无权利方答复。提问者自报的散列不是权利方证明，不登记为文件 SHA-256。
- **保留记录的局限**：分别记录 V1SE/V2 对应训练 run、数据来源和采集/使用权利链仍未获书面确认。现有证据无明确许可冲突或禁止本次限定用途的条款；这些缺口不再作为非商业课程私有隔离实验的硬阻塞，也不构成商业、对外服务或公开再分发的批准。范围改变须重新完整审查。
- **P2-B.2 执行门槛**：小 g 远端复核 §4 方案与预注册等价性、walker 书面批准后才可下载；两份 `.pth` 分别实测 SHA-256/长度、在独立非 root 无网 CPU 转换容器依次执行 §4，分别验收 ONNX、等价性及最终批准散列。不混用 V1SE/V2 的原件散列、转换或验收证据。

## 3. 条件备选 anti-spoof-mn3 · 已评估、无需启用，仍 `BLOCKED`

- **原审查背景与证据（gem 2026-12-07）**：首稿按当时口径对备选作独立审查；本轮首选已全部为 `RECOMMEND_DOWNLOAD`，不触发替换。[OMZ README](https://github.com/openvinotoolkit/open_model_zoo/blob/32fec02fc17604536d0b3081b0d36db8d7981725/models/public/anti-spoof-mn3/README.md) 与 [model.yml](https://github.com/openvinotoolkit/open_model_zoo/blob/32fec02fc17604536d0b3081b0d36db8d7981725/models/public/anti-spoof-mn3/model.yml) 锁定 `32fec02fc17604536d0b3081b0d36db8d7981725`，原仓库锁定 `82a2c26bacff5462c6f9320c34ae0363ccbed497`。[原仓库 LICENSE](https://github.com/kprokofi/light-weight-face-anti-spoofing/blob/82a2c26bacff5462c6f9320c34ae0363ccbed497/LICENSE) 与 OMZ README 指 MIT，但同 pin `model.yml` 的 `license` 指向 `kirillProkofiev/training_extensions` Apache-2.0，属于待权利方解释的许可元数据冲突。训练数据指向 [CelebA-Spoof Dataset Agreement](https://github.com/ZhangYuanhan-AI/CelebA-Spoof#dataset-agreement)，限非商业研究，组织同一地点内部复制例外，衍生数据和跨境边界待核。不能把软件条款当作数据或权重授权。
- **文件期待值**：`anti-spoof-mn3.onnx`；OMZ `12270179` B；官方 **SHA-384** `6de4534964b723397b3e8c995cadcf43bc007cc2f9930b95ae25f76adccece5d1d4d058d0b15117b9e4a9f758424f92a`。文件 SHA-256 `PENDING_VERIFICATION`，没有下载或转换。
- **替换成本**：原 ONNX 为 RGB float 输入 `[1,3,128,128]`，`(x-mean)/scale`；`mean=[151.2405,119.5950,107.8395]`，`scale=[63.0105,56.4570,55.0035]`，输出 `[1,2]` 概率（`0=真人/1=攻击`）。OMZ IR 版本为 BGR 且内嵌均值/缩放；二者预处理不得混用。当前 MiniFASNet 则为 BGR `[1,3,80,80]`、原始 3 类 logits、类 `1=真人`、双模型融合，既不能替换 tensor，也不能继承阈值。若将来另批替代，要重做角色/清单和启动守卫、裁剪与预处理、输出类别/融合策略、模型 bundle/策略版本、性能和失败关闭、接口/兼容性回归与独立 PoC 门限校准，评估既有模板/版本迁移影响。单个备选不等价于双模型安全链。
- **当前决定**：明确的 MIT 与 Apache-2.0 许可元数据冲突、CelebA-Spoof 限制和输入/输出语义与冻结双路 MiniFASNet 不兼容，故维持 `BLOCKED`。四个首选模型已获限定用途推荐，备选无需启用，不下载、不入清单、不替换、不降级。后续若考虑启用，须先解决冲突与适用范围并另经 walker 与 gem 审核。

## 4. MiniFASNet 转换与数值等价性验收设计（尚未执行）

以下仅为 B.2 获批后的候选规程；不提供真实运行脚本，不执行上游测试脚本，不用真实帧。每个角色独立留档、串行处理。

1. **准入与原件取证。** 经小 g 远端复核准入文档与等价性方案并获 walker 书面放行 P2-B.2 后，在获准隔离位置取固定 URL；在解析前核来源、精确文件名、预期字节、上游 blob 身份与本项目实测 SHA-256，生成不含样本的证据号。任一不符隔离失败，不从镜像、其它标签或另一 checkpoint 补齐。源 ONNX 直接采用方案仅适用于经批准的 YuNet/SFace，不转换。
2. **按文件名与锁定源码选网。** 按上游 [utility.py](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/b6d5f04ad78778917853b25c778acef6d5626d15/src/utility.py) `parse_model_name`，下划线分段：V1SE `info[0]="4"` → `scale=4.0`、`80x80`、`MiniFASNetV1SE` → [模型定义](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/b6d5f04ad78778917853b25c778acef6d5626d15/src/model_lib/MiniFASNet.py) `MiniFASNetSE(keep_dict['1.8M'], embedding_size=128, conv6_kernel=(5,5), drop_p=0.75, num_classes=3, img_channel=3)`。V2 的 `2.7` → `MiniFASNet(keep_dict['1.8M_'], 128, (5,5), 0.2, 3, 3)`。两者 `get_kernel(80,80)=(5,5)` 覆盖默认 7×7；严禁误选 `num_classes=4` 的 `MiniFASNetV2SE`。以审过的源码构建，不执行仓库 demo。
3. **锁定转换环境。** CPython 3.11、离线 CPU wheelhouse，候选 `torch==2.15.0+cpu`（[官方 v2.15.0](https://github.com/pytorch/pytorch/releases/tag/v2.15.0) 与 [CPU wheel 索引](https://download.pytorch.org/whl/cpu/torch/)）、`onnx==1.23.2`（[Apache-2.0](https://github.com/onnx/onnx/blob/main/LICENSE)）、`onnxruntime==1.32.0`（[MIT](https://github.com/microsoft/onnxruntime/blob/main/LICENSE)）、`numpy==2.2.6`；冻结转换脚本及传递依赖、wheel SHA-256、平台/tag、镜像摘要，离线 `--only-binary=:all: --require-hashes` 安装。生产保持 CPU-only 且不引入 PyTorch/GPU，转换容器及依赖与运行容器分开。
4. **加载前防御。** 仅用非 root、无网络、资源和权限受限的短命容器；源只读、输出单独受控挂载，不挂宿主凭据、个人目录或 Docker socket。先检查 ZIP 结构、条目名、大小与膨胀倍率，拒路径穿越、未知或越界条目；`pickletools` 仅做 opcode 与全局符号白名单静态检查，不执行反序列化来“探测”未知格式。核验 [GHSA-63cw-57p8-fm3p](https://github.com/pytorch/pytorch/security/advisories/GHSA-63cw-57p8-fm3p)（`<2.10.0` RCE）和 [GHSA-v32g-mr63-3j83](https://github.com/pytorch/pytorch/security/advisories/GHSA-v32g-mr63-3j83)（2.14 `weights_only=True` 任意文件读取），启动前复核届时公告与 wheel 真实性；安全选项不能替代隔离。
   **方案 A 补充（小 g 与 walker 批准）：** ZIP 仍为通用默认。此前两份固定原件触发 `BLOCKED_CHECKPOINT_NOT_ZIP`，本次仅对 `4_0_0_80x80_MiniFASNetV1SE.pth`（SHA-256 `84ee1d37d96894d5e82de5a57df044ef80a58be2b218b5ed7cdfd875ec2f5990`）及 `2.7_80x80_MiniFASNetV2.pth`（`a5eb02e1843f19b5386b953cc4c9f011c3f985d0ee2bb9819eea9a142099bec0`）增加 [PyTorch legacy 五流](https://github.com/pytorch/pytorch/blob/v2.15.0/torch/serialization.py) 准入。纯标准库先核原件名、长度和散列，再按受限抽象栈验证协议、magic、sys_info、opcode/全局符号、状态字典、张量跨度、storage 清单、原始区计数和精确 EOF。拒绝 legacy TAR、未知格式和未批准散列，不执行 Pickle。历史拒绝回执原样保留，见 [P2-B.2 实测证据](p2-b2-conversion-evidence.md)。
5. **受限加载与静态一致性。** 只用 `torch.load(..., map_location="cpu", weights_only=True)`。方案 A 容器另显式设置 `TORCH_FORCE_WEIGHTS_ONLY_LOAD=1`，加载前审计同一份有界原件快照；不修改加载器或添加全局符号。若带 `module.` 前缀，统一剥离一次，拒绝混杂、重复、冲突或隐式修补；核对精确键集合（含 BN buffers 和 `num_batches_tracked`）、形状、dtype 与有限性，再用 `strict=True`。禁止退回 `weights_only=False`、`pickle.load`、自动添加未审全局或执行上游脚本。任一步失败即停止，保留脱敏失败证据。
6. **导出固定接口。** CPU、`eval()`、固定 batch=1，使用 legacy exporter `dynamo=False`、`opset_version=17`（预期 IR 8，输出后核对）；单输入 `images` `[1,3,80,80]` float32，单输出 `logits` `[1,3]` float32，`external_data=False`。输出原始 3 类 logits，不内嵌归一化、裁剪或 Softmax；不做量化、动态轴或未经批准图重写。
7. **ONNX 静态与运行自检。** 单一自包含文件；用禁止自动外部数据读取的解析模式检查输入输出的名称、dtype、维度、IR/opset、图/子图及参数的外部数据引用、未批准域或自定义节点、缺损/意外输出；运行 checker（含形状/类型检查）。再用 `CPUExecutionProvider` 按锁定生产运行版本加载，断言无 GPU/降级、有限输出、版本和 shape 命中，并在隔离环境通过 R02 双模型合同烟测与失败关闭；任何外部数据、结构或结果不合规拒绝。长度/散列对最终实际成品单独计。
8. **冻结合成输入和参考口径。** 由小 g 在看结果前审定：`PCG64(20261207)`，每角色 `N=256` 合成张量，覆盖 6 类分布。候选覆盖全零/常量边界、低对比、均匀噪声、梯度、有空间频率图案与分通道极值，具体样本编号及分配在执行前登记。另做 1040 对插值边界探测，`[0.64,0.65)`、`[0.65,0.66]` 各至少 5 个不同张量 ID；不足记覆盖不足，不能跳过、宣称通过或见输出后放宽门槛。CPU PyTorch eval 和目标 ORT 接收同一个 float32 张量，角色对齐；同时记录软件版本、输入生成规则/种子、用例 ID 以及对比摘要。
9. **预注册通过线。** 逐元素 `|Δ_logit| <= 2e-4 + 1e-4*|ref|`，且全样本 `max_abs_err <= 2e-3`；单路及融合每类概率 `|Δ_prob| <= 2e-4`；单路/融合 argmax 零不一致，冻结 evaluator 零决策翻转；非有限值、NaN、Inf 零容忍。比较顺序为 logits → 单路与融合概率 → 分类和阈值；比较部署决策时，对两侧都使用冻结 evaluator 的同一后处理，另报告参考 Torch float32 与运行时 float64 Softmax 的微差。保留失败样本 ID、最大误差与版本，失败需重新审批变更并全量复测，不在本轮宣称等价通过。
10. **预算与 watchdog。** 仅在另获授权且复查资源后考虑 P2-A 记录的 `Standard_B2als_v2`（2 vCPU / 3.8 GiB / 0B Swap / 28G 可用盘）。两角色串行，起跑前宿主可用 RAM ≥2.8 GiB、盘 ≥10 GiB，容器 `--cpus=2 --memory=2g --memory-swap=2g`。硬停止：宿主可用 RAM <600 MiB、cgroup ≥1.8 GiB、进程 RSS ≥1.7 GiB、可用盘 <5 GiB 或单角色 wall time 达 15 min；任一触发、OOM、输出不完整、守护监测异常即停止和禁止发布，隔离半产物，记录原因，另审环境。资源是计划约束，未实测不宣称该机必定可完成。
11. **复现与唯一批准散列。** 固定源 hash、镜像/工具/wheel hash、脚本 commit、seed、参数及日志，才能复现流程；框架和 protobuf 序列化等变化可能使数值等价文件的二进制 SHA-256 不同。记录重复转换的实际结果，不把流程可复现写成逐字节可复现。每角色只批准一份实际验过、相等路径输入与运行自检通过的最终 SHA-256 和字节数；不同字节的重导出按新资产重新取证审批，不允许任意哈希集合或沿用旧文件批准。
12. **证据分层与停止条件。** 以后如获准，应留客观执行命令/退出码、输入合成范围及覆盖、误差/翻转、资源峰值、时间、ONNX 检查和来源授权编号，审批后才在隔离主机放只读成品及正式清单。没有模型许可、资源、任何复测或误差超线即不部署。本组只评转换数值等价和可加载性；不能证明真人识别、PAD 准确率、终端方向或 E2/E3 本轮已经获得。

## 5. 与冻结代码、容器的静态一致性和微差

| 部位 | 静态核对 | 不能据此断言 |
| --- | --- | --- |
| YuNet | [vision_r01.py](../../../services/face-auth/app/vision_r01.py) `YuNetDetector` 用 OpenCV DNN 后端及 CPU target，起始 320×320，0.60/0.30/5000，锁内按帧 `setInputSize`，按 15 列解析。与上游模型/适配方式相符；项目门限不是所有上游 demo 的默认值。2023mar ONNX 为静态 H/W，2026may 才是动态；清单 `[null,null,3]` 是有界 OpenCV HWC BGR uint8 入口，不代表 ONNX 图的动态轴。 | 此 ONNX 已下载/加载，或该适配器已用真实模型实测。 |
| SFace | [OpenCV 4.13.0 原生实现](https://github.com/opencv/opencv/blob/4.13.0/modules/objdetect/src/face_recognize.cpp) 与 `SFaceRecognizer`：输入 `112×112` BGR uint8，`feature()` 内部转 RGB float32、scale 1、zero mean、无中心裁剪，128 维输出先验有限性，再由本仓做 L2 归一化。原生 `alignCrop` 是五点 SVD 相似变换，本仓 `align_face_5pt` 是 `cv2.estimateAffinePartial2D(LMEDS)` 加秩、行列式、内点检查。 | 含离群点时逐像素等价，或能照搬上游特征分数、模板与阈值。真实准入后须按本仓预处理校准。 |
| MiniFASNet | 上游 [模型定义](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/b6d5f04ad78778917853b25c778acef6d5626d15/src/model_lib/MiniFASNet.py) 与 [ndarray 转换](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/b6d5f04ad78778917853b25c778acef6d5626d15/src/data_io/functional.py) 支持 `forward` 原始 3 类 logits、无内嵌归一化/Softmax；BGR 保留 0–255、`cv2.resize(INTER_LINEAR)`，类 1 为真人，与 [pad_r02.py](../../../services/face-auth/app/pad_r02.py) 接口语义一致。 | 已有 ONNX 成品、发生过真实等价实测，或 PAD 指标已达标。 |
| 清单、服务与镜像 | [assets.py](../../../services/face-auth/app/assets.py) 绑定四角色并核长/hash、CPU provider 和外部数据；[main.py](../../../services/face-auth/app/main.py) 仅复用已核模型，未就绪失败关闭；[Dockerfile](../../../services/face-auth/Dockerfile) 为 Python 3.11 slim、非 root、单 worker、`--no-access-log`，`/models` 约定只读，无权重；[生产依赖](../../../services/face-auth/requirements.txt) `opencv-python-headless==4.13.0.92`、`onnxruntime==1.32.0`，没有 PyTorch/GPU。 | 运行时生成过 manifest，或目标容器、只读挂载、代理、性能和不落盘已由本轮验收。 |

MiniFASNet 静态差异单列，**本轮不改代码**：

1. 上游 RetinaFace 人脸框取整、宽高 `+1`；本仓由 YuNet 提供浮点 XYWH，`crop_bounds` 夹值并拒退化框，边缘可有 1px 偏移/退化框拒为 LOW_QUALITY。独立评测前用批准采样验证，不用同张量的转换等价代替裁剪对齐。
2. 上游 [test.py](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/b6d5f04ad78778917853b25c778acef6d5626d15/test.py) 对两路 Softmax 求和（展示除以 2），无 0.65 门槛。当前本仓等权平均，`0.65` 对应同概率下求和 `1.30`，真人类 1 须唯一最高且每个合格帧均通过。保持质量、动作、被动、连续性独立门禁。
3. 上游 Torch float32 Softmax，本仓 float64 稳定 Softmax，切换概率边界不能凭源码保证完全无差；以预注册测试判定，真实 PAD 和跨帧鲁棒性单独取证。

## 6. P2-B.2 双轨分治与分步推进

模型资产许可与真人样本、跨境合规分别管理，不相互阻塞。本轮仍未启动或连接 Azure；据 P2-A 留档及交接，香港 `yixun-face-auth` 保持 `Stopped (deallocated)`，本轮未向 Azure 复查状态。

**轨道一：模型与合成验证。** 小 g 远端复核本稿及 §4 预注册等价性容差，且 walker 书面授权后，才可按需启动香港 Azure、进入 P2-B.2。此次建议仅面向下列隔离验证，不接入真实人口数据库，不对外提供正式业务服务：

1. 按候选固定 URL 下载四份首选原件，逐件实测 SHA-256 及字节数。YuNet/SFace 对照 LFS 指针期望值；MiniFASNet 对照树元数据并实测原件 SHA-256，Git blob 不能代替。
2. 在独立非 root 无网 CPU 容器内，用锁定的离线 wheel 和 §4 加载规程串行转换 V1SE、V2，分别验证 ONNX 与数值/决策等价性，按资源 watchdog 停止线执行并锁定每角色一份成品 SHA-256。
3. 四资产通过核验后按获批散列只读挂载容器，实测失败关闭、异常文件与符号链接拒绝；以纯合成数据验证推理、Java 联调及 CPU、内存、延迟性能。全程不得向云端输入、存储或从云端回传真人图像、真人向量、真人模板、任何个人信息或重要数据。
4. 任一授权、安全、散列、等价性或资源门槛不满足即停止，不启用备选或单模型降级。开发机不得下载或运行权重；运行时模板仍保持 `PENDING_VERIFICATION`，当前未生成运行用清单。

**轨道二：真人样本与跨境合规。** 五个公开候选数据集、志愿者真实样本准入和内地 → 香港 Azure 真人处理均独立 `BLOCKED`，不成为轨道一合成验证的开工条件。后续由责任处理者及校方单独审核伦理、告知和单独同意、PIA、内地隔离路线；拟出境须另依法履行完整手续。获准模型也不放行真人 PoC，香港合成结果不替代 PoC-01/02 的真人识别精度和活体指标。[样本治理方案](p2-b-sample-governance-plan.md)另列门槛。

## 7. 独立复核与证据等级

| 项目 | 当前结论 |
| --- | --- |
| 四路 A/B/C/D 的独立交叉复核 | 指挥 Agent gem 于 **2026-12-07** 对关键上游一手来源、正式资产建议、备选触发、转换预注册及样本治理结论做了交叉复核；本稿按其交接合并，并区分样本页 2026-12-06 实际查阅和法规 2026-12-07 独立复核。 |
| 三份文档首稿签收 | 指挥 Agent gem 已于 **2026-12-07** 完成全部 3 份白名单成稿的逐行独立复审、相对链接/散列逐字核验与文件白名单检查，确认首稿 E0 审查交付验收通过。首稿已提交为本轮基线 `78d708efe32d994bd51e648f4eb453b1a6a9d05c`；原签收仅限 E0，不构成小 g 对本次修订的远端复核，也不放行下载、转换、采集或 CP/G 门禁。 |
| 2026-12-07 口径调整增量修订 | 按 walker 确认的非商业课程隔离范围调整 4 个正式角色的 E0 内部建议，并重申备选与真人样本/跨境独立阻塞。指挥 Agent gem 已于 **2026-12-07** 完成全部 3 份白名单文档修订稿的逐行独立复审、相对链接/散列逐字核验与文件白名单校验，确认 E0 口径修订交付验收通过（待提交并推送至 `personal/walker/face-auth/p2-b-model-admission` 交小 g 远端复核；进入 P2-B.2 仍须经小 g 复核及 walker 明确书面放行）。本轮未开机、未下载/加载或转换模型，未改代码及模板。 |
| E0 | 本轮仅有出处、固定标识、许可缺口、接口/源码核对和拟定规程。 |
| E1 / E2 / E3 / E4 | 本轮未执行或新增这些等级的验证；未取得真实模型文件、转换结果、目标容器运行、真人 PoC、目标代理或独立验收证据。 |
| 正式检查点和阶段 | 仍为 `10/28 PASS`；`CP-04/10–13/23/32–34` 和 `G0`–`G3` 仍为 `BLOCKED`；`G4`–`G5` 仍为 `NOT_STARTED`。没有检查点因本次 E0 修订而放行。 |
