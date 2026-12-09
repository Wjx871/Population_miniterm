# R07-A1：Nginx HTTPS 与人脸上传代理边界

施工分支：`personal/walker/face-auth/r07-a-https-ingress`；冻结 D3 基线：`5ef2a86c10c108f66a8319ff76c37f75d8b1c961`。本轮证据为 **E0（配置、语法、构建隔离）/ E1（Windows 回环合成验证）**。本轮不改变正式 **13/28 PASS（46.4%）**：G2 PASS，G0/G1/G3 BLOCKED，G4/G5 NOT_STARTED。接口仍以[人脸认证公共契约](../../api/face-auth-api.md)及[登录/RBAC 公共契约](../../api/auth-rbac-api.md)为准。

## 1. 环境和隔离范围

- Windows 回环：Node HTTPS 客户端 → Windows Nginx → 受控 Node HTTP 回环夹具（单/双上游）；业务矩阵另使用正常 Spring Profile 的 `IsolatedBusinessHarnessMain` → 内存 H2 与回环合成的私有推理 HTTP。JWT、鉴权、服务端挑战、模板加密和 Servlet 均经过正式代码，识别判定仍是合成替身。
- Nginx 使用仓外 `D:\tmp\yixun-r07-nginx\nginx-1.30.8\nginx.exe`；`nginx -V`：1.30.8、MSVC cl 19.44.35211 x86、OpenSSL 3.5.9、TLS SNI、`http_ssl`、`http_v2`、`http_realip`。完整编译参数见同目录 `nginx-v.txt` 与本轮 `summary.json`。本机签发工具为 `D:\Anaconda\Library\bin\openssl.exe`（OpenSSL 3.6.0）。
- 资产来自 [nginx.org 官方下载地址](https://nginx.org/download/nginx-1.30.8.zip)，已批准副本按下表校验；本机无 GPG，`.asc` 只校验文件字节，**没有执行 PGP 验签**。未重新联网下载。

| 文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `nginx-1.30.8.zip` | 2,775,867 | `ccd0c03ff665d4534e6595e455624ededc9eeb11a81a6a128920fcc928be1151` |
| `nginx-1.30.8.zip.asc` | 898 | `623d6d42c8739d19eb72fe5abfa3c5287edc1979c70c5016d2b0de37720cb798` |
| `nginx-1.30.8/nginx.exe` | 6,622,208 | `4114597a00814c144de174f7d2a586a0233e9bda53c5d39cc7a19c26438b5fad` |

每次运行单独签发有效期 2 天的测试根 CA、有效期 1 天且 SAN 同时含 `DNS:localhost` 和 `IP:127.0.0.1` 的叶证书。仅客户端显式加载当次 CA，严格验证链、名称和有效期；未知 CA 使用另一张有效的测试根，过期测试使用同一根签发且已过期的叶证书。证书、私钥、日志、生成配置及临时目录均在仓外运行根 `D:\tmp\yixun-r07-nginx\run-*`；不导入系统信任库，测试后回收证书相关目录。没有运行 Azure、MySQL、正式模型或摄像头。

## 2. 配置与信任边界

使用[单实例模板](../../../config/nginx/face-auth-https-isolated.conf.template)或[双实例模板](../../../config/nginx/face-auth-https-dual-isolated.conf.template)。`@@HTTPS_PORT@@`、`@@UPSTREAM_1_PORT@@`（双实例另需 `@@UPSTREAM_2_PORT@@`）由测试工具填入回环端口。独立 Nginx 前缀内放置 `tls/server.crt`、`tls/server.key`、`logs/`、`temp/`，先执行 `nginx.exe -p <prefix>/ -c nginx.conf -t`，再按相同前缀启动，结束以 `-s quit` 优雅停机。模板不接管团队入口，也不提供公有地址或直通私有诊断/推理。

| 边界 | 配置与验收口径 |
| --- | --- |
| FAPI-03、04、07（仅 POST） | 三条精确路径；`3m` 等于 3,145,728 B；保留 multipart 的 Content-Type/boundary 和帧顺序；HTTP/1.1；禁止请求/响应缓冲、重试、重定向改写；`Cache-Control: no-store`。 |
| URI 规范化 | 连续斜杠、点段、普通百分号解码按标准路径转发，仍受 3 MiB 和流式规则约束；尾斜杠、大小写、附加路径及矩阵参数显式拒绝，不能走通用 `/api/`。`/internal/`、`/diag/` 不转发。 |
| 其余 FAPI | 状态仅 GET/HEAD，复验/撤销/登录挑战仅 POST；不缓冲请求或响应，不重试，保留 Java JSON 错误和 `Retry-After`，附加 `no-store`。 |
| 原业务 multipart | `/api/` 保持 10 MiB 请求上限和普通业务所需的缓冲/Servlet 解析；在隔离环境用正式材料写入接口验证，而非调大人脸接口上限。 |
| 双实例 | 仅普通 `/api/` 的 GET/HEAD 允许按配置最多尝试两个上游；其余通过 `418 = @api_mutation` 保留方法与请求体再走不重试路径。精确人脸路由显式禁重试；报 502/503/504 或客户端中断都不能推断前一次业务事务已取消。 |
| 处理超时 | TLS/请求头等待 15 s，请求体读取间隔 30 s；人脸代理连接 2 s、发送间隔 12 s、读取间隔 10 s。Java → 推理的连接 1.5 s、读取 5 s 不变。`proxy_read_timeout` 是两次上游读取之间的空闲上限，不能当作整个请求 deadline；窗口为 Java 推理及 T1/T2 留量，A2 仍需记录真实耗时。 |

可信代理头由 Nginx 覆写：`X-Real-IP` 和 `X-Forwarded-For` 均为 `$remote_addr`，`Forwarded` 清空，`X-Forwarded-Proto` 为 `$scheme`，`X-Trace-Id` 为 `$request_id`；禁止上游 `X-Accel-Redirect` 重定向及 `X-Accel-Buffering` 启用缓冲。现有[团队容器配置](../../../config/nginx/population.container.conf)与[团队双实例配置](../../../config/nginx/population.dual.conf)使用 `$proxy_add_x_forwarded_for`，而[审计代码](../../../src/main/java/com/wjx871/population/audit/OperationLogService.java)读取首段 XFF，因此若入口直接接受客户端转发头，审计来源可失真。正式接入时，应在各目标入口覆写头并确保 Java 只接受可信代理进入；多跳代理的信任链另行确认。[挑战服务](../../../src/main/java/com/wjx871/population/faceauth/FaceLoginChallengeService.java)使用 Servlet 的 `getRemoteAddr()`；单跳代理下 IP 维度可能汇聚到代理地址。伪造 XFF 不会绕过当前限频，但流量汇聚会影响容量和公平性；不应通过全局信任转发头修复。

结构化 access 日志仅记录白名单方法、状态、耗时、Nginx 生成 trace ID 和上游地址，不记录请求路径、查询字符串、客户端头或请求体。隔离 `error_log` 使用 `emerg`，因为 Nginx 的普通错误消息可能携带原始请求行；这一取舍降低请求级诊断细节，A2 不可为排障把含原始请求数据的 debug 日志长期打开。

## 3. 可复现验证和证据

在仓库根运行；不需要系统 Nginx、受信任根证书、数据库实例或云凭证。

```powershell
node scripts/ops/verify-r07a-https-ingress.mjs
mvn.cmd -o '-Djdk.httpclient.disableRetryConnect=true' '-Dpopulation.datasource.replica.enabled=false' '-Dpopulation.redis.enabled=false' '-Dtest=FaceMultipartServletTest,FaceP2D1BusinessFlowIntegrationTest' test
powershell.exe -NoLogo -NoProfile -File scripts/windows/tests/face-workbench-ops.tests.ps1
```

正式前端构建命令（在 `frontend/`）：`npm.cmd run build -- --outDir D:/CodexTemp/p2-r07-a1-dist-check`。运行器用离线 Maven 生成 test classpath，直接按 PID 启停 Java，`R07A_HARNESS_RUN_DIR` 只开启 test classpath 的回环探针和仓外临时目录；Java 与 Node 之间仅用进程 stdin/stdout 发送临时合成测试控制；控制接口不对网络暴露，不进入生产产物。默认会跑全矩阵；`--edge-only`、`--java-only` 为排查模式，各自显式标记另一部分为跳过，不能代替完整验收。

| 验证 | 退出码及计数 | 等级 |
| --- | --- | --- |
| `node scripts/ops/verify-r07a-https-ingress.mjs` | **0；28 通过、0 失败、0 跳过**。Windows Nginx 和 Java/H2 一轮完整覆盖。 | E0/E1 |
| Maven：`FaceP2D1BusinessFlowIntegrationTest` 与 `FaceMultipartServletTest` | 0；7 + 5 通过，0 失败／错误／跳过；完成最终测试夹具改动后复跑。 | E1 |
| Windows PowerShell 5.1 A/B/C 启停专项 | 0；27 通过、0 失败或跳过。仅离线适配器和回环探针。 | E0/E1 |
| `nginx.exe -t` 与现有配置兼容性 | 隔离单/双实例渲染配置均通过；团队配置在仓外封装的 4 个语法验证（容器版及 round robin / least conn / ip hash）均通过。临时副本仅映射本机路径、端口及容器 DNS 名；未证明容器运行。 | E0 |
| Vite 正式构建及隔离 | 0；2,501 模块、169 个产物文件；0 工作台/R07 测试引用、证书、私钥、`.wasm` 或 `.task`；构建目录已移入回收站。 | E0 |

| 合成矩阵 | 实测结果 |
| --- | --- |
| HTTPS 信任 | TLS 1.2/1.3 均成功；错误 SAN、另一个 CA、过期叶证书均在握手拒绝，分别为 `ERR_TLS_CERT_ALTNAME_INVALID`、`UNABLE_TO_VERIFY_LEAF_SIGNATURE`、`CERT_HAS_EXPIRED`。 |
| 精确上传 | 非 POST 405；大小写/尾斜杠/子路径和私有路径 404；三种规范化路径仍受 3 MiB 限额。正好 3,145,728 B 到达合成上游；3,145,729 B 收到非 JSON 413，上游派发 0。已知长度、Chunked、慢速分片均在发送完毕前到达上游，完整流字节校验一致；取消后上游收到中止。 |
| 代理无重试 | 复验、登记、更新、撤销、登录挑战、登录依次返回 `502/502/503/504/502/502`，每路主上游收到一次完整请求体，备用均为 0；连接断开和读超时由 Nginx 产生 HTML。普通写请求上游 502 后未转发到备用；正常 301/302/307 保留原始 Location 与已到达上游的 POST 方法和正文。GET/HEAD 在主上游返回 503 或无监听时均切备用并返回 200；Windows 闭端口可能等到 2 s 连接超时后回 HTML 504，仍未向备端回放写请求。 |
| 真实 Spring/H2 正常闭环 | 密码登录、本人状态、复验、登记、ACTIVE、更新、公开挑战、合成匹配登录与原 LoginVO、`/api/auth/me`、RBAC 200/403/401、撤销、撤销后人脸 401、密码回退及旧 JWT 401 均通过。3 帧登记、6 帧更新、8 帧登录的帧序和每帧 SHA-256 在私有推理替身逐个一致；旧登记时间保留、更新版本变化。 |
| 真实 Spring/H2 拒绝及恢复 | 重复字段 400，单帧 204,801 B 由 Java 返回 JSON 413；异人合成特征/撤销后登录 401 且原会话不受公开 401 影响；最高管理员登记 403；已消费挑战 409；经测试夹具调整 H2 挑战时间的真实过期分支 410；密码复验和活体失败 422；推理 503 后挑战仍不能重放，密码/状态 200、故障仍挂起时本人撤销 200。30 次公开挑战后，再用不同伪造转发头和用户名发起第 31/32 次，实际返回 429，`Retry-After` 与 JSON 提示一致。 |
| Nginx/Servlet 不落盘对照 | 同一人脸入口打开缓冲、body buffer 改为 8 KiB 的对照，2 MiB 合成体还未发完时捕获 client temp 文件，且上游收到 0 次。正式隔离配置下，上传、超限、取消、超时、断开时人脸请求/响应临时目录均为 0；真实 Java 人脸路径 0 个 Servlet 临时文件，普通 4 MiB 材料上传返回 201，大小和 SHA-256 与原样一致，并触发 Servlet 临时文件。 |

最终运行于 2026-12-09 晚（北京时间）。完整脱敏回执：`D:\tmp\yixun-r07-nginx\run-2026-12-09T12-51-04-112Z-0TxUqa\summary.json`，20,755 B，SHA-256 `b9c1025e78d98d8a975d073a3470333742d60dfd9cdccdd45ecc112da0618d23`。另外，`--java-only` 排查轮为 16 通过、0 失败、1 跳过，`--edge-only` 排查轮为 18 通过、0 失败、1 跳过；完整口径以上述 28/28 为准。

- 并发：6 个 3,145,727 B 合成体并发保持在途，同时做部分体取消和完整体上游超时；6 个完成请求全为 200，取消传到上游，超时为非 JSON 504，压力中真实 Java 健康 200，故障后 Nginx 健康 200。近限载荷检验的是 Nginx 总体积边界，真实应用允许的单帧及帧数限制由另外的 Java 矩阵检查。
- 资源：14 个 Nginx 主/子进程采样中，**每项的单进程最大值**（前／中／后）分别为 Working Set **12.91／31.18／13.02 MiB**、Private Bytes **3.09／21.28／3.17 MiB**、句柄 **168／174／168**；独立 Java 压力中为 **348.75 MiB／395.38 MiB／795**。仅为一次短时并发采样，不能外推生产容量，也不证明长期资源平稳。
- 落盘观察：相同路由缓冲对照见到 **1 个 Nginx client-body temp 条目**；单/双实例人脸请求和并发场景 client/proxy temp **0/0**。阈值 `0B` 时 Java 人脸 Servlet 创建事件 **0**，4 MiB 普通材料创建事件 **4**、真实响应 **201**。
- 安全与资源收尾：14 个 Nginx access/error 日志共 28,344 B，137 条 access 记录，临时口令/JWT/挑战/内部令牌及合成 multipart 原始标记 **0 命中**；回执同样扫描。Nginx master/worker 与 Java 共 15 个 PID 已退出，13 个端口标记均不可连（含语法和故障探针的预留端口），另核对 `8080/8766/8879/13308/13328/18870` 无监听。测试证书和私钥已移入回收站；脱敏回执、Nginx 配置副本及日志留在仓外。

## 4. 不落盘证据的边界

Windows 运行根的 `temp/client` 和 `temp/proxy` 是普通磁盘目录，与 Linux 容器的内存文件系统不是一回事。实时事件与轮询、事后扫描并用；先故意打开请求缓冲并减小 body buffer，用合成负载造出临时文件证明探针有效。人脸路径使用流式请求、禁响应缓冲，同时把 body buffer 支持到同一路由 3 MiB 上限。判断流式是否生效要看客户端还没送完时上游是否已收到首段；单纯增大缓冲阈值后观察到零文件不充分。已知长度超限可在转发前返回 413；流式 Chunked 超限时可能已经发送一部分，不能对后端零接收或已回滚作保证。

测试 Java Servlet 阈值为 `0B` 且用本轮独立目录；人脸经过专用解析路径，普通材料上传经过 Servlet。普通材料按业务用途写到独立合成测试存储，不能将它计为人脸原图落盘，也不能把其测试存储路径当成生产配置建议。

Windows 便携 Nginx 不具备 Linux 容器原生只读根、tmpfs、cgroup 隔离和相同的多 worker 并发行为。本轮采样的 Windows Working Set、Private Bytes、句柄和临时目录只是本机证据。Linux `nginx:stable-alpine` 还需固定镜像 digest、只读根与必要可写宿主层、对临时路径显式挂载有界 tmpfs、限制容器内存并核查 Swap；tmpfs 并不自动禁止换页，普通磁盘文件和宿主卷/日志可能独立保留，删除未必等同于不可恢复。还需分别验证浏览器生命周期、Servlet/Java、Python 的 `SpooledTemporaryFile`、模型内存、容器 writable layer、日志、故障转储、代理层、Swap 与文件清理、宿主机保留策略。上述矩阵不足以宣布 CP-43 全链路不落盘通过。

## 5. R07-A2 实机 SOP（本轮不执行）

1. **前置放行。** 记录本轮证据 SHA、获准拓扑和操作者；只用程序合成帧，不启相机。复核目标 Azure、镜像、模型资产/运行准入、数据路径、宿主日志/存储与测试时限。D3 的 G2 不自动放行 G0/G1/G3。使用[既有 D2 隔离环境 SOP](p2-d2-real-integration-plan-and-sop.md) §2–§5；不要引入系统 MySQL 或团队共享库。
2. **准备独立持久库与私有推理。** 复用获准的隔离 MySQL 8.4.8 `127.0.0.1:13328/face_d2_app`；核对 datadir、UUID、最小 DML、撤销水位 READY、连接池与固定恢复状态路径。按 SOP 使用 Tailscale `100.105.79.96`、固定 Ed25519 主机指纹与 `StrictHostKeyChecking=yes`；不自动回退公网。只启获准的正式推理容器 `yixun-face-auth-p2-c`，核实固定镜像 `sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d` 与五件资产/只读挂载；保持远端 `127.0.0.1:8870`，本机回环 SSH 转发 `127.0.0.1:18870`，不打开 VM 公共推理端口。按 SOP 核对无令牌 401、带令牌健康/就绪 200、诊断路径 404。
3. **组装 HTTPS 路径。** 启动受控的 D2 测试 Harness，按 SOP 检查回环 PID、HMAC 实例证明、版本、持久撤销和真实健康：`HTTPS 客户端 → Nginx → Java → 本机 18870 / SSH → Azure 8870 → 正式 Python`，Java 另连 D2 专用 MySQL。先在回环直接验证 `D2-HARNESS-V1` 与 PID、端口、配置摘要，确认本轮端口归属后再填模板；不将证明接口代理到 HTTPS 客户端。若通过校验后的端口直接向 Harness 送 POST，每次带独立 `X-D1-Operation-Id`，不修改正式公共契约；结果未知时按关联操作的 FINISHED 证明及数据库状态处理。证书和凭据走本轮受控注入；各层均用仓外独立探针目录。先从单实例执行。若目标是 Linux 配置，单独记录镜像 digest、卷/权限、tmpfs、可写层、内存及交换空间；不直接把 Windows 脚本的绿灯带入 Linux 结论。
4. **跑边界与故障探针。** 从 HTTPS 端走三条人脸上传和其它有状态 JSON 路由，记录固定上限、帧序与实际结果、HTTP/Java 错误码和读耗时。合法合成帧被正式模型拒绝时如实记拒绝；不写假模板。测试已知长度超限、分片、慢请求、取消、受控中断自有隧道、非 JSON 502/504、密码及状态/撤销独立、已消费挑战不能重放。结果未知先等旧事务可证实结束，再按 D2 SOP 做状态核对；不要重新发送旧挑战。双实例与负载结论仅在目标环境真跑后记录。
5. **收尾。** 核对各层观测目录前后差异、日志、容器 diff/`/tmp`，保留脱敏计数与范围；按归属退出 Nginx、Java、SSH 隧道和独立 MySQL，正式容器恢复启动前状态，不关 VM、不删恢复标记或历史证据。没有获批真人或团队环境放行时，不推进正式 Vue 真人或 R08 评测。

## 6. CP 证据回填建议（待小 g 裁定）

| CP | 本轮支持的条件 | 尚缺证据与建议 |
| --- | --- | --- |
| CP-40 | Windows HTTPS、代理与真实 Spring 的 FAPI 上传限制、错误语义及原材料上传；本机双上游读写策略。 | 缺目标部署的 Nginx→Spring→正式 FastAPI 和获准 HTTPS 真机，补 A2/R07 后裁定；不更改当前状态。 |
| CP-34 | 合成回环中私有推理拒绝/503、非 JSON 502/504、公开 401、密码/状态/撤销隔离、一次派发和限频。 | 需将正式模型、目标代理及既有 D2 故障证据按原条件组合复核；继续 BLOCKED。 |
| CP-43 | Windows Nginx 磁盘目录正反对照和 Servlet 观察，辅以合成日志扫描。 | 缺浏览器、目标容器/Python、宿主 Swap/日志/备份等全链路证据；不更改当前状态。 |
| CP-44 | 前置加固及合成故障/恢复测试素材，包含密码回退和写请求不重试。 | 缺团队两人正式页面演练、目标环境断网/停服务/开关/未知结果恢复证据；不更改当前状态。 |
