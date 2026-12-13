# 张蕊｜人脸前后端联调交接

分支 `personal/walker/face-auth/full-stack-integration`，后端 `4a6852c3` + Vue `0cba5b07`。保留[上传契约 v1.0](../../api/face-auth-api.md)和 v1.1 引导语义。[原前端交接](frontend-handoff-zhangrui.md)中的 Mock 仅供隔离验证。

## 一、Windows 首次准备与启动

**全程留在 `personal/walker/face-auth/full-stack-integration`。** 公网提示词只用于 SSH 接入，不切回 `team-service-access`。使用启动器显示的 `http://127.0.0.1:<实际端口>`（默认 5180），不要用 localhost 书签，采集 Worker 只接受该 IPv4 回环源。

**授权先于使用。** 旧的本机无相机合成验证不授予张蕊真人测试或资产使用、分发权限。资产许可、下载来源和网络准入先确认；真人采集、处理目的、传至 Azure 的范围及留存规则须另行明确获准并取得张蕊本人知情同意，再由本人操作。未完成时只做离线准备，不开摄像头。不要录屏、导出 HAR 或保存原图、向量、口令和令牌。

用全新私有目录，JDK 17/21、Node 22.12+ 或 24、Python 3.10+、OpenSSH、官方 Windows MySQL 8.4.x ZIP（核验发行包后解压即可，不安装服务）。下例从仓库根 PowerShell 执行；先确认没有 DB、Spring、JWT、人脸或 Vite 环境覆盖。不要沿用 8.0.40 的 bin、数据目录或 3306。

```powershell
npm.cmd --prefix frontend ci
npm.cmd --prefix frontend run face:assets
npm.cmd --prefix frontend run face:assets -- --verify-only
python -m venv tmp/face-venv
.\tmp\face-venv\Scripts\python.exe -m pip install bcrypt
$mysql84 = 'D:\tools\mysql-8.4.8-winx64' # 改为实际解压根目录
.\tmp\face-venv\Scripts\python.exe scripts/windows/face-dev-db.py init --mysql-home $mysql84
```

- 仅首次 init，完成后已启动。独占回环 13338，库 face_integration，数据在 tmp/face-dev84；按 P1 历史投影执行基础结构、V4_001～022 和撤销水位激活，保留 8.4 门禁。仅启用合成 viewer，随机密码由本人在私有目录 tmp/face-dev84/viewer.txt 查看。start.local.env 含独立 DML 连接、JWT 与模板/限频密钥，与本地库成套保管；不要上传、打印或重新生成。已有配置、端口冲突或半成品先停查，禁止删库重置。仅在可信单用户开发机初始化。
- 后续同命令将 init 换为 start，核对 UUID 和 READY；先停前后端，再用 stop 关闭该实例。仅执行本项目 scripts/windows/stop-face-tunnel.ps1 关闭隧道，不停 VM。
- 资产工具优先复用已有 D:/CodexTemp/p2-d2-guide-assets，否则用用户目录 .yixun/p2-d2-guide-assets。锁定 tasks-vision 0.10.35、float16/1，SHA-256 不符停止，勿手动替换。Vite 开发服务只在启动校验通过后启用同源 Worker；缺失时先补齐再重启。不要设置 VITE_FACE_SYNTHETIC=true 或运行 Mock 启动器；生产构建不分发资产。

按[公网接入指引](team-face-tunnel-teammate-prompt.md)生成独立 Ed25519 密钥，只交 .pub 公钥给 walker；待其 grant 后保存可信单行 known_hosts，单独比对 SHA-256 指纹。无需 Tailscale。运行 scripts/windows/start_all.bat（或分别 start_backend.bat、start_frontend.bat），由受限账号自动取令牌、建立 127.0.0.1:18870；禁止直连 8870。若提示降级，先核对 VM / 正式容器、22 可达性、公钥授权、指纹、18870 归属、独立库与密钥；不要跳过校验。macOS 已有独立环境首次更新用 `bash scripts/macos/start.sh --build`，不套用 Windows 数据库脚本。

先用密码进入本人管理页，核对 FAPI-01 的 faceServiceAvailable=true。获准后仅本人、仅合成账号：确认同意版本 → 登记 → 退出后人脸登录 → 更新 → 本人撤销 → 验证人脸登录失败和密码回退。不用真实居民资料。提交超时先查状态，不重放挑战。

本轮无相机：Edge 同源 Worker 用程序生成的空场景/单脸得到 0/1，未外联；M04 单独用 H2 合成模式验证。Java + 8.4.8 + walker 既有私网通道访问 Azure 正式容器，密码登录、状态、复验与登出 200，无脸登记按预期 422 NO_FACE。未代测张蕊公网授权、摄像头或真人成功率。

## 二、复制给张蕊本地 Agent

```text
在新的私有目录只拉取 Wjx871/Population_miniterm 的 personal/walker/face-auth/full-stack-integration。
全程留在此联调分支，忽略旧公网提示词中切回 team-service-access 的指令。按启动器实际端口打开 http://127.0.0.1:<端口>，不用 localhost。
按 doc/course/face-auth/zhangrui-real-integration-handoff.md 第一节执行，先核查 JDK、Node、Python、OpenSSH、环境覆盖与端口。不要动现有 3306、8.0.40、旧库或密钥。
安装前端依赖，确认资产授权后运行 face:assets 和 --verify-only；独立安装或复用已核验的官方 MySQL 8.4 ZIP，按示例创建私有 venv，首次 init，已有完整配置仅 start，冲突停止。只回报版本、端口和 READY。
按 team-face-tunnel-teammate-prompt.md 在 tmp/ssh-yixun-face 创建专用 Ed25519 密钥，若已有则复用，绝不覆盖。只输出 .pub 公钥给我转给 walker；不得输出私钥、数据库密码、令牌或环境文件。
等待 walker 授权及可信单行 known_hosts 与独立指纹，核对后再运行 scripts/windows/start_all.bat；验证密码登录、FAPI-01 和无外联同源资源。只报告脱敏状态。禁止擅自启停云资源、改网络、提交文件或调用摄像头。真人采集及 Azure 传输待我本人知情同意且明确获准后由我亲自操作。
```
