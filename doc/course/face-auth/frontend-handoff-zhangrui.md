# 人脸认证前端交接说明（张蕊）

| 属性 | 内容 |
| --- | --- |
| 前端负责人 | 张蕊 |
| 分支 | `personal/zhangrui/face-auth/vue-integration` |
| 交付 Commit | `898fc3f`（feat(face-auth): integrate Vue flows with isolated backend handoff） |
| 基线 | `personal/walker/face-auth/p2-d3-backend-handoff` @ `5ef2a86`（后端冻结交付基线） |
| 日期 | 2026-12-13 |

## 1. 交付结论

前端已按冻结公共接口 v1.0 完成人脸登录与管理页面的正式实现，并在本地 `face-mock` 隔离后端上完成联调验证：

- **API 层 M01~M14 全部通过**（登记、本地重拍、挑战过期、人脸登录、公开统一拒绝、视觉失败、模板更新、本人撤销、服务降级、管理员受限、挑战无效、限频、登出撤销、采集策略 6/500/8）。
- **UI 层关键链路全部通过**（真实浏览器 + 合成帧模式）：密码登录 → 人脸登记（同意 + 密码复验 → 三阶段引导采集 → 内存预览确认 → 提交 → ACTIVE）→ 登出 → 人脸登录（公开挑战 → 采集 → 自动提交 → 复用 LoginVO 进入系统）→ 本人撤销（密码复验 → REVOKED）→ 撤销后人脸登录被拒（401 FACE_AUTH_FAILED 统一提示）→ 密码登录始终可用。
- 采集采用姿态达标驱动（v1.1 拟议语义）：正脸 / 微转头 / 回正三阶段按 `floor(targetFrames/3)` 配额（6→2/2/2，8→2/2/4，3→1/1/1），未达标不推进、不盲采；`captureIntervalMs` 作为相邻保留帧最短间隔；镜像仅用于预览，分析与上传均为非镜像。

## 2. 前端改动文件清单

```
frontend/src/api/face.js                     FAPI-01~07 请求层（frozen v1.0 契约）
frontend/src/api/request.js                  拦截器分流：facePublic 不带 Bearer、公开 401 不触发全局退出
frontend/src/features/face/captureSession.js 采集会话（资源调度 + CAPTURE_FRAME 编码回路）
frontend/src/features/face/useFaceFlow.js    页面状态机与交互流
frontend/src/features/face/policy.js         策略校验与挑战时钟
frontend/src/features/face/face.css          人脸页面样式
frontend/src/modules/face-capture/*          仓库交付的采集内核（本分支随基线带入，未修改）
frontend/src/views/face/FaceScan.vue         人脸登录/登记/更新共用采集页
frontend/src/views/face/FaceManage.vue       人脸登录管理页（状态 + 能力驱动操作 + 撤销）
frontend/src/views/Login.vue                 登录页新增"人脸登录"入口
frontend/src/router/routes.js                新增 /face/login、/face/register、/face/manage
frontend/.env.local（本地，gitignore）       VITE_FACE_SYNTHETIC / VITE_BACKEND_TARGET
```

未修改后端 Java（`src/main/**`）、Python 推理、数据库迁移（`doc/database/**`）及后端文档。

## 3. 路由与页面入口

| 路由 | 页面 | 入口 | 鉴权 |
| --- | --- | --- | --- |
| `/face/login` | FaceScan（登录模式） | 登录页"人脸登录"按钮 | 公开 |
| `/face/register` | FaceScan（登记/更新模式，`?purpose=update`） | 人脸登录管理页"开始登记/更新人脸" | Bearer |
| `/face/manage` | FaceManage（人脸登录管理） | 侧边栏"个人安全"组 | Bearer |

## 4. 本地联调环境跑法

### 4.1 face-mock 后端（H2 内存，7 个真路由 + M01~M14 场景）

```powershell
$env:FACE_MOCK_SHELL_ENABLED = 'true'
$env:FACE_MOCK_DEDICATED_ISOLATION = 'true'
$env:FACE_MOCK_JWT_SECRET = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(48))
./mvnw.cmd test-compile spring-boot:run '-Dspring-boot.run.profiles=face-mock' `
  '-Dspring-boot.run.useTestClasspath=true' `
  '-Dspring-boot.run.arguments=--spring.sql.init.schema-locations=file:src/test/resources/schema.sql --spring.sql.init.encoding=UTF-8 --face.auth.mock-shell.scenario=M04'
```

场景切换 = 改最后的 `M01`~`M14` 重启。fixture 账号 viewer/admin，密码 123456，consent 版本 `face-consent-v0.2`。

### 4.2 前端

```powershell
cd frontend
# 合成帧模式（无摄像头/模型）：.env.local 设 VITE_FACE_SYNTHETIC=true
# 后端切换：vite 代理目标读进程环境变量（非 .env）
$env:VITE_BACKEND_TARGET = 'http://127.0.0.1:8080'   # 或 8081 双后端并行
npm run dev
```

### 4.3 联调中修复的坑（供后续环境参考）

1. **H2 空库**：`useTestClasspath` 未生效时 schema.sql 不会自动执行，登录 500；需显式传 `--spring.sql.init.schema-locations=file:src/test/resources/schema.sql`。
2. **中文乱码**：Spring 执行 schema 默认用平台编码（Windows GBK），需加 `--spring.sql.init.encoding=UTF-8`。
3. **vite 代理目标**：读 `process.env.VITE_BACKEND_TARGET`（shell 环境变量），写 `.env.local` 无效。
4. 浏览器后台标签页定时器节流会拖慢合成帧采集（前台正常），非代码问题。

## 5. 已知事项

- 本机 MySQL 8.0.40 无法执行 `V4_022_face_auth_core.sql`（脚本预检要求 MySQL 8.4 与显式授权 schema，属隔离环境门禁，非缺陷）；本地真实模式人脸能力默认关闭。
- 采集引导候选配置（`modules/face-capture/candidate-config.js`）为 P2-D4 候选值，未校准；`stableFrames/stableWindowMs` 等阈值待实拍校准。
- 本地推拉 GitHub 需代理（本机直连 github.com 不稳定）。

## 6. 待确认口径

1. 上传沿用冻结 v1.0；采集引导按 v1.1 拟议语义（姿态达标驱动、跨阶段最短间隔）——待双方书面确认后冻结 v1.1。
2. 课程最终演示是否采用单机回环运行 MediaPipe 资产（本机尚未配置模型资产，当前以合成帧联调）。
