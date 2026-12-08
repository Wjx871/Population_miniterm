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
| **模块 B：主动与被动活体检测** | **预留（待开发）** | 已提供导航入口与只读规划说明，不提供虚假可执行操作；待 P2-D.5 / P2-E 专项接入主动/被动/连续性分项诊断与获准非活体样本拒绝测试。 |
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
2. 核对顶部状态栏：运行模式徽章（`EXPLORATORY`）、客户端与服务端模型版本、脱敏文件名；可点击「检查诊断上游」确认连接为 `UP`。
3. 在模块 A 选择动作方向（「向左转头（自身左肩）」或「向右转头（自身右肩）」，画面为非镜像预览）。
4. 真实相机模式须确认画面无旁人、勾选书面放行复选框，主动点击「开始本次测试」。
5. 按三阶段提示完成正脸 → 转头 → 回正采集（6 帧自动达标后自动释放帧源进入待确认态）。
6. 在内存确认区核对正脸预览，点击「确认提交诊断」（客户端先重新解码并复核 6 张最终 JPEG，再发送同一组 JPEG 给上游）。
7. 在右侧查看结构化总体结果（`PASS / REJECT / ABORTED / INTERRUPTED / UNKNOWN_RESULT`）、五项推理子门禁、同帧一致计数及分阶段耗时；在底部历史区按方向/结果筛选、点击任一行查看脱敏详情，或导出白名单 JSON/CSV 汇总。
8. 普通失败或取消后可直接重新选择方向开始下一试次；全部结束后点击「结束会话」，依次关闭本地 Bridge、SSH 隧道及远端临时诊断容器，核查端口与资源完全释放。

---

## 4. 离线验证结果与合成界面截图

| 验证项 | 命令（在 `frontend/` 执行） | 结果 |
| --- | --- | --- |
| 严格预注册模式回归（D.4 v3） | `node --test tools/p2-d4-diagnostics/diag-evidence.test.mjs` | 15/15 通过，0 失败，退出 0 |
| 自由调试工作台专项单测（A/B/C + R01/R02/R03） | `node --test tools/p2-d4-diagnostics/workbench.test.mjs` | 14/14 通过，0 失败，退出 0（覆盖多人安全锁纵深防御、独立上游在途保护与健康恢复、四类非通过结果分离、TTL 到期/启动确认丢失及 v2 归档回执 SHA-256 校验） |
| 严格模式 Chrome 合成端到端 | `node tools/p2-d4-diagnostics/verify_d4_diagnostics.mjs` | PASS，0 外联 / 0 相机 / 0 存储 / 0 令牌泄露 / 0 报错，退出 0 |
| 自由调试工作台 Chrome 合成端到端 | `node tools/p2-d4-diagnostics/verify_workbench.mjs` | PASS（主流程 4 试次 + 模块 A/B/C/D 导航/筛选/详情/重载/关闭 + R01 采集期与编码复核期双重多人安全锁 + R03 取消即启与复核失败收口），退出 0 |
| 前端既有单测回归 | `npm.cmd run test:unit` | 265/265 通过，0 失败，退出 0 |
| 生产构建产物隔离 | `npm.cmd run build -- --outDir D:/CodexTemp/p2-d4-workbench-dist-check` | Vite 构建通过，产物中 0 工作台脚本、0 `.wasm`、0 `.task` |

纯合成测试界面截图（仅程序合成数据，不含真人面部或敏感信息）：
- 模块 A 自由调试工作台完整界面：[p2-d4-workbench-module-a-exploratory.png](evidence/p2-d4-workbench-module-a-exploratory.png)
- 模块 B 待开发占位界面：[p2-d4-workbench-module-b-placeholder.png](evidence/p2-d4-workbench-module-b-placeholder.png)

---

## 5. 模块 B / C / D 后续接入最小扩展点

1. **共享层复用**：新模块直接复用 `frontend/src/modules/face-capture/`（采集 FSM、平滑、JPEG 预算）、`diag-stats.mjs`（白名单投影、统计与导出）、`diag-evidence.mjs`（试次锁与追加式 JSONL 写入）、`diag-bridge-server.mjs`（同源/CSP/令牌隔离/SSRF 防护）与 `diag-ui.mjs`（状态卡片与历史表格）。
2. **模块 B（活体检测）**：在 `diag-evidence.mjs` 放开 `X-D4-Module: B_LIVENESS`，扩展上游诊断接口与白名单投影字段以独立呈现主动活体、被动活体（V1SE/V2 融合）与跨帧连续性子结论，并在前端注册模块 B 面板。
3. **模块 C（登记与 1:1 身份核验）**：在隔离诊断服务端新增短生命周期**内存临时模板**接口（enroll / verify / clear，绝不明文落盘或返回 128 维向量），复用项目冻结余弦匹配与阈值；Bridge 放开 `C_ENROLL_VERIFY` 路由并在前端呈现“临时模板状态 + 跨组 1:1 核验结论”。
4. **模块 D（完整认证业务链路）**：为隔离 Bridge 增加显式受控业务后端地址校验（仅授权隔离环境），封装 FAPI-01～FAPI-07 步骤面板（复用局部 401 处理且不向浏览器存储持久化 JWT），沿用显式白名单审计日志。
