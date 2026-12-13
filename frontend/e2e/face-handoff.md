# 张蕊：人脸认证 Vue 前端交接

记录日期：2026-12-13。分支：`personal/zhangrui/face-auth/vue-integration`。
基线：`5ef2a86c10c108f66a8319ff76c37f75d8b1c961`。
本轮仅修改前端源码与前端联调脚本；旧目录的未提交工作保留，没有推送任何远程分支。

## 完成范围

- `/login`：保留密码登录，增加人脸登录入口，保留账号和安全的返回地址。
- `/face/login`：账号、采集引导、自动上传、原 `LoginVO` 入用户 store；公开接口不带 Bearer，公开 401 保留已有会话。
- `/face/manage`：本人状态、登记/更新/撤销时间、更新入口、密码确认撤销、最高管理员遗留模板清理；顶栏和个人安全菜单均可直达。
- `/face/register?purpose=enroll|update`：动态同意文本与版本、密码复验、三阶段采集、确认、同一挑战内重拍、一次提交。
- 严格复用 `src/modules/face-capture/index.js` 的 reducer、时钟/RTT、动态策略、调度器、合成帧与姿态源、JPEG 编码、FormData 构造器；没有修改内核或引入诊断工作台。
- FAPI-01～07 直接调用 Java。无浏览器假接口、无场景 Header、无私有上传字段；上传超时 15 秒；429 不自动重试；不确定写入先查询状态。
- 取消、切路由和后台中断时失效异步回调，停止采集并释放内存预览；采集图像与挑战不写入浏览器存储。

## 本地启动

需要 JDK 17 或兼容版本、Node、Microsoft Edge。以下命令从仓库根目录运行，首次先在 `frontend/` 执行 `npm.cmd ci`。

窗口一：

```powershell
.\frontend\e2e\start-face-mock.ps1 -Scenario M04
```

窗口二：

```powershell
.\frontend\e2e\start-face-frontend.ps1
```

前端 `http://127.0.0.1:5190/face/login`，隔离后端 8081。
仅使用仓库 H2 合成账号：`viewer / 123456`；M10 用 `admin / 123456`。
M04 初始已有有效模板，可验证登录、更新和撤销；首次登记请将后端重启为 M01。
重启会重置内存数据与签名密钥，浏览器旧会话需要重新登录。

**本机启动差异：** Maven 的 `useTestClasspath=true` 带入了 H2 依赖，却未把 `target/test-classes` 加入运行 classpath；未加载 schema 时登录会出现 500。启动助手增加 `--spring.sql.init.schema-locations=file:src/test/resources/schema.sql`，使用已有合成表，无后端源码变更。

合成帧由开发开关 `VITE_FACE_SYNTHETIC=true` 控制，并且仅在 `import.meta.env.DEV` 下启用。它只替换采集源，接口始终发往 Java；页面有明显提示。生产构建不会启用合成采集。

## 重复验证

先启动对应场景的后端，再在 `frontend/` 执行：

```powershell
$env:FACE_SCENARIO = 'M04'
node e2e/face-handoff-check.mjs
```

场景通过后可执行 `node e2e/face-handoff-ux.mjs`，其前置条件是 M04 后端。
正常场景脚本不拦截后端响应；额外交互检查中明确模拟了网络迟到和代理非 JSON 错误。
输出在被 Git 忽略的 `test-results/face-handoff/`；脚本只输出请求元信息与断言结果，不输出 JWT、挑战或图片。

覆盖错误变体的后端启动例：

```powershell
.\frontend\e2e\start-face-mock.ps1 -Scenario M06 -FaultRoute LOGIN -FaultCode MULTI_FACE
.\frontend\e2e\start-face-mock.ps1 -Scenario M07 -FaultRoute UPDATE -FaultCode LIVENESS_FAILED
.\frontend\e2e\start-face-mock.ps1 -Scenario M14 -EightFrames
```

对应前端检查的 `FACE_VARIANT` 分别为 `MULTI_FACE`、`update-failed`、`eight`。普通场景请移除该变量。
全部变体包括 M01 `enroll422`、M06 `MULTI_FACE/LOW_QUALITY/LIVENESS_FAILED`、M07 `update-failed`、M11 `template-conflict`、M14 `eight`。

## 实测结果

Windows / JDK 17.0.15 / Node 24.18.0 / Edge 无头真实浏览器；Java face-mock / H2；全程合成数据。各项分批执行，脚本文案匹配与等待条件修正后重跑未通过项。最终结果如下，摘要见 `face-handoff-summary.json`。

| 检查 | 结果 |
| --- | --- |
| 原有前端单元/契约回归 | 265/265 PASS |
| 最终生产构建 | PASS |
| M01～M14 + 7 个错误/策略变体 | 21/21 PASS |
| 额外交互/网络边界检查 | 6/6 PASS |

| 场景 | 已核对行为 | 结果 |
| --- | --- | --- |
| M01 | 首次登记、密码错误保持会话；另测登记 422 | PASS |
| M02 | 预览重拍复用同一挑战，无第二次复验 | PASS |
| M03 | 提交 410，状态不变，重新复验获取新挑战 | PASS |
| M04 | 公开挑战、6 张 JPEG 登录、原 store 与 /auth/me | PASS |
| M05 | 公开 401 不清除现有会话，公开请求无 Bearer | PASS |
| M06 | NO_FACE、MULTI_FACE、LOW_QUALITY、LIVENESS_FAILED 局部提示 | PASS |
| M07 | 更新版本变化、原登记时间不变；失败保留旧模板 | PASS |
| M08 | 撤销密码错误保留会话，成功后 REVOKED，原 JWT 可用 | PASS |
| M09 | 503 提供密码回退，状态与撤销独立可用 | PASS |
| M10 | 管理员可清理遗留模板，不能登记或更新 | PASS |
| M11 | CHALLENGE_INVALID 放弃挑战；TEMPLATE_CONFLICT 重新查询 | PASS |
| M12 | 429 冷却且不重试；失效 JWT 受保护请求触发登出 | PASS |
| M13 | 登出后旧 JWT 401，重新登录后原模板保留 | PASS |
| M14 | 6/500/8 与 8/750/8 均按策略上传 | PASS |

额外六项：390px 手机布局与密码回退、采集中取消后无上传、迟到挑战不重开采集、上传取消后查询真实状态且忽略迟到成功、非 JSON 413、非 JSON 502 后查询状态且不重放。

## 后续交给 walker

本轮遵循冻结公共上传契约 v1.0，采集语义按交接要求的 v1.1，未扩展任何字段。没有后端接口阻塞问题；启动 schema 参数的差异已记录。

尚待下一阶段：真实摄像头与同源 MediaPipe 资产的准入/托管、真实 Java/MySQL/Azure 接入、实际识别与 PAD、HTTPS/多实例验收。这些结果不由合成场景替代。

真实模式默认不启用尚未就绪的模型。待资产与承载路径确认后，接好核心适配器约定的 `/worker-mediapipe.mjs`、`/assets/mediapipe/wasm`、`/assets/mediapipe/face_landmarker.task`，再显式开启 `VITE_FACE_MEDIAPIPE_ENABLED=true` 并关闭合成开关。当前默认会清楚提示采集引导未就绪，并保留密码回退。

本轮没有捆绑旧目录下载的 SDK/WASM/模型；课程是否允许单机回环托管由双方按原准入文档确认。推送前需要张蕊按先前约定确认；本轮不会自动推送或发送消息给同学。
