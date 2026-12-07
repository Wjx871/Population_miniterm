# R02 模型资产准入清单

**当前全部待准入。** 以下链接用于溯源和核对许可线索。本轮仍只阅读公开文档，尚未获准下载、加载、转换或部署任何真实模型。源码许可证、特定权重的适用条款及训练数据使用范围分别核查；公开可访问不等于本项目获准部署或再分发。R02 运行时要求 YuNet、SFace 与两个 MiniFASNet 角色同时就绪；anti-spoof-mn3 仅作路线评估备选，不加入模板、不自动降级。

| 候选/来源 | 源码许可线索 | 权重许可线索 | 训练数据适用范围 | 转换链路及输入/预处理 | 字节大小 | SHA-256 |
| --- | --- | --- | --- | --- | --- | --- |
| YuNet 2023mar · [OpenCV Zoo 模型目录说明](https://github.com/opencv/opencv_zoo/blob/main/models/face_detection_yunet/README.md) | [目录 MIT 声明](https://github.com/opencv/opencv_zoo/blob/main/models/face_detection_yunet/LICENSE)；锁定发布提交后复核相关源码 | 目录说明明确适用于目录内文件；针对指定 2023mar 原版 ONNX 的来源、批准及再分发范围仍待确认 | 待核锁定版本的训练数据、上游授权和本项目课程/部署范围 | 候选直接使用 2023mar 原版 ONNX，不做量化/重导出；适配器接收有界 BGR `uint8[H,W,3]`，OpenCV 4.x CPU `setInputSize` 随帧；原图输入接口的尺寸可变不代表 2023mar ONNX 图为动态输入。沿用 R01 图像路径，随 R02 bundle 统一绑定预处理版本 | PENDING_VERIFICATION | PENDING_VERIFICATION |
| SFace 2021dec · [OpenCV Zoo 模型目录说明](https://github.com/opencv/opencv_zoo/blob/main/models/face_recognition_sface/README.md) | [目录 Apache-2.0 声明](https://github.com/opencv/opencv_zoo/blob/main/models/face_recognition_sface/LICENSE)；参考源码与所用 OpenCV 库分别核对 | 目录说明明确适用于目录内文件；针对指定 2021dec 原版 ONNX 的来源、批准及再分发范围仍待确认 | 待核训练版本、训练数据来源和场景限制；示例评测数据不能代替训练溯源 | 候选直接使用 2021dec 原版 ONNX；适配器收五点对齐后的 BGR `uint8[112,112,3]`，交 OpenCV 原生 `FaceRecognizerSF.feature` 做其内部张量预处理；合法原始 128 维特征才按 L2 归一化 | PENDING_VERIFICATION | PENDING_VERIFICATION |
| MiniFASNet V1SE ONNX · [Minivision 参考工程](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/master/README_EN.md) | [仓库 Apache-2.0](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/master/LICENSE)；转换器及附带第三方组件另核 | PENDING_VERIFICATION；需对原 V1SE 权重与派生 ONNX 分别核对来源、使用、转换和分发条款 | 待核 V1SE 所用训练集及项目适用范围 | 候选 4.0× 人脸框裁剪并缩放至 80×80；配置为 BGR float32 NCHW `[1,3,80,80]`。原权重→ONNX 路径、工具版本/opset 和输出一致性待核 | PENDING_VERIFICATION | PENDING_VERIFICATION |
| MiniFASNet V2 ONNX · [Minivision 模型定义](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/master/src/model_lib/MiniFASNet.py) | [仓库 Apache-2.0](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/master/LICENSE)；转换器及附带第三方组件另核 | PENDING_VERIFICATION；单独核验 V2 原权重、派生 ONNX 及重分发资格，不沿用 V1SE 结论 | 待核 V2 所用训练集与适用范围 | 候选 2.7× 人脸框裁剪并缩放至 80×80；配置为 BGR float32 NCHW `[1,3,80,80]`。源版本/opset、输出张量和转换等价性待核 | PENDING_VERIFICATION | PENDING_VERIFICATION |
| anti-spoof-mn3（R02 条件备选） · [Open Model Zoo 说明](https://github.com/openvinotoolkit/open_model_zoo/blob/master/models/public/anti-spoof-mn3/README.md) | [原模型项目源码 MIT](https://github.com/kprokofi/light-weight-face-anti-spoofing/blob/master/LICENSE)；使用的转换工具另核 | OMZ 文档说明原模型为 MIT；选定来源、格式及转换产物的具体条款和项目批准仍待验证 | OMZ 文档列 CelebA-Spoof；数据授权与使用范围待确认 | 上游原模型输入为 RGB NCHW 1×3×128×128，转换后 IR 说明为 BGR；候选产物格式、转换链和其实际张量预处理不得混用，均待锁定。预处理版本 PENDING_VERIFICATION | PENDING_VERIFICATION | PENDING_VERIFICATION |

准入责任（2026-12-07 同步）：后续由张锦源逐个产物登记上游提交、精确文件名、许可证文本/许可范围、训练数据限制、转换脚本与版本、输入输出等价性、字节数及 SHA-256，并在自主规划的隔离 Linux CPU 环境落实只读挂载与验证（本机开发工作区仍严禁下载或运行模型权重；仅涉及团队共享环境或最终团队集成时对外协调）。真实权重许可、转换等价性和隔离 CPU 实测尚未执行，均为 **BLOCKED**。此表的 `r02-bgr112-sface-minifas80-v1` 是当前预处理候选标识，不表示已用真实模型验证。

上游测试按[文件名首字段](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/master/src/utility.py)读取裁剪比例，从原图人脸框各取补丁，测试示例将两路概率求和并以类别下标 1 表示真人（[参考测试](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/master/test.py)）。上游 OpenCV 读取 BGR 图像，其 ndarray 到张量代码仅转置并转 float，保留 0–255（[参考转换](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/master/src/data_io/functional.py)）；真实 ONNX 是否内嵌缩放、输出 logits 或概率，必须待核具体导出图及转换一致性，不能从 `inputSpec` 推定。实际部署前单独校准检测框差异、裁剪边界、类别顺序和各门禁阈值；转换后对齐源版输出，不热替换或忽略任一模型。

## 运行时清单

经批准后，在隔离主机受控位置从 [model_manifest.template.json](model_manifest.template.json) 派生 `manifest.json`。不把审批后的模型文件或运行用清单随应用镜像发布。本模板故意不能启动服务：所有 `PENDING_VERIFICATION` 必须由审批证据替换，绝不能填写猜测长度或伪造的散列。

- 顶层字段恰为 `modelBundleVersion`、`policyVersion`、`preprocessVersion`、`models`；三个版本必须与服务配置精确一致。模型角色恰为 `yunet`、`sface`、`minifasnet_v1se`、`minifasnet_v2`，不得缺失、重复或使用其他角色名。
- 每个模型只允许 `role`、`filename`、`sha256`、`sizeBytes`、`inputSpec`。文件名是模型根目录中的本地 `.onnx` 文件名，单一自包含文件；不接受 URI、路径穿越、符号链接、外部张量文件或分片。SHA-256 为 64 个小写十六进制字符，字节数为正整数。
- YuNet/SFace 的 `inputSpec` 是 OpenCV 适配器入口的 HWC、BGR、uint8 数组；YuNet 为 `[null,null,3]`，服从 JPEG 宽高上限；SFace 为 `[112,112,3]`。两个 PAD 模型直接使用 ONNX 输入，均为 NCHW、BGR、float32 `[1,3,80,80]`。
- 运行器先核对全部文件大小与流式 SHA-256，再按 CPUExecutionProvider 初始化四份文件。YuNet 和 SFace 的适配器继续用 OpenCV CPU，PAD 复用对应两个已校验的 ORT 会话，不按给定文件名另开未校验模型。挂载必须只读且在服务生命周期内保持不可变。任何资源、版本、哈希、CPU Runtime 或适配器初始化失败只在本地记录分类，探针返回无内部细节的 `{"status":"NOT_READY"}`。隔离主机批准后仍须验证真实挂载及双活体指标；本轮仅有合成路径证据。
