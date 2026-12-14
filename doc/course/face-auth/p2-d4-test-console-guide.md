# 邑循第二阶段——人脸认证开发测试工作台启动与操作指南

> **适用范围与当前状态声明**
> - 本工作台构建于既有 `frontend/tools/p2-d4-diagnostics/` 与只读复用的 `frontend/src/modules/face-capture/` 之上，仅用于本机回环隔离环境下的工程调试与预注册验收，**不打包进正式前端生产构建产物**。
> - **本轮仅完成开发与离线合成验证**：未开启真实摄像头、未连接或启动 Azure、未提交真人数据、未修改正式业务前端/后端/Python 推理服务/模型与阈值/数据库/公共接口。
> - **正式检查点维持 `12 / 28 PASS（42.9%）`**，`G0`–`G3` 保持 `BLOCKED`；工作台自由调试结果不计入正式检查点、预注册统计或最终独立验收。

---

## 1. 功能边界总览（已实现 vs 预留 vs 未测）

| 模块 / 能力 | 当前状态 | 说明 |
| --- | --- | --- |
| **模块 A：姿态与采集测试** | **已实现（离线合成验收通过；真人待独立授权）** | 实时预览（非镜像、自身肩侧方向）、椭圆取景与三阶段进度、自由选择左/右转、6 帧 JPEG 自动采集、编码后同帧复核、五项推理子门禁卡片、三类耗时区分、连续独立试次、全量历史筛选与汇总统计、白名单 JSON/CSV 脱敏导出。 |
| **双模式隔离（EXPLORATORY / PREREGISTERED）** | **已实现** | 通过 Bridge 启动参数 `--mode exploratory` / `--mode preregistered` 固定；测试开始后不可在界面切换。默认 `preregistered` 100% 保持原 v3 捕获锁行为。 |
| **模块 B：主动与被动活体检测** | **已实现（仅自由模式；本轮只跑合成夹具）** | B1 完整活体诊断、B2 独立被动 PAD、B3 主动与连续性。显示失败类别、未执行门禁、分模型与融合计数，按专项和样本类别保留脱敏统计。 |
| **模块 C：人脸登记与 1:1 身份核验** | **已实现（仅自由模式；本轮只跑合成夹具）** | 独立登记、模板状态、显式替换与清除，同一会话内的 1:1 核验。测试结果不签发 JWT、不接入数据库、不构成正式登录。 |
| **模块 D：完整认证业务链路测试** | **仅自由模式；`ISOLATED_H2` 已完成合成闭环，`ISOLATED_MYSQL` 待实机联调** | 验证 FAPI-01～FAPI-07、JWT/RBAC、密码回退、登出与脱敏步骤。默认工作台不启用；不复用模块 C 临时模板。 |
| **Windows 个人自主启停** | **P2-OPS.2 / P2-F-R03 阶段二；本次版本的真实 Azure 一键启停待独立验收** | 本人范围逐会话确认，独立 Bridge、隧道与临时容器；不继承往轮真人准入。历次人工探索性证据单独归档。 |

---

## 2. 两种运行模式与启动命令

手动示例在仓库根目录 `D:\学习用\大二下\小学期` 的 Windows PowerShell 5.1 中执行。令牌通过临时环境变量注入本地 Bridge，不写入脚本、日志或浏览器。Azure 隔离容器的环境变量可能保存在宿主机 Docker 元数据中，Docker 或宿主机特权用户可读取；不要分享全量 `docker inspect` 或进程环境。每轮使用新令牌，容器禁用持久日志，停服后核对临时容器已移除。完整边界见 [D.4 启停 SOP](p2-d4-diagnostics-sop.md)。

### 2.1 模式一：`EXPLORATORY` 自由调试模式（日常开发推荐）

特点：
- 支持自由选择 `TURN_LEFT` 或 `TURN_RIGHT`、先右后左、连续同方向、左转失败后直接测右转、主动取消后立即发起新试次、突破原有最多两次提交限制（受默认会话有效期 240 分钟与最大试次上限 200 保护，防无限无人值守）。
- 禁止自动重试与并发试次；普通失败仅结束当前试次并清理本地内存帧，无需重启 Azure / SSH 隧道 / Bridge。
- 如果关掉了工作台页面，可再次运行 `start-face-workbench.bat`。当前工作台健康且空闲时只重开页面；试次仍活跃或请求在途时保留原页面的控制权。先处理原试次，结算后再运行启动入口。`-NoBrowser` 始终不会打开页面。
- 旁人入镜、数据安全边界破坏或本地脱敏回执写入失败会**立即锁定整个会话**，不可自动恢复。
- 独立脱敏日志落盘至：`%LOCALAPPDATA%\yixun\p2-d4-evidence\exploratory\p2-d4-exploratory-<utc>-<rand>.jsonl`。

**离线合成调试启动示例（无需 Azure 与摄像头）：**

```powershell
# 终端 1：启动本地合成诊断夹具（随机 32+ 字节令牌）
$env:FACE_DIAG_TOKEN = -join ((48..57 + 65..90 + 97..122) | Get-Random -Count 40 | ForEach-Object { [char]$_ })
Set-Location 'D:\学习用\大二下\小学期\services\face-auth'
D:\CodexTemp\yixun-r01-a5a62e3\venv\Scripts\python.exe -B -m tools.p2_d4_diagnostics.diag_server --synthetic-fixture --port 8879
```

```powershell
# 终端 2：启动本地自由调试工作台 Bridge（使用同一临时令牌，不加 --allow-camera）
$env:FACE_DIAG_TOKEN = '<与终端 1 相同的临时令牌>'
try {
  node frontend/tools/p2-d4-diagnostics/diag-bridge-server.mjs --mode exploratory --port 8766 --upstream http://127.0.0.1:8879
} finally {
  Remove-Item Env:FACE_DIAG_TOKEN -ErrorAction SilentlyContinue
}
```

**获本轮书面放行后的真人自由调试**：按 [个人 Windows 一键启停](p2-d4-diagnostics-sop.md#walker-个人-windows-一键启停p2-ops2) 启动。默认使用已核验的 Tailscale 私网 SSH；默认浏览器只打开本机工作台，摄像头保持关闭。

```powershell
& .\start-face-workbench.bat -NoPause
```

**P2-F-R03 一键启动版本**：使用独立验收后冻结的源码提交 `98d8ae3b5cf9244079a7b19ad2fcb082f3c8e07f`，四份源码的 Git blob、字节数与 SHA-256 见 [SOP 冻结表](p2-d4-diagnostics-sop.md#p2-f-r03-冻结源码与启动规则)。启动器向 Bridge 和独立诊断进程都传入 `--diagnostic-rule-version p2-f-r03-pose-diagnostic-v1`。冻结诊断服务的 `timeout_keep_alive=10`（秒）是 HTTP 空闲连接设置，不是推理时限，也不允许在预检连接断开后补传人脸帧。

仓库外的 `config.json` 可省略 `frozenDiagCommit` 和 `diagnosticRuleVersion`，使用以上默认值。若看到 `WB_DIAGNOSTIC_VERSION_CONFLICT`，先用 `stop-face-workbench.bat` 停止或恢复任何旧会话，再删除旧的版本覆盖项或更新为上述值，并重新启动。旧 `RUNNING` 实例不会被新版启动器复用或重开页面；旧 `STOPPED` 状态可直接读取，无需手工迁移。不要删改 `runtime-state.json`，也不要通过重开网页绕过版本核验。

离线复核新版时，在上述两个合成启动命令上都追加 `--diagnostic-rule-version p2-f-r03-pose-diagnostic-v1`；Python 端也可由受信任启动环境设置 `FACE_DIAG_RULE_VERSION`，若与 CLI 同时设置必须完全一致。未指定时双方默认 `p2-d4-strict-same-frame-v1`，也是 `PREREGISTERED` 唯一允许的规则。浏览器、请求头、查询参数、表单均不能选择规则。Bridge 严格对比 `/diag/v1/health` 与 B/C 分析回执中的规则版本，缺失或不同会报告版本冲突或协议异常，不会自动回退。此字段另列于服务端模型和 `r02-policy-v1`，不表示正式认证策略改变。

### 2.2 模式二：`PREREGISTERED` 正式预注册验收模式（默认兼容 v3-capture-lock）

特点：
- 不传 `--mode` 或显式传 `--mode preregistered` 时启用，**完整保留既有 v3-capture-lock 严格规则**：固定先左后右、每组 6 帧、最多两组、左转五项门禁与同帧对照全过才开放右转、页面绑定与采集锁、换页/中断硬停、迟到响应不可覆盖已停状态。
- 模块 B、C 在此模式只显示锁定说明；Bridge 拒绝活体专项和临时模板路径。
- 脱敏日志路径保持不变：`%LOCALAPPDATA%\yixun\p2-d4-evidence\p2-d4-<utc>-<rand>.jsonl`。

```powershell
$diagSecret = Read-Host '本次预注册验收临时令牌' -AsSecureString
$env:FACE_DIAG_TOKEN = ([pscredential]::new('p2-d4', $diagSecret)).GetNetworkCredential().Password
try {
  node frontend/tools/p2-d4-diagnostics/diag-bridge-server.mjs --mode preregistered --allow-camera --port 8766 --upstream http://127.0.0.1:8879
} finally {
  Remove-Item Env:FACE_DIAG_TOKEN -ErrorAction SilentlyContinue
  $diagSecret.Dispose()
}
```

---

## 3. 日常自由调试操作流程

1. 确认隔离诊断服务与 SSH 隧道（或离线合成夹具）已就绪，启动本地 Bridge 并打开 `http://127.0.0.1:8766/`。
2. 核对顶部状态栏：运行模式徽章（`EXPLORATORY`）、客户端模型、服务端协议基线、独立诊断规则版本和脱敏文件名；可点击「检查诊断上游」确认连接为 `UP`。规则冲突时先复核两端启动配置。
3. 在模块 A 选择动作方向（「向左转头（自身左肩）」或「向右转头（自身右肩）」，画面为非镜像预览）。
4. 在「会话与范围控制」核对状态、剩余试次和到期时间。真实相机模式先确认没有旁人、勾选并确认本人测试范围，再手动开摄像头预览，最后手动开始试次。预览不会自动采集或提交；关闭、取消、切后台或锁定时释放摄像头。预览期间页面短间隔检查会话归属；若在另一窗口停服或连接断开，也会释放摄像头。本地范围确认只记录操作员选择，不能代替书面准入。
5. 按三阶段提示完成正脸 → 转头 → 回正采集（6 帧自动达标后自动释放帧源进入待确认态）。
6. 在内存确认区核对正脸预览，点击「确认提交诊断」（客户端先重新解码并复核 6 张最终 JPEG，再发送同一组 JPEG 给上游）。
7. 在右侧查看结构化总体结果（`PASS / REJECT / ABORTED / INTERRUPTED / UNKNOWN_RESULT`）、五项推理子门禁、同帧一致计数及分阶段耗时；在底部历史区按方向/结果筛选、点击任一行查看脱敏详情，或导出白名单 JSON/CSV 汇总。
8. 普通失败或取消后可重新打开预览并手动开始下一试次。正常结束、到期或达到试次上限后，可在清除旧模板后创建新会话：时长 5–720 分钟、上限 1–500 次，新回执和授权与旧会话隔离。旁人入镜等安全锁定不能用新建会话解除。若未收到上游响应就断开，健康 `UP` 不证明旧推理已结束，须先停服净核。全部结束后点击「结束会话」，执行 `stop-face-workbench.bat`。

### 3.1 模块 B：选择要验证的门禁

在 `EXPLORATORY` 模式下切到「模块 B」，空闲时选择专项。采集、复核、提交期间不能切换模块或专项。开始前确认所选专项、样本类别和动作，仍需手动确认提交。

| 专项 | 工作台采集 | 上游隔离诊断 | 可以说明什么 |
| --- | --- | --- | --- |
| B1 完整活体诊断 | 左或右，正脸 / 转头 / 回正，各 2 帧；共 6 帧 | `TURN_LEFT\|TURN_RIGHT`，3–8 帧；画质 → 动作 → 内部临时特征与连续性 → 被动 PAD → 最终对齐与特征门禁 | 五项门禁与 6/6 脸数对照必须通过。阶段与方向分歧在严格规则下阻断，在新版规则下分别显示为诊断警告。 |
| B2 独立被动 PAD | 动作为 `NONE`，正脸稳定采集 3 帧，每帧至少间隔 500 ms，无需转头 | `NONE`，1–3 帧；一帧输入需有一帧有效，两至三帧需至少两帧有效；对所有有效帧运行 PAD | 画质与 PAD 通过且 3/3 同帧人脸数一致。主动动作、连续性与特征提取均未执行，不能当作完整活体或认证通过。 |
| B3 主动与连续性 | 左或右，三阶段共 6 帧 | `TURN_LEFT\|TURN_RIGHT`，3–8 帧；仅运行画质、动作与使用内部临时特征的连续性判定 | 三项门禁与 6/6 脸数对照必须通过；按规则版本处理阶段与方向分歧。被动 PAD 与最终特征验收均未执行，不能当作完整活体或认证通过。 |

工作台经 `POST /bridge/diag/liveness/analyze` 转发到隔离服务 `POST /diag/v1/liveness/analyze`。Bridge 将专项和动作绑定到当前试次，校验相应的 3 或 6 张 JPEG 与同长的客户端摘要；原模块 A 和预注册继续使用既有六帧路径。两条诊断路径共享上游在途保护。发现旁人入镜会锁定会话；断连与异常按原规则记录，不把未确认结果记为拒绝。

双模型可观察时，V1SE 和 V2 每有效帧各推理一次，沿用冻结预处理与融合判定。结果只显示模型/融合离散状态与计数；仅有融合布尔结果时，单模型显示 `NOT_OBSERVABLE`。专项结果均为 `notProductionAuth: true` 和 `fullAuthEligible: false`。测试输入、逐帧姿态、概率、明文向量和令牌不进入脱敏历史与导出。历史可按专项、方向或结果查看；多专项或多样本类别不显示合并通过率。

当前只使用 `SYNTHETIC_FIXTURE`。样本类别仅为统计标签：不能代替 `--allow-camera`、匹配的上游运行模式或操作者授权。离线模式拒绝真人和获准非活体样本标签；使用这些样本仍需另行授权及登记。合成结果不能推断真人活体能力、攻击拦截率或正式认证通过率。Bridge 对 B/C 回执按 `sampleMode` 精确核验四个版本字段，并在历史、JSONL、JSON/CSV 中记录实际通过核验的版本。

### 3.2 模块 C：临时登记、核验与清除

1. 切到模块 C，查看临时模板状态。选择 C1 临时登记，使用合成身份 A 或 B 完成六帧采集及同帧复核，再手动确认提交。已有有效模板时，必须显式勾选替换；登记失败保留旧模板。
2. 选择 C2 1:1 身份核验，独立采集新的一组。R02 五项门禁通过、六帧前后端均为单脸，且同帧字段完整合法后，才可能登记或比较。严格规则还要求阶段与方向全一致；新版允许记录合法的阶段、方向分歧后作出实际身份裁决。`MATCH` / `NO_MATCH` 表示已比较，只有二者计入匹配率分母。活体拒绝、无模板、已过期、版本不一致和阻断型同帧分歧均为 `NOT_RUN`。
3. 空闲时可单独刷新或清除模板。清除写入独立的 `TEMPLATE_CLEARED` 脱敏事件，不增加核验分母。不同专项、样本类别或诊断规则不显示混合通过率。

Bridge 仅在自由模式代理四条隔离路径：`GET /bridge/diag/identity/template/status`、`POST /bridge/diag/identity/template/{enroll,verify,clear}`，对应上游 `/diag/v1/identity/template/*`。浏览器提供六帧 JPEG、左右动作、同帧摘要及登记替换选择；Bridge 保留原令牌，注入会话 ID 与有界剩余时长。上游可接受 3–8 帧，并用同一个推理槽运行一遍完整 R02；B2/B3 的局部通过不可用于登记或核验。只有合成模式使用像素通道差生成 A/B 两个正交向量，没有控制识别结果的 HTTP 字段。

模板只存在于独立诊断进程中，一个会话只拥有一个有效模板。有效期从请求进入时计，最多 30 分钟，且不晚于会话授权剩余时间。过期、清除、替换、进程结束均释放模板；会话关闭、安全锁定或 Bridge 停机也会尝试通知上游清除，通知失败时仍受上游有效期限制。清除不等待慢推理槽；核验在推理后再次持锁检查模板 ID、会话、代际和期限。清除或换代期间的在途核验不会比对失效旧模板。覆盖 NumPy 缓冲及释放引用是生命周期清理，不保证擦除 CPython、原生库或操作系统留下的所有内存副本。

匹配复用 `FaceLoginTxService` / `FaceAuthProperties` 的语义。128 维单位向量以小端 IEEE-754 float32 存储，传入 float64 与存储转换后的范数均须在 `[0.999, 1.001]`。比较将 float32 逐项提升为 float64，按 Java 顺序计算余弦，不截断，有限结果大于等于候选阈值 `0.40` 才匹配。结果只输出离散结论、比较是否执行、实际版本及不透明模板 ID；不记录向量、相似度或距离。

`modelBundleVersion` 是资产清单和请求侧运行版本；私有推理响应与 Java 模板绑定使用 `modelVersion`。本隔离服务把可验证的运行 bundle 映射为响应版本，分别记录二者。合成为 `fixture-bundle-1`，真实隔离模式预期为 `r02-bundle-v1`；另精确绑定 `r02-bgr112-sface-minifas80-v1` 和 `r02-policy-v1`。Java 核验 `modelVersion / preprocessVersion / policyVersion`，隔离工作台同时核验显式 bundle 字段；不能把 Java 配置候选占位当成已加载模型。[跨语言合成向量夹具](fixtures/identity-matcher-equivalence-vectors.json) 同时测试阈值相等、阈值两侧、原始与 float32 范数边界、非有限值和版本失配。

### 3.3 P2-F-R03：分别阅读门禁、姿态诊断与身份结果

工作台的最新结果和历史详情分别展示后端门禁、脸数一致性、阶段一致性、方向一致性、身份比较是否执行及真实身份结论。例如新版 B1 五项全过、脸数 6/6、阶段 5/6，是 **PASS + 姿态诊断警告**；同样条件下 C2 若实际比较为 `NO_MATCH`，仍显示 **后端完整活体 PASS、身份比较 `RAN`、总体 `REJECT`**。这两项姿态比较只说明两个姿态分类器在同一张 JPEG 上的类别是否一致，不能代替后端的动作、连续性或 PAD 裁决。缺帧、乱序、可比较路径上的空值或非布尔值以及非法身份回执报协议错误；脸数分歧仍阻断。模块 A 仍是三轴校准，B2 仍只对照三帧脸数。

探索性 JSONL、历史和脱敏 JSON/CSV 记录 `diagnosticRuleVersion` 与适用的离散警告。统计分别列出姿态警告、阻断型同帧不一致、模型门禁拒绝、身份不匹配、协议错误、上游不可用和其余未确认结果。旧证据文件原样保留；缺少规则版本的旧行展示为 `LEGACY_UNVERSIONED`，沿用既有历史字段兼容投影。混合版本只按规则分桶报告可比比率；不按新版规则重新判定历史试次。

---

## 4. 离线验证结果与合成界面截图

以下保留模块 B 施工时的离线证据。Python 命令从 `services/face-auth/` 执行；其余测试和构建从 `frontend/` 执行。未重复全仓回归。

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| Python 三类诊断、模块 A 与冻结门禁专项 | `D:/CodexTemp/yixun-r01-a5a62e3/venv/Scripts/python.exe -B -m pytest -q -p no:cacheprovider tests/test_p2_e_liveness_console.py tests/test_p2_d4_diagnostics.py tests/test_liveness_r02.py tests/test_pad_r02.py tests/test_http_contract.py` | 180 通过、0 失败、0 跳过，退出 0。覆盖双模型与冻结融合判定等价、仅融合模式诚实展示、输入边界及短路顺序。 |
| 严格预注册模式回归（D.4 v3） | `node --test tools/p2-d4-diagnostics/diag-evidence.test.mjs` | 15 通过、0 失败、0 跳过，退出 0。 |
| 自由调试工作台专项 | `node --test tools/p2-d4-diagnostics/workbench.test.mjs` | 20 通过、0 失败、0 跳过，退出 0。含 B 三种范围、3/6 帧校验、R01/R02/R03、脱敏导出和 v2 回执哈希。 |
| B2 三帧正脸状态机 | `node --test tools/p2-d4-diagnostics/pad-capture-machine.test.mjs` | 3 通过、0 失败、0 跳过，退出 0。 |
| 严格模式 Chrome 合成端到端 | `node tools/p2-d4-diagnostics/verify_d4_diagnostics.mjs` | PASS，退出 0。模块 B 锁定；模块 A 同帧复核、追踪清组、丢失停止通知与迟到响应均通过。 |
| 自由调试工作台 Chrome 合成端到端 | `node tools/p2-d4-diagnostics/verify_workbench.mjs --screenshot-dir ..\doc\course\face-auth\evidence` | PASS，退出 0。模块 A 主流程 4 试次；模块 B 5 试次及独立多人安全锁场景；验证分专项统计、历史、R01/R03 和 C/D 占位。 |
| 生产构建产物隔离 | `npm.cmd run build -- --outDir D:/CodexTemp/p2-e-workbench-dist-check` | Vite 转换 2,501 个模块，退出 0。产物中 0 工作台脚本或引用、0 `pad-capture-machine`、0 `.wasm`、0 `.task`。 |

Chrome `158.0.8127.108` 两个入口均为 `SYNTHETIC_FIXTURE`：页面与 Worker 无外联、无相机调用、无浏览器令牌泄露、无页面异常。B1/B3 左转合成场景通过、右转合成场景按夹具预期返回 `REVERSE_TURN`；这不是对真人方向的判断。B2 正脸 `NONE` 通过，融合、V1SE、V2 各 3/3；另外的 B2 多脸合成场景在发出请求前被锁住。证据为 E0 产物核查和 E1 本机合成测试；未执行 E2 真实隔离推理，不升级正式 CP。历史真人 v2 脱敏回执 SHA-256 仍为 `48d1a94e14a40bf8825d9b3e7a7600da2671bf04bc705be8e350635a7b42bb93`。

复跑曾提前读取异步会话锁回执而退出 1。浏览器回归改为等 Bridge 确认写入后再核对文件，同时保留即时锁定界面和零上传断言。

纯合成测试界面截图（仅程序合成数据，不含真人面部或敏感信息）：
- 本轮模块 B：B2 独立 PAD、门禁与分模型结果、筛选和分组统计：[p2-e-workbench-module-b-synthetic.png](evidence/p2-e-workbench-module-b-synthetic.png)
- 历史模块 A 自由调试界面：[p2-d4-workbench-module-a-exploratory.png](evidence/p2-d4-workbench-module-a-exploratory.png)
- 历史模块 B 占位界面：[p2-d4-workbench-module-b-placeholder.png](evidence/p2-d4-workbench-module-b-placeholder.png)

---

### 4.1 P2-OPS.2 专项离线复核

- **E0**：默认冻结的四份 Python 源码由 Git 导出，逐份 Git 对象和 SHA-256 校验通过。生成的远端 Bash 六阶段通过本机 `bash -n`；没有执行远端命令。
- **E1**：`scripts/windows/tests/face-workbench-ops.tests.ps1` 在 Windows PowerShell 5.1 和 PowerShell 7 各 17 项通过。包括跨目录调用含中文与空格路径的批处理、只对本轮进程做关停、端口/散列/指纹异常回滚及 SSH 恢复重试。远端生命周期用模拟适配器验证。
- **E1**：三个 Node 专项文件合计 51 项通过，0 失败、0 跳过。覆盖逐会话范围确认、上限精确记账、新旧 JSONL 隔离及安全锁防绕过；Windows 命名管道分别验证在途自然结算与约 10 秒超时后的未确认回执。PowerShell 5.1 的本机管道烟测拒绝错误 PID，仅从实际 Bridge PID 收到关停回执。
- **E1**：Chrome 158.0.8127.108 的 `verify_d4_diagnostics.mjs`（严格模式 3 个场景）和 `verify_workbench.mjs`（A/B/C、会话与预览）均退出 0。程序生成的预览流用于验证授权、手动开启、释放与停服；两项均为 0 实体摄像头调用、0 外联和 0 浏览器令牌暴露，未生成新截图。
- **E1**：冻结 Python 诊断专项 128 项通过，0 失败、0 跳过。Vite 生产构建扫描 169 个产物，无工作台引用、`.task` 或 `.wasm`。

实际 Azure 启停与净核留待独立验收，首次验收不开启摄像头。与模型质量、真人活体或生产认证无关，检查点维持 `12 / 28 PASS`。

### 4.2 P2-OPS.2 复核收口（E1）

以下命令均退出 `0`，未连接 Azure、未启用真实摄像头：

| 专项 | 从仓库根或文中指定目录运行 | 实测 |
| --- | --- | --- |
| Windows 启停编排 | 仓库根：分别用 `powershell.exe` 和 `pwsh.exe` 执行 `-NoLogo -NoProfile -File scripts/windows/tests/face-workbench-ops.tests.ps1` | 5.1.26100.7462、7.6.9 各 18 项通过，0 失败。Windows 仓库路径比较不再受盘符大小写影响。 |
| 部分上传及残留恢复 | 仓库根：分别用上述两版 PowerShell 执行 `-NoLogo -NoProfile -File scripts/windows/tests/face-workbench-remote-stage.tests.ps1` | 各 7 个场景通过。Git Bash 实际执行生成的远端 shell，对临时目录做真实文件检查与 SHA-256 核对；主机身份、Docker、监听与模型挂载使用夹具，不验证远端锁竞争。 |
| 页面恢复与同组回归 | `frontend/`：`node --test tools/p2-d4-diagnostics/diag-evidence.test.mjs tools/p2-d4-diagnostics/workbench.test.mjs` | 49 项通过，0 失败、0 跳过。覆盖检查后出现活跃试次、请求在途及恢复状态未确认时拒绝接管。 |
| 浏览器合成回归 | `frontend/`：`node tools/p2-d4-diagnostics/verify_d4_diagnostics.mjs` 与 `node tools/p2-d4-diagnostics/verify_workbench.mjs` | Chrome 158.0.8127.108，严格模式 3 个场景和自由模式 A/B/C、会话与安全锁均通过。无真实相机、页面外联或新截图。 |

### 4.3 P2-F-R03 阶段一离线复核

Python 从 `services/face-auth/` 执行；Node 和构建从 `frontend/` 执行。以下为阶段一的离线复核记录：E0 核对改动范围，正式代码、启动器和历史证据未改；E1 使用程序生成的图像与特征，未连接 Azure 或使用真实摄像头。阶段一已独立验收并冻结诊断源码；阶段二只适配启动器。正式检查点仍为 `12/28 PASS`，`G0`–`G3` 为 `BLOCKED`。

| 专项 | 命令 | 实测 |
| --- | --- | --- |
| Python 隔离诊断、R02 与正式 HTTP 合同回归 | `D:/CodexTemp/yixun-r01-a5a62e3/venv/Scripts/python.exe -B -m pytest -q -p no:cacheprovider tests/test_p2_f_r03_pose_diagnostics.py tests/test_p2_f_identity_console.py tests/test_p2_e_liveness_console.py tests/test_p2_d4_diagnostics.py tests/test_pad_r02.py tests/test_liveness_r02.py tests/test_http_contract.py` | 303 通过、0 失败、0 跳过，退出 0。使用实际内存模板库及匹配器确认 `ENROLL_SUCCESS` / `MATCH` / `NO_MATCH` 和无效回执不触及模板；保留一条 Starlette 测试依赖弃用提醒。 |
| Node 证据、Bridge 与 B2 采集回归 | `node --test tools/p2-d4-diagnostics/diag-evidence.test.mjs tools/p2-d4-diagnostics/workbench.test.mjs tools/p2-d4-diagnostics/pad-capture-machine.test.mjs` | 63 通过、0 失败、0 跳过，退出 0。覆盖畸形回执、混版统计、版本冲突、迟到健康响应及预检连接关闭后的零上传。 |
| 严格模式 Chrome | `node tools/p2-d4-diagnostics/verify_d4_diagnostics.mjs` | Chrome 158.0.8127.108，3 个场景及采集开始中断专项通过，退出 0。78 个同源请求；0 外联、0 相机调用、0 浏览器令牌暴露、0 页面异常。 |
| 自由模式 Chrome | `node tools/p2-d4-diagnostics/verify_workbench.mjs` | 19 个基线试次与 7 个 R03 试次通过，另验证版本冲突提示、会话生命周期和安全锁。A 仍因姿态分歧阻断；B1/B3 有警告仍通过；B2 只对照脸数；C1 成功登记、C2 实际返回 `MATCH` 与 `NO_MATCH`。0 外联、0 真实相机调用、0 浏览器令牌暴露、0 页面异常，无新截图。 |
| 生产构建与隔离核对 | `npm.cmd run build -- --outDir D:/CodexTemp/p2-f-r03-dist-6f342dbdd0c8441c9e5a991311d2224a` | Vite 转换 2,501 个模块，退出 0。扫描 169 个文件，未发现工作台/MediaPipe 引用、`.wasm` 或 `.task`；临时目录已移入回收站。 |

## 5. 模块 D：隔离业务链路

模块 D 使用单独的受控业务代理，正式采集核心仍从 `/core/index.js` 复用。启动器、A/B/C 默认配置和严格预注册模式保持原样；未给自由模式配置业务上游时，D 显示 `BUSINESS_UPSTREAM_NOT_CONFIGURED`。模块 D 只接入测试 classpath 启动的 `ISOLATED_H2` 或 `ISOLATED_MYSQL`，不直接接入数据库或 `face-mock`。回环地址和 Profile 标签只是配置，Bridge 还要核对同一条业务连接上的实例证明，再转发业务请求。业务数据不进入 A/B/C 的诊断试次或模板库。

**复验 D1（只用合成数据）**：在 `frontend/` 运行 `node tools/p2-d4-diagnostics/verify_business_console.mjs`。脚本启动本机隔离 Java、H2、回环合成推理替身、Bridge 和 Chrome，结束后关闭其自有进程及监听。合成口令和实例证明密钥由脚本临时生成，密钥通过 Java stdin 和 Bridge 的启动配置在内存中交付。

**手动合成联调**：先按 §2.1 启动本地合成诊断夹具，在新开的专用 PowerShell 窗口进入仓库根，用下面的脚本启动 Java 和 Bridge。需要 `JAVA_HOME` 指向实际 Java 17 安装目录，以便核对 JVM 的 PID。请通过无回显提示输入 24～64 字符的临时合成口令（仅 `A-Z a-z 0-9 _ -`）和前一步的诊断令牌；不要输入真实账号口令。脚本生成单次实例证明密钥，通过仍保持打开的 stdin 送入 Java（第一行是口令、第二行是密钥）。Java 的 `READY` 含 `port`、`profile`、`instanceId`、`pid`、`inferencePort`；业务代理只用其中的业务端口 `port`。

```powershell
$cpFile = Join-Path $env:TEMP ('p2-d1-cp-' + [guid]::NewGuid().ToString('N') + '.txt')
$d1Java = $null
$d1EnvNames = 'FACE_DIAG_TOKEN', 'D1_HARNESS_SECRET', 'D1_HARNESS_INSTANCE_ID', 'D1_HARNESS_PID'
$d1PriorEnv = @{}
foreach ($d1Name in $d1EnvNames) { $d1PriorEnv[$d1Name] = [Environment]::GetEnvironmentVariable($d1Name, 'Process') }
$d1Rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$d1Bytes = New-Object byte[] 32
try {
  mvn -o -q '-DskipTests' test-compile dependency:build-classpath '-DincludeScope=test' "-Dmdep.outputFile=$cpFile"
  if ($LASTEXITCODE -ne 0) { throw '未能构建隔离测试 classpath' }
  $cp = "$(Resolve-Path target/test-classes);$(Resolve-Path target/classes);$([IO.File]::ReadAllText($cpFile).Trim())"
  $d1Start = [Diagnostics.ProcessStartInfo]::new((Join-Path $env:JAVA_HOME 'bin/java.exe'))
  $d1Start.Arguments = '-Djdk.httpclient.disableRetryConnect=true -cp "' + $cp + '" com.wjx871.population.faceauth.IsolatedBusinessHarnessMain'
  $d1Start.UseShellExecute = $false
  $d1Start.CreateNoWindow = $true
  $d1Start.RedirectStandardInput = $true
  $d1Start.RedirectStandardOutput = $true
  $d1Password = Read-Host '本次 H2 合成账号临时口令' -AsSecureString
  $d1DiagnosticToken = Read-Host '与诊断夹具相同的临时令牌' -AsSecureString
  $d1Rng.GetBytes($d1Bytes)
  $d1HarnessSecret = [Convert]::ToBase64String($d1Bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  $d1Java = [Diagnostics.Process]::Start($d1Start)
  $d1Java.StandardInput.WriteLine(([pscredential]::new('p2-d1', $d1Password)).GetNetworkCredential().Password)
  $d1Java.StandardInput.WriteLine($d1HarnessSecret)
  $d1Java.StandardInput.Flush()
  $d1ReadyLine = $d1Java.StandardOutput.ReadLineAsync()
  if (!$d1ReadyLine.Wait(45000)) { throw 'Java 隔离实例未就绪' }
  $d1Ready = $d1ReadyLine.Result | ConvertFrom-Json
  if ($d1Ready.status -ne 'READY' -or $d1Ready.profile -ne 'ISOLATED_H2' -or $d1Ready.pid -ne $d1Java.Id) {
    throw 'Java 隔离实例 READY 核对失败'
  }
  $env:FACE_DIAG_TOKEN = ([pscredential]::new('p2-d1', $d1DiagnosticToken)).GetNetworkCredential().Password
  $env:D1_HARNESS_SECRET = $d1HarnessSecret
  $env:D1_HARNESS_INSTANCE_ID = $d1Ready.instanceId
  $env:D1_HARNESS_PID = [string]$d1Ready.pid
  node frontend/tools/p2-d4-diagnostics/diag-bridge-server.mjs --mode exploratory --port 8766 --upstream http://127.0.0.1:8879 --business-upstream "http://127.0.0.1:$($d1Ready.port)" --business-profile ISOLATED_H2
} finally {
  foreach ($d1Name in $d1EnvNames) { [Environment]::SetEnvironmentVariable($d1Name, $d1PriorEnv[$d1Name], 'Process') }
  $d1HarnessSecret = $null
  if ($d1Password) { $d1Password.Dispose() }
  if ($d1DiagnosticToken) { $d1DiagnosticToken.Dispose() }
  $d1Rng.Dispose()
  [Array]::Clear($d1Bytes, 0, $d1Bytes.Length)
  if ($d1Java) {
    $d1Java.StandardInput.Close()
    if (!$d1Java.WaitForExit(10000)) { Write-Warning "本次 Java 测试进程 PID $($d1Java.Id) 尚未退出，须核对并结束。" }
    $d1Java.Dispose()
  }
  if (Test-Path -LiteralPath $cpFile) {
    Add-Type -AssemblyName Microsoft.VisualBasic
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($cpFile, 'OnlyErrorDialogs', 'SendToRecycleBin')
  }
}
```

合成联调不加 `--allow-camera`。页面进入模块 D 后先读取 Bridge 状态；可再检查业务健康，输入 H2 合成账号 `viewer` 或 `population` 与该次临时口令、明确勾选测试登记/更新同意，再手动运行 D-01～D-14 或一键合成闭环。异人负例使用 `identity-b` 合成图，人脸拒绝后可用 D-09 核对原会话仍有效。

JWT 仅按当前页面托管在 Bridge 内存；步骤导出是白名单摘要。挑战只用于当次采集，发出提交即丢弃。发出前可取消采集；发出后停止等待不撤回 Java 请求。正常重置只清除页面的托管状态和步骤，不撤销 Java 库内的模板；需要撤销时用 D-11。

如果看到 `BUSINESS_RESULT_UNKNOWN`，先停下业务写入和一键闭环，不要重放原请求。刷新页面、重置页面状态和新建 A/B/C 会话都不能消除未知结果。可以检查健康、刷新 Bridge 状态、查看脱敏步骤；D-02、D-05、D-09、D-10 在此时仅观察状态或权限，不能确认旧写入的结果。点击「检查上游完成并恢复」；`BUSINESS_RESULT_STILL_UNCONFIRMED` 表示隔离实例尚未提供该请求的可信终态，写入继续锁定。出现 `UPSTREAM_FINISHED` 只证明上游请求已结束，不能判定是否成功或回滚。Bridge 清除旧托管登录态，须先用密码重新登录，再核对本人状态。

`ISOLATED_H2` 的未确认记录保存在 Bridge 内存；如需留证，在停机前导出脱敏步骤。联调完结束会话并按 `Ctrl+C` 停止自有 Bridge 和合成夹具；关闭 Java 的 stdin，核对本次独立 Java 及监听均已退出。停机回执的 `businessProxyStopped` 说明本地代理是否停止，`businessRemoteCompletionUnverified` 仍可为真。若因异常重启失去恢复记录，应先停净旧测试实例，再用新建的一次性 H2 实例开始；重新启动不能证明旧请求未提交。真人采集另需本轮书面准入与本人范围确认，手动开始和确认提交；D1 未运行真人模式。正式页面接入及配置见 [后端联调交付指南 v1.0](p2-d-backend-handoff.md)，公共接口仍以该指南引用的冻结契约为准。

**D2 受控 MySQL 档位**：按 [D2 启停与准入 SOP](p2-d2-real-integration-plan-and-sop.md) 启动。MySQL 证明额外绑定隔离库与正式推理版本配置，写入前必须有仓外恢复文件。旧实例未确认时，先核实旧进程和在途事务已结束，再执行 D-01 密码重登、D-02 查询本人模板状态，最后确认解除锁定。同一进程内的未知结果仍需签名 `FINISHED`，不支持手工跳过。步骤表与脱敏导出显示业务耗时；导出标签仅描述本次运行配置，不能替代验收。已归档的无真人串联和获准本人闭环结果分别见 D2 SOP §5、§6；两者均不替代正式页面或独立识别与活体评测。

下节保留模块 C 当时的验证记录，模块 D 的现状以上述说明为准。

## 6. 模块 C 离线证据

Java 从仓库根执行，Python 从 `services/face-auth/` 执行，Node 与构建从 `frontend/` 执行。全程使用程序生成的图像和向量。

| 验证项 | 命令 | 实测 |
| --- | --- | --- |
| Java 生产匹配语义及相关回归 | `mvn -q '-Dtest=FaceIdentityMatcherEquivalenceTest,FaceLoginTxServiceTest,FaceAuthPropertiesTest' test` | 31 通过（新增 22）、0 失败、0 错误、0 跳过，退出 0。阈值相等样本的双精度位模式为 `0x1.999999999999ap-2`（十六进制浮点记法），恰好等于 `0.40`。 |
| Python C、A/B 与 R02 回归 | `D:/CodexTemp/yixun-r01-a5a62e3/venv/Scripts/python.exe -B -m pytest -q -p no:cacheprovider tests/test_p2_f_identity_console.py tests/test_p2_e_liveness_console.py tests/test_p2_d4_diagnostics.py tests/test_liveness_r02.py tests/test_pad_r02.py tests/test_http_contract.py` | 228 通过（新增 48）、0 失败、0 跳过，退出 0。包含共享夹具、上传 TTL、清除及替换竞态、同帧不一致不登记或核验。 |
| Node 证据、Bridge 与 B2 采集回归 | `node --test tools/p2-d4-diagnostics/diag-evidence.test.mjs tools/p2-d4-diagnostics/workbench.test.mjs tools/p2-d4-diagnostics/pad-capture-machine.test.mjs` | 45 通过（新增 7）、0 失败、0 跳过，退出 0。覆盖版本、脱敏导出、授权、清除和会话关闭后抑制迟到登记回执。 |
| 严格模式 Chrome | `node tools/p2-d4-diagnostics/verify_d4_diagnostics.mjs` | PASS，退出 0。A 原体验回归通过；B/C 锁定，C 状态路由 404。 |
| 自由模式 Chrome 与截图 | `node tools/p2-d4-diagnostics/verify_workbench.mjs --screenshot-dir ..\doc\course\face-auth\evidence` | PASS，退出 0。A 4 试次、B 5 试次、C 10 试次；另验证 A/B/C 多脸锁定及零上传。 |
| 生产构建隔离 | `npm.cmd run build -- --outDir D:/CodexTemp/p2-f-workbench-dist-check` | 2,501 模块，退出 0。扫描未发现工作台/模块 C 路由、`.wasm` 或 `.task`；临时构建目录已移入回收站。 |

Chrome `158.0.8127.108`：模块 C 三次登记中两次成功、一次活体拒绝；七次核验中两次匹配、两次不匹配、一次活体拒绝和两次无模板。有效模板的替换需显式确认，失败后原模板 ID 未变。清除单独记录一次。两条浏览器验证均无相机调用、页面外联、令牌泄露或页面异常。截图使用合成夹具：[模块 C 临时登记与 1:1 核验](evidence/p2-f-workbench-module-c-synthetic.png)。

中间验证发现旧测试夹具沿用 B 的三字段版本，以及缺失 B3 门禁的测试结论被误归协议错误；已更新版本数据并保留原门禁分类。浏览器首跑对模板 ID 用了状态徽章选择器，改为同时校验状态徽章和模板元数据。并发复核另外补齐了上传途中清除、关会话后的上游复清与迟到回执拦截。

本轮是 E0 静态核对和 E1 合成验证。未连接 Azure、未启用真实摄像头、未下载或加载 ONNX、未接入数据库，未验证真人识别或认证效果。正式检查点仍为 `12/28 PASS`，`G0`–`G3` 为 `BLOCKED`；模块 D 仍待开发。
