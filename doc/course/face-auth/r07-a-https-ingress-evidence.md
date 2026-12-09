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

## 7. R07-A2：HTTPS 代理与真实隔离服务串联

运行基线：`personal/walker/face-auth/r07-a-https-ingress` @ `1b3c5e7dff549f7e7b1463f6e318a2f094d51e85`，外加本节列出的测试工具工作区改动。证据范围为 E2：只使用程序生成的 320×240 无脸 JPEG。未开浏览器或摄像头，未使用真人样本、未伪造模板、未改部署、生产开关、模型、版本或阈值。这里的 E2 只说明真实服务串联与合同边界，不评价真人识别或活体能力。

`Node 严格 HTTPS → Windows Nginx 1.30.8（原单实例模板）→ 正常 Profile 的 Java test-classpath Harness → 127.0.0.1:18870 / Tailscale SSH → Azure 回环 8870 的正式 Python`。Java 另连独立 MySQL 8.4.8 `127.0.0.1:13328/face_d2_app`。入口只听本机回环，不启诊断容器；普通 `/api/` 的 `10 MiB` 和人脸 `3,145,728 B` 上限分离。本地临时根 CA 2 天、叶证书 1 天，SAN 同时包含 `localhost` 与 `127.0.0.1`；不导入系统信任库。

复现命令（需本轮实机授权与既有 D2 准入，仓库根）：`node scripts/ops/verify-r07a2-real-https-ingress.mjs --run-real`。先读固定恢复标记，再执行仓外签证书和独立回环桩对照；真实系统仅启动已核准的独立数据库和既有正式容器。口令从当前用户 DPAPI 解密入进程内存；正式推理令牌仅经严格 SSH 传到进程内存；测试专用 HMAC 与启动配置走 JVM stdin，MySQL 口令走子进程环境。正常 Java 启动时复核 test classpath、真实监听 PID、`D2-HARNESS-V1` 签名、Hikari 10、`DURABLE_DB_REQUIRED` 和 `/api/health`。通过 HTTPS 不开放 `/_d1/instance` 与 `/_d2/timing-summary`。保持 Java 连接/读取 `1500/5000 ms`、人脸 Nginx 上游两次读间隔 `10 s`。

**写入恢复纪律。** Nginx 不具备模块 D Bridge 的同连接 HMAC 预检。本轮独占运行，在发送业务请求前重新核对监听 PID 和直接回环的实例证明；该检查不等同于对代理上游同一连接的认证。八种有状态 POST 先为操作生成独立 UUID，再向固定 `%LOCALAPPDATA%\yixun\d2-business-recovery\face_d2_app.json` 原子写入 `UNKNOWN`，最后经 HTTPS 派发。文件严格沿用 D2 九字段脱敏结构，操作 UUID 只留内存。明确 Java 响应可完成标记；代理 HTML `413` 必须由同一 trace 的 access log 证实未派发。其它未确认结果保持锁，禁止再写；只允许同一实例签名 `FINISHED` 后核对本人状态及数据库事实再解除。`FINISHED` 只表示处理结束，不证明业务成功。已消费挑战的重提只用于完成核对后的显式 409 负例，不是恢复重试。

**独立数据库只读预检。** 复核实例 UUID `da6700e2-f388-11f1-8000-080058000005`、独立数据目录、`REPEATABLE-READ/+00:00`、`max_connections=151`、关闭 general/slow/binlog；应用账号恰有全局 `USAGE` 和目标 schema 的 SELECT/INSERT/UPDATE/DELETE。九张 InnoDB 表、唯一键 `uk_face_template_active_user`、强制 CHECK `ck_face_challenge_bindings`、`GLOBAL_JWT_CUTOFF=READY`（`1796790659000`）通过；D2-C 存量一条 `REVOKED` 模板，`row_version=2`、`revoked_at=2026-12-09 05:46:43.847 UTC`，密文、nonce 和 tag 均为空。只读查到 1 个有材料权限的启用角色、0 条合格草稿，真实 MySQL 大材料上传为 `NOT_RUN`；A1 的真实 Spring/H2 4 MiB `201` 保留为回归证据。系统 MySQL 和 P1 未连接。

**离线回归。** `mvn.cmd -o '-Djdk.httpclient.disableRetryConnect=true' '-Dpopulation.datasource.replica.enabled=false' '-Dpopulation.redis.enabled=false' '-Dtest=FaceP2D2IsolationGuardTest,FaceP1MySql84TestDbTest,FaceMultipartServletTest,FaceP2D1BusinessFlowIntegrationTest' test`：退出 0，37/93/5/7 共 **142 通过、0 失败、0 错误、0 跳过**。`node scripts/ops/verify-r07a-https-ingress.mjs`：退出 0，**28 通过、0 失败、0 跳过**。`node scripts/ops/r07a/real-recovery.mjs --self-test`：退出 0；独立子进程验证遗留 `UNKNOWN` 阻断，以及修改 `LOCALAPPDATA` 不能改变生产标记路径；未写真实标记。两类 Harness/Control 的新增观察只存在于 test classpath。

### 7.1 实机业务与边界矩阵

| 验收点 | 实测结论 |
| --- | --- |
| TLS 与代理隔离 | TLS 1.2/1.3 均为 `200`；错误 SAN、未知 CA、过期证书分别在握手拒绝。`/_d1/instance`、`/_d2/timing-summary`、`/internal/`、`/diag/` 经 HTTPS 均 `404`，未派发到 Java。 |
| FAPI-01/02 与账号权限 | 密码登录 `200`；普通账号 `REVOKED`、`templateVersion=null`、可登记、不可更新/撤销；最高管理员 `roleRestricted=true`，两种复验均 `403 FACE_FORBIDDEN`。普通账号错误密码 `422 REAUTH_FAILED`，原 JWT 查询 `200`；正确复验发放带随机方向、有效期和冻结 `capturePolicy` 的挑战。 |
| FAPI-03、06、07 | 登记及人脸登录各 3 次，分别使用 3/6/8 帧与 Content-Length、Chunked、慢速分片。六次正式推理均 `422 NO_FACE`，数据库均 `CONSUMED`，没有生成模板或人脸 JWT；公开接口拒绝不破坏原密码会话。重提已消费挑战为 `409 CHALLENGE_INVALID`，未增加推理计数。 |
| FAPI-04/05 | 无有效模板时 UPDATE 复验 `409 TEMPLATE_CONFLICT`；旧挑战提交更新 `409 CHALLENGE_INVALID`。撤销错密 `422 REAUTH_FAILED`，正确密幂等 `200 REVOKED`，不触发推理；历史撤销时间、行版本及空载荷均未变化。 |
| 请求和路由边界 | 单帧 `204,801 B` 返回 Java JSON `413 PAYLOAD_TOO_LARGE`；总长 `3,145,729 B` 返回 Nginx HTML `413`，access log 证明 Java 派发 0；重复 `challengeId`、`clientSummary` 分别 Java JSON `400 INVALID_REQUEST`，推理计数不增。非 POST `405` 且 `Allow` 正确；大小写、尾斜杠、子路径、矩阵参数为 `404`，均未转发。 |
| JWT、RBAC 和持久撤销 | `/api/auth/me`、已授权 persons `200`；越权 approvals `403`、匿名 persons `401`。四次正常/故障期间登出均 `200`，每次只读核对 `jwt_revocation` 增量为 1；旧 JWT 对 me、本人状态、persons 均 `401`。 |
| 实际故障和恢复 | 只终止本轮 SSH 隧道，保持 Azure 容器连续运行；FAPI-03 返回 Java JSON `503 FACE_SERVICE_UNAVAILABLE`，Nginx 一次派发、私有 HTTP 计数 +1；挑战 `CONSUMED`。持久标记 `UNKNOWN` → 直接回环查签名 `FINISHED` → 本人仍 `REVOKED` 且数据库旧模板无变化 → `RECONCILED`。显式旧挑战负例 `409`；期间密码、本人状态、幂等撤销及登出均 `200`，旧 JWT `401`。 |
| 隔离代理错误对照 | 使用同一单实例模板，独立回环桩分别完整接收一次后断连／不响应，得到非 JSON `502/504`。保持原 `10 s` 人脸读间隔；此对照不连接 MySQL、Java 或 Azure。 |

`NOT_RUN`：成功登记、人脸登录的账号/模板后置 `401` 与成功人脸 JWT、有效模板更新和有效模板撤销。原因：仅有上述已撤销历史模板，本轮无真人或可通过视觉的样本，不造模板。材料上传缺启用账号的合格草稿，亦 `NOT_RUN`；不把既有 A1/D2-C 结果计作本轮重跑。

首次实机运行保留为失败记录：业务侧 87 次 HTTPS 观察均与同 trace 的 Nginx access log 对齐，故障锁已完成恢复且回到 `RECONCILED`；重建 SSH 后的只读探针阶段报 `DIRECT_TIMEOUT`，整轮退出 **1**。该轮已恢复 Azure `exited`、释放所有本机监听及独立数据库，远端 diff/`/tmp`/敏感值命中为 `0/0/0`。回执 `D:\tmp\yixun-r07-nginx\run-a2-2026-12-09T15-07-36-623Z-5UK0Ia\a2-summary.json`，54,803 B，SHA-256 `7aaf5a62a1890ab75e88f9567b3d52d32fd38c014e33a7a4a59d5aa5f2f1653a`。收口只在同一受核验隧道的四条只读 GET 对传输异常做有界复查；不重试业务写入，也不放宽错误 HTTP 状态或三项正式超时。复跑是独立运行，均签发新挑战。

### 7.2 最终复跑、三层耗时和资源净核

最终 `--run-real` 退出 **0**，断言失败 **0**；**87** 项 HTTPS 业务/边界观察和 access log 逐一关联。`200×29`、`400×2`、`401×19`、`403×3`、`404×12`、`405×4`、`409×7`、`413×2`、`422×8`、`503×1` 都是矩阵内实际结果。TLS 和回环桩两项另外计。主隧道 PID `5740`、恢复隧道 PID `31052` 前后均实测：无令牌健康 `401`（空体）、诊断健康 `404`、认证健康 `200 UP`、认证就绪 `200 READY`；最终轮两组均无需重读探针。故障期间没有重新启动容器，也没有自动重放业务 POST。

下表为毫秒，单元格顺序 `N / P50 / P95 / max`，分位数采用 nearest-rank。客户端为实际 HTTPS 往返；Nginx 指 access log 的 `requestTime` / `upstreamTime`。边缘提前拒绝未到 Java，不计为 0 ms 上游耗时。全路由分组见脱敏回执。

| 合同分组 | HTTPS 客户端 | Nginx 请求 | Nginx 上游 |
| --- | ---: | ---: | ---: |
| 完整转发的合成无脸拒绝（6 次） | 6 / 889 / 1408 / 1408 | 6 / 866 / 1390 / 1390 | 6 / 866 / 1390 / 1390 |
| 其中 FAPI-03 登记 | 3 / 890 / 1105 / 1105 | 3 / 866 / 1086 / 1086 | 3 / 866 / 1085 / 1085 |
| 其中 FAPI-07 人脸登录 | 3 / 889 / 1408 / 1408 | 3 / 871 / 1390 / 1390 | 3 / 869 / 1390 / 1390 |
| 提前拒绝（含合同、鉴权、方向无关的路由/方法和重放） | 51 / 24 / 264 / 572 | 51 / 5 / 241 / 549 | 34 / 11 / 528 / 549 |
| 断隧道的 Java JSON 503 | 1 / 58 / 58 / 58 | 1 / 39 / 39 / 39 | 1 / 39 / 39 / 39 |
| 其余普通成功（密码、状态、挑战、撤销、RBAC 等） | 29 / 57 / 295 / 545 | 29 / 37 / 275 / 522 | 29 / 37 / 275 / 522 |

Java → Python 私有 HTTP（独立回环 `/_d2/timing-summary`，已验证 `D2-TIMING-RESPONSE-V1` HMAC、实例 ID、配置摘要）：6 次合成无脸判定 `6 / 672 / 827 / 827 ms`（3 ENROLL、3 LOGIN）；计入一次断隧道的连接失败后 `7 / 672 / 827 / 827 ms`（4 ENROLL、3 LOGIN），丢弃 **0**，读取超时 **0**，其中 **1** 次服务不可用。隔离桩的 Nginx 502 为 **9 ms**、触发原生读取超时的 504 为 **10,013 ms**，不混入真实服务统计。历史 [D2-C](p2-d2-real-integration-plan-and-sop.md#6-d2-c-本人业务闭环) 的 5 次个人真人工程调用为 P50 **1237 ms**、P95/max **2415 ms**、0 超时；输入与门禁工作量不同，不能用这轮无脸样本估算真人容量或收紧 `5000 ms`。Java `1500/5000 ms` 与人脸 Nginx `10 s` 保持不变。

**净核与回执。** 本轮 Nginx client/proxy 临时目录事件 `0/0`，Java Servlet `0B` 专用目录创建事件 `0`；远端 `docker diff=0`、容器 `/tmp=0`，86 行累计容器日志在远端扫描 `0` 命中。正式镜像、权限及安全限额、五份 SHA-256 与 `0644 root:root` 均前后一致；容器恢复 `exited`，远端 `8870` 释放，未关闭 Azure VM。已知口令、JWT、挑战、令牌和合成帧标记扫描，本机真实链路的两个 Nginx 日志及脱敏回执均 `0` 命中。

Nginx 按归属 `-s quit`；Java PID `43188` stdin EOF 退出 `0`；本轮两个隧道 PID 已退出。本机独立 MySQL PID `41124` 停机前 D2 活跃会话 `0`、InnoDB 事务 `0`，`mysqladmin shutdown` 退出 `0`。`8080/8766/8879/10093/13308/13328/18870` 和本轮 `12097/12098/8769/8773/8782` 全部无监听；既有系统 MySQL 监听未变。保留 D2 数据目录、DPAPI 凭据与固定恢复文件（`RECONCILED`，无未决旁文件）。临时 classpath、证书和私钥已移入回收站，未把回收解释为介质擦除。

最终外部回执 `D:\tmp\yixun-r07-nginx\run-a2-2026-12-09T15-16-49-272Z-Yj5aA9\a2-summary.json`，**57,573 B**，SHA-256 **`a841312903f87651647564418a3ee178d8c9c8da709cf1d8ccf446612a7b21fa`**。未提交回执原件、日志、证书或凭据。A1 原文前 18,490 字节按 SHA-256 `353ee18ab781291ee3a15d05b965d4591b55716df19daebeaa84e903db9be549` 逐位核对未改。

### 7.3 CP 证据复审建议

| 检查点 | R07-A2 新证据 | 仍缺与建议 |
| --- | --- | --- |
| CP-40 | Windows 严格 HTTPS → 真 Java/MySQL → 正式 Python，含三种上传传输、`3 MiB` 边界、拒绝合同、私有隔离、一次派发和同模板非 JSON 502/504；A1 另有 4 MiB 旧材料 `201`。 | 保持 `IN_PROGRESS`。未验证目标 Linux Nginx 容器、目标网络/信任链和正式前端 HTTPS；真实 MySQL 环境无材料草稿，A2 真实材料上传未跑。 |
| CP-34 | 正式模型拒绝与受控断隧道 `503`；失败不复活挑战、不改旧模板、不发人脸 JWT。密码、状态、幂等撤销、持久登出仍可用；未知结果通过真实 HMAC 与只读事实恢复。 | 保持 `BLOCKED`，建议结合 P1、D2 和目标代理做原条件裁定；本轮未覆盖目标代理停机/取消或有效模板故障撤销，`G3` 不放行。 |
| CP-43 | Windows Nginx `0/0`、Java Servlet `0B` 的创建事件 `0`、Azure diff/`/tmp` `0/0`，并完成日志观测。 | 不是目标 Linux 容器或浏览器全链路不落盘通过；仍缺 Linux 只读根、限定 tmpfs 与 Swap、宿主营运日志/转储、文件清理、binlog、备份/保留与密钥退役核查。 |
| CP-44 | 修复前后都保留可核验回执；受控断 SSH、原请求不重放、状态核对与恢复、密码回退已验证。 | 缺目标设备/部署全套故障场景、正式页面回退和两人联合演练；不放行 `G4`。 |

正式台账仍为 **13/28 PASS**；`G2 PASS`，`G0/G1/G3 BLOCKED`，`G4/G5 NOT_STARTED`。不以本轮 Windows 单实例、程序合成输入或只读日志扫描替代 R07/R08 的目标部署和操作者准入。
