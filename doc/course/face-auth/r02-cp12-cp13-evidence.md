# R02 · CP-12 / CP-13 施工与证据台账

F1-C/D，2026-12-06（Asia/Shanghai）。团队只读基线 `origin/integration/20261116-yixun` = `ad388e2f9e8c376cd035712597f607ee72cece22`；永久只读快照 `origin/snapshot/20261103-pre-course-upgrade-backend` = `d6b0b87b74af7a413214d7da9dd30b075cec882b`。个人集成基线 `personal/walker/face-auth/integration` = `c9ffcde531d1edcd355183cfec51772016043023`（已含 R01），经 `git ls-remote` 核对一致。施工分支 `personal/walker/face-auth/r02`。指挥 Agent（gem）已于 2026-12-06 完成独立代码审阅与实测复核（`pip check` 0 冲突、仓库外独立临时副本 `pytest` 230 passed / 0 failed / 0 skipped、工作区零模型/零缓存/零伪造哈希/零敏感泄露），结论：R02 无权重双活体与完整私有推理服务 E0/E1 通过，CP-12/CP-13 真机/真实模型/真人 PoC-02/容器实检部分及 G1 保持 BLOCKED；最终提交 SHA 与个人集成记录见 Git 历史与进度账本。

| 检查点 | E0/E1 自检证据 | 真实部分及解除条件 |
| --- | --- | --- |
| CP-12 / F1-C，PoC-02 | E0：四资产合同与两套裁剪、预处理和策略已绑定版本。E1：双模型融合、稳定 softmax、3/6/8 帧三阶段、反向偏转、前后身份特征与几何检查、最终只选正脸，以合成检测与特征测试。实际 ORT 仅用纯内存无权重计算图。 | **BLOCKED**：真实 MiniFASNet/YuNet/SFace 文件许可与导出等价性未确认，隔离 CPU 主机、志愿者和攻击样本受控环境未获准；真人、打印照、手机静态照、普通重放及 APCER/BPCER 均未测，非镜像真机方向未校准。赵书亚分配隔离环境，张锦源核查授权、与团队/校方确认样本范围并在验证前冻结参数。 |
| CP-13 / F1-D，完整私有服务 | E0：启动四资产校验与无降级、日志与内存处理、分析预算及并发所有权。E1：TestClient 验证 R00 健康、就绪、拒绝、合成 PASS、版本对照、真实异步超时及恢复和 Python 端不 spool。 | **BLOCKED**：目标 Linux CPU 容器/四资产真实挂载、P50/P95、RSS、容器可写层不落盘、网络隔离、Java 真实 HTTP 联调未测。待赵书亚分配环境及部署与测量授权，张锦源在目标配置验证。 |

**G1 仍为 BLOCKED。** 合成静态序列用于检查动作门禁，不等于真实静态照或重放呈现攻击实验；本轮不作生产级安全、抵御虚拟摄像头、深伪或所有重放的结论。

## 实际执行与证据等级

Windows 11 amd64（10.0.26100），Python 3.12.4；沿用 R01 的仓库外 venv，FastAPI 0.165.2、Uvicorn 0.55.0、python-multipart 0.0.34、NumPy 2.2.6、OpenCV headless 4.13.0.92、ONNX Runtime 1.32.0、pytest 8.4.2、httpx 0.28.1、jsonschema 4.25.1、Pillow 12.2.0。依赖/Dockerfile 未变更，未重新解析 CPython 3.11 wheels；沿用 R01 对依赖可解析性的记录，不视为 Linux 运行证据。未下载或运行真实权重，未采集真人数据。

在仓库之外把 `services/face-auth/` 和两份 R00 夹具复制到保持相对路径的临时树，进入临时树的 `services/face-auth`。PowerShell 命令（`$work` 为临时副本，报告不入库）：

```powershell
$runner = 'D:/CodexTemp/yixun-r01-a5a62e3/venv/Scripts/python.exe'
& $runner -B -m pip check
$env:PYTHONDONTWRITEBYTECODE = '1'
& $runner -B -m pytest -p no:cacheprovider --basetemp "$work/pytest-tmp" --junitxml "$work/junit.xml" -q tests
```

`pip check` 退出 0（No broken requirements found）。最终 pytest 退出 0，2.92 s，**230 通过、0 失败、0 错误、0 跳过**。

| 测试文件 | 通过 | 失败 | 错误 | 跳过 |
| --- | ---: | ---: | ---: | ---: |
| test_assets.py | 50 | 0 | 0 | 0 |
| test_ingress.py | 58 | 0 | 0 | 0 |
| test_liveness_r02.py | 40 | 0 | 0 | 0 |
| test_http_contract.py | 30 | 0 | 0 | 0 |
| test_pad_r02.py | 30 | 0 | 0 | 0 |
| test_vision.py | 22 | 0 | 0 | 0 |

证据位于仓库外最终测试目录 `D:/CodexTemp/yixun-r02-c9ffcde/verify-04cf3348369547ca813cd4f84326145a/` 的 `pip-check.log`、`pytest.log`、`junit.xml`。最终服务目录及 R00 夹具与该测试副本逐字节一致，工作区授权目录无缓存、日志、权重或样本。Starlette 对既有 httpx TestClient 依赖报一条弃用提示，不影响结果。

保留初跑失败证据：启动接线测试曾得到 503（两次初跑均 229 通过、1 失败）。测试辅助变量改名后仍复现，仓库外追踪定位为当前 OpenCV wheel 不提供 `cv2.setLogLevel`。改为加载 OpenCV 前设 `OPENCV_LOG_LEVEL=SILENT`，运行时只在接口可用时调用。最终复跑验证完整启动接线、两份 PAD 会话调用及未支持策略拒绝。

## 关键行为与限制

- **资产**：四角色严格存在、无重复及未知角色；流式大小/散列、目录、链接和普通文件检查全部先于 ORT 初始化，拒绝外部旁路张量和非纯 CPU 会话。两个 PAD 会话从成功验证的四角色会话取用，不重新发现文件、单模型运行或换备选。测试包含损坏字节、纯内存无权重 Identity/3-logits 图；越界链接测试在不允许创建真实符号链接的 Windows 环境使用 lstat 替身，目标 Linux 需实检。清单模板保留待核验标识。
- **动作/连续性/PAD**：在单脸且质量合格帧查找正脸、指定方向峰值、回正；任一多脸拒绝，可靠单脸观测中的反向大偏转也拒绝。所有合格帧都对齐并提取特征，余弦检查覆盖相邻帧和选定正脸锚点，再用位置和尺度约束补充；所有合格帧都运行双 PAD。选中的正脸特征复用，异常向量、非法 logits 或门禁失败不返回向量。候选策略参数见服务 README，方向未真机校准。
- **故障/不落盘**：经鉴权才收体，探针不暴露内部失败详情；未就绪、并发满载按 R01 边界读体前返回 503，`srv-…` 是服务端 ID，无法回显未读 requestId。已收体的分析超时回显可信 ID。HTTP 提前返回后，线程仍占用许可，实际退出才恢复，没有取消原生计算的承诺；客户端中断也不能提前释放。测试在进程内验证无 spool/临时文件、响应和日志脱敏；尚未检查目标容器可写层或代理链。

实际改动位于 `services/face-auth/` 和本文；R00 契约与夹具、R01 证据、Java、前端、数据库、OCR、RAG、指导材料和既有未提交改动均未修改。未提交、推送或切换。恢复时停用未获批准的运行实例，依授权恢复已审核版本；本轮未改运行中服务或数据库。
