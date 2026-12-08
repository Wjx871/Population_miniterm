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
| **模块 C：人脸登记与 1:1 身份核验** | **预留（待开发）** | 已提供导航入口与只读规划说明；待后续在独立诊断进程内存增加短生命周期测试模板（禁明文落盘）并复用冻结匹配阈值实现跨组 1:1 核验。 |
| **模块 D：完整认证业务链路测试** | **预留（待开发）** | 已提供导航入口与只读规划说明；待 P2-F / R07 / R08 仅连接授权隔离测试环境验证 FAPI-01～FAPI-07、JWT/RBAC、密码回退与脱敏审计。 |
| **真实相机 + 香港隔离诊断环境联调** | **尚未进行** | 新 `EXPLORATORY` 模式的真人多试次运行须另行获 walker 书面授权登记，不得将旧预注册最多两组授权直接外推为多试次授权。 |

---

## 2. 两种运行模式与启动命令

所有命令在仓库根目录 `D:\学习用\大二下\小学期` 的 Windows PowerShell 5.1 中执行；令牌仅通过临时环境变量注入本地 Bridge，绝不写入脚本、日志或浏览器。

### 2.1 模式一：`EXPLORATORY` 自由调试模式（日常开发推荐）

特点：
- 支持自由选择 `TURN_LEFT` 或 `TURN_RIGHT`、先右后左、连续同方向、左转失败后直接测右转、主动取消后立即发起新试次、突破原有最多两次提交限制（受默认会话有效期 240 分钟与最大试次上限 200 保护，防无限无人值守）。
- 禁止自动重试与并发试次；普通失败仅结束当前试次并清理本地内存帧，无需重启 Azure / SSH 隧道 / Bridge。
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

**获书面放行后的真人自由调试启动示例（需先按 [D.4 启停 SOP](p2-d4-diagnostics-sop.md) 启动香港隔离诊断容器并建立严格 Ed25519 SSH 隧道 `127.0.0.1:8879`）：**

```powershell
$diagSecret = Read-Host '本次独立诊断临时令牌' -AsSecureString
$env:FACE_DIAG_TOKEN = ([pscredential]::new('p2-d4', $diagSecret)).GetNetworkCredential().Password
try {
  node frontend/tools/p2-d4-diagnostics/diag-bridge-server.mjs --mode exploratory --allow-camera --port 8766 --upstream http://127.0.0.1:8879 --session-ttl-min 240 --max-trials 200
} finally {
  Remove-Item Env:FACE_DIAG_TOKEN -ErrorAction SilentlyContinue
  $diagSecret.Dispose()
}
```

### 2.2 模式二：`PREREGISTERED` 正式预注册验收模式（默认兼容 v3-capture-lock）

特点：
- 不传 `--mode` 或显式传 `--mode preregistered` 时启用，**完整保留既有 v3-capture-lock 严格规则**：固定先左后右、每组 6 帧、最多两组、左转五项门禁与同帧对照全过才开放右转、页面绑定与采集锁、换页/中断硬停、迟到响应不可覆盖已停状态。
- 模块 B 在此模式只显示锁定说明；Bridge 拒绝活体专项路径。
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
2. 核对顶部状态栏：运行模式徽章（`EXPLORATORY`）、客户端模型与服务端协议基线、脱敏文件名；可点击「检查诊断上游」确认连接为 `UP`。
3. 在模块 A 选择动作方向（「向左转头（自身左肩）」或「向右转头（自身右肩）」，画面为非镜像预览）。
4. 真实相机模式须确认画面无旁人、勾选书面放行复选框，主动点击「开始本次测试」。
5. 按三阶段提示完成正脸 → 转头 → 回正采集（6 帧自动达标后自动释放帧源进入待确认态）。
6. 在内存确认区核对正脸预览，点击「确认提交诊断」（客户端先重新解码并复核 6 张最终 JPEG，再发送同一组 JPEG 给上游）。
7. 在右侧查看结构化总体结果（`PASS / REJECT / ABORTED / INTERRUPTED / UNKNOWN_RESULT`）、五项推理子门禁、同帧一致计数及分阶段耗时；在底部历史区按方向/结果筛选、点击任一行查看脱敏详情，或导出白名单 JSON/CSV 汇总。
8. 普通失败或取消后可直接重新选择方向开始下一试次；全部结束后点击「结束会话」，依次关闭本地 Bridge、SSH 隧道及远端临时诊断容器，核查端口与资源完全释放。

### 3.1 模块 B：选择要验证的门禁

在 `EXPLORATORY` 模式下切到「模块 B」，空闲时选择专项。采集、复核、提交期间不能切换模块或专项。开始前确认所选专项、样本类别和动作，仍需手动确认提交。

| 专项 | 工作台采集 | 上游隔离诊断 | 可以说明什么 |
| --- | --- | --- | --- |
| B1 完整活体诊断 | 左或右，正脸 / 转头 / 回正，各 2 帧；共 6 帧 | `TURN_LEFT\|TURN_RIGHT`，3–8 帧；画质 → 动作 → 内部临时特征与连续性 → 被动 PAD → 最终对齐与特征门禁 | 五项门禁全部通过且 6/6 同帧对照一致，才记录为完整活体诊断通过。 |
| B2 独立被动 PAD | 动作为 `NONE`，正脸稳定采集 3 帧，每帧至少间隔 500 ms，无需转头 | `NONE`，1–3 帧；一帧输入需有一帧有效，两至三帧需至少两帧有效；对所有有效帧运行 PAD | 画质与 PAD 通过且 3/3 同帧人脸数一致。主动动作、连续性与特征提取均未执行，不能当作完整活体或认证通过。 |
| B3 主动与连续性 | 左或右，三阶段共 6 帧 | `TURN_LEFT\|TURN_RIGHT`，3–8 帧；仅运行画质、动作与使用内部临时特征的连续性判定 | 三项门禁通过且 6/6 同帧对照一致。被动 PAD 与最终特征验收均未执行，不能当作完整活体或认证通过。 |

工作台经 `POST /bridge/diag/liveness/analyze` 转发到隔离服务 `POST /diag/v1/liveness/analyze`。Bridge 将专项和动作绑定到当前试次，校验相应的 3 或 6 张 JPEG 与同长的客户端摘要；原模块 A 和预注册继续使用既有六帧路径。两条诊断路径共享上游在途保护。发现旁人入镜会锁定会话；断连与异常按原规则记录，不把未确认结果记为拒绝。

双模型可观察时，V1SE 和 V2 每有效帧各推理一次，沿用冻结预处理与融合判定。结果只显示模型/融合离散状态与计数；仅有融合布尔结果时，单模型显示 `NOT_OBSERVABLE`。专项结果均为 `notProductionAuth: true` 和 `fullAuthEligible: false`。测试输入、逐帧姿态、概率、明文向量和令牌不进入脱敏历史与导出。历史可按专项、方向或结果查看；多专项或多样本类别不显示合并通过率。

当前只使用 `SYNTHETIC_FIXTURE`。真人和获准非活体样本需另行授权及登记。本页合成通过不能用来推断真人活体能力、攻击拦截率或正式认证通过率。

---

## 4. 离线验证结果与合成界面截图

以下为本轮模块 B 施工的离线证据。Python 命令从 `services/face-auth/` 执行；其余测试和构建从 `frontend/` 执行。未重复全仓回归。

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

## 5. 模块 C / D 后续接入最小扩展点

1. **共享层复用**：新模块直接复用 `frontend/src/modules/face-capture/`（采集 FSM、平滑、JPEG 预算）、`diag-stats.mjs`（白名单投影、统计与导出）、`diag-evidence.mjs`（试次锁与追加式 JSONL 写入）、`diag-bridge-server.mjs`（同源/CSP/令牌隔离/SSRF 防护）与 `diag-ui.mjs`（状态卡片与历史表格）。
2. **模块 C（登记与 1:1 身份核验）**：只记录接入约定，本轮没有存储或路由。后续在隔离进程内以短生命周期的 `enroll / verify / clear` 处理临时模板，复用 `FaceLoginTxService` / `FaceAuthProperties` 的 128 维向量边界（范数 `[0.999, 1.001]`）、双精度余弦候选阈值 `>= 0.40`，要求 `modelVersion / preprocessVersion / policyVersion` 三项严格一致。不得返回或落盘明文向量。
3. **模块 D（完整认证业务链路）**：为隔离 Bridge 增加显式受控业务后端地址校验（仅授权隔离环境），封装 FAPI-01～FAPI-07 步骤面板（复用局部 401 处理且不向浏览器存储持久化 JWT），沿用显式白名单审计日志。
