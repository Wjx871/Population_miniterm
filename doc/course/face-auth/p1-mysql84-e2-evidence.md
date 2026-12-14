# P1：独立 MySQL 8.4 验证

施工基线：`personal/walker/face-auth/p1-mysql` / `37a825c38a6103833926d99a8b02bdb869be52fd`。测试在 Windows 11 x64、JDK 21.0.7（编译目标 Java 17）、Maven 3.9.16、MySQL Community Server 8.4.8 上进行。公共接口按基线中的 v1.0；两个生产人脸开关仍默认关闭。本轮只验证数据库、Java 应用与跨进程行为。推理为回环 HTTP 合成替身，无真人数据与模型权重。

## 隔离实例与复测

| 项目 | 实测 |
|---|---|
| 实例指纹 | `8.4.8` / `13308` / `127.0.0.1` / `D:\tmp\yixun-p1-mysql84\data\` / `REPEATABLE-READ` / `+00:00` / `read_only=0` |
| 进程 | 本轮验收实例 PID `14596`；既有服务管理 PID `6104`，3306/33060 监听 PID `6688` |
| 基线测试 | `issue64_test_baseline_p1`，`face_p1_i64@127.0.0.1` 仅有该 schema 权限；原 IT 的故障测试需要该库 DDL 权限 |
| 迁移 | `face_p1_upgrade`、`face_p1_fresh`、`face_p1_app`，由 `face_p1_migrate@127.0.0.1` 执行 schema 内的迁移 |
| 应用与故障 | `face_p1_app@127.0.0.1` 只有应用 schema 的 SELECT/INSERT/UPDATE/DELETE；`face_p1_fault@127.0.0.1` 是单独的测试主体，特意不授撤销检查点表权限。二者均无全局权限 |

独立复测时选择空的私有数据目录；如果保留本轮数据，不要对原目录再次执行初始化。先检查 13308 空闲，再创建 `data`、`tmp`、`log`、`run` 四个目录。以下参数均指向本轮私有路径；不要载入系统 MySQL 配置。

```powershell
$mysql = 'C:\Program Files\MySQL\MySQL Server 8.4\bin'
$p1 = 'D:\tmp\yixun-p1-mysql84'
$mysqlArgs = @('--no-defaults', '--basedir=C:\Program Files\MySQL\MySQL Server 8.4',
  "--datadir=$p1\data", "--tmpdir=$p1\tmp", "--log-error=$p1\log\mysqld.err",
  "--pid-file=$p1\run\mysqld.pid", '--bind-address=127.0.0.1', '--port=13308',
  '--mysqlx=OFF', '--skip-log-bin', '--default-time-zone=+00:00', '--no-monitor')
& "$mysql\mysqld.exe" @mysqlArgs --initialize-insecure  # 仅空目录；退出 0
Start-Process -FilePath "$mysql\mysqld.exe" -ArgumentList ($mysqlArgs | ForEach-Object { '"' + $_ + '"' }) -WindowStyle Hidden
```

启动后以端口、PID 文件和 `SELECT @@version, @@port, @@bind_address, @@datadir, @@transaction_isolation, @@time_zone, @@read_only` 复核目标。立即在此私有实例为本地 root 和专用测试帐号生成新随机密码。CLI 密码在当前子进程内借助 `MYSQL_PWD` 传递，JDBC 凭证通过下列环境变量传递。子 JVM 的凭证通过私有标准输入传递，命令和运行证据不包含密码。基线和应用 IT 在各自的隔离 schema 中显式激活测试用非零撤销水位；V4_020 自身仍保留 `UNINITIALIZED`。既有基线 IT 内使用 Redis 替身；P1 应用及双 JVM 明确关闭 Redis 和从库。

| 用途 | 必填环境变量 |
|---|---|
| 两个基线 IT | `ISSUE64_MYSQL84_DB_URL`、`ISSUE64_MYSQL84_DB_USERNAME`、`ISSUE64_MYSQL84_DB_PASSWORD` |
| P1 MySQL IT | `FACE_P1_MYSQL84_DB_URL`、`FACE_P1_MYSQL84_DB_USERNAME`、`FACE_P1_MYSQL84_DB_PASSWORD`、`FACE_P1_MYSQL84_EXPECTED_SCHEMA`、`FACE_P1_MYSQL84_EXPECTED_SERVER_UUID` |
| 真实撤销权限故障 | `FACE_P1_MYSQL84_FAULT_DB_USERNAME`、`FACE_P1_MYSQL84_FAULT_DB_PASSWORD`，同一个应用 schema |
| P1 数据目录绑定（可选，收尾实测提供） | `FACE_P1_MYSQL84_EXPECTED_DATADIR` |

JDBC 示例：`jdbc:mysql://127.0.0.1:13308/face_p1_app?createDatabaseIfNotExist=false&connectionTimeZone=UTC&forceConnectionTimeZoneToSession=true`。P1 启动守卫在 Spring 和子 JVM 启动前校验连接参数和实例身份，完整规则见下文 P1 收尾。默认 Surefire 不收录 `*IT`，显式选中 P1 类但缺少授权参数或配置会失败。早期库外脚本在复测当前版本时也须提供新增的必填环境变量。

## CP-03 / CP-20：迁移与约束

- 只改 V4_022；原本人挑战分支未要求账号，且外键允许 `NULL`。现在 `ENROLL` 和 `UPDATE` 显式要求 `user_id IS NOT NULL`，`LOGIN` 保留空和非空账号两条分支。H2 夹具和 R00 §4 全文同步。保留无 `USE`、预检及已存在表确认门禁。
- 历史导入仅在内存处理：剥离锁定 `population_miniterm` 的 `CREATE DATABASE`/`USE`；从 `population_miniterm.sql` 取 Phase 03 最终建库块之前的旧基线，并在隔离基线投影中撤去提前定义的 `initial_scope_*` 三列及索引，由 V4_014 原语句建立。V4_001～019 按顺序导入（仅剥离 `USE`）。V4_020、V4_021、V4_022 原文件字节经 `mysql.exe` 标准输入执行，预检参数在同一连接设置。独立验证查询确认未创建名为 `population_miniterm` 的库。
- 直接把完整 monolith 再接 V4_001～021 的首次尝试在 V4_003 报 `1054/42S22`（已在 monolith 改名的 `residence_type`）；改用旧前缀后，V4_014 首次报 `1060/42S21`（提前定义的列）。两项均属历史初始化重放冲突，未修改任一历史 SQL。留存最初隔离数据为 `data-first-attempt`；正式验收使用新的 `data`。
- 首次启动探针把 Windows 监护进程 PID 当作数据库 PID，随后改用 PID 文件和实际端口所有者。确认首个私有实例身份后，通过 [MySQL 8.4.8 的 Windows 正常停机事件](https://github.com/mysql/mysql-server/blob/mysql-8.4.8/sql/mysqld.cc#L8105-L8145) 结束该次运行；验收实例从启动即使用 `--no-monitor`，收尾使用 `mysqladmin shutdown`。
- `face_p1_upgrade` 从历史基线升级，验证 V4_021 索引；`face_p1_fresh` 从最小 `sys_role`、`sys_user`、`operation_log` 和原始 V4_020 初始化。首次执行 V4_022 均成功，四表 `SHOW CREATE TABLE` 一致。
- 预检负例：未设/错设 `@r00_expected_schema`、会话外键开关为 0、已有表未确认均为 `1644 / SQLSTATE 45000`。前三个用例没有创建任何业务表；未确认重跑不改变既有表和行。逐表比对后设 `@r00_verified_existing=1` 重跑成功，DDL 和行校验值均不变。
- 两个 schema 均实测：同用户双 ACTIVE 被生成列唯一键拒绝（1062），多 REVOKED + 一 ACTIVE 可用；加密字段尺寸及撤销清空、绑挑战、挑战时序、限频时序均由对应 CHECK 拒绝（3819）；模板、同意、挑战引用孤立用户均被 FK 拒绝（1452）。空用户 `ENROLL`、`UPDATE` 被拒，绑定/未绑定用户的 `LOGIN` 均接受。

复测命令（程序校验实例特征、schema 和角色后才执行；`MYSQL_PWD` 在该子进程内提供）：

```powershell
python -B 'D:\tmp\yixun-p1-mysql84\run\verify-v4-022.py' `
  --mysql 'C:\Program Files\MySQL\MySQL Server 8.4\bin\mysql.exe' `
  --migration 'doc/database/migrations/V4_022_face_auth_core.sql'
```

此脚本要求升级/最小新库的四张人脸表尚未创建，以便验证首次迁移，重复执行前需重新准备专用 schema。仓库外 `log/verify-v4-022.log` 记录 CLI 退出 0、71 条 PASS 标记，含最终汇总标记；它不是 JUnit 测试数。最后将首行注释补为 P1 后，另对该最终文件（SHA-256 `2da83a8106ad3f39e833b0e203c9614d1bbe58fcc81242c6190d297ad6de3bfd`）在 `face_p1_upgrade`、`face_p1_fresh`、`face_p1_app` 原字节重跑；三次退出 0，各表 `SHOW CREATE TABLE` 及 `CHECKSUM TABLE ... EXTENDED` 前后一致。命令与参数见仓库外 `run/job-070-final-ddl.cmd.py`。

## Java 验证轨迹

在仓库根目录运行。PowerShell 中引号保护逗号分隔的选择器；以下省略环境变量值，凭证只注入对应测试进程。

```powershell
$common = @('-o', '-Djdk.httpclient.disableRetryConnect=true',
  '-Dpopulation.datasource.replica.enabled=false', '-Dpopulation.redis.enabled=false')
./mvnw.cmd @common '-Dissue64.mysql84.required=true' '-Dtest=DurableRevocationMySql84IT,DurableAuthStep2MySql84IT' test
./mvnw.cmd @common '-Dface.p1.mysql84.required=true' '-Dtest=FaceP1WorkflowMySql84IT' test
./mvnw.cmd @common '-Dface.p1.mysql84.required=true' '-Dtest=FaceP1RaceMySql84IT,FaceP1DualJvmMySql84IT' test
./mvnw.cmd @common '-Dface.p1.mysql84.required=true' '-Dtest=FaceP1WorkflowMySql84IT,FaceP1RaceMySql84IT,FaceP1DualJvmMySql84IT,FaceP1FailureMySql84IT' test
./mvnw.cmd @common test   # 不提供任何 MySQL IT 或其他数据库门禁环境变量
./mvnw.cmd @common '-Dface.p1.mysql84.required=true' '-Dtest=FaceP1FailureMySql84IT' test
```

| 实际执行 / 仓库外日志 | 退出码 | 通过 / 失败 / 错误 / 跳过 |
|---|---:|---|
| 基线首次 `p1-baseline-first.log` | 1 | 5 / 0 / 6 / 0。5 个 `DurableRevocationMySql84IT` 通过；6 个 `DurableAuthStep2MySql84IT` 受同一启动错误影响 |
| 基线复跑 `p1-baseline-final.log` | 0 | 11 / 0 / 0 / 0：`DurableRevocationMySql84IT` 5、`DurableAuthStep2MySql84IT` 6 |
| 工作流首跑 `p1-workflow-first.log` | 0 | `FaceP1WorkflowMySql84IT` 8 / 0 / 0 / 0 |
| 竞态与双进程首跑 `p1-race-dual-first.log` | 0 | `FaceP1RaceMySql84IT` 20、`FaceP1DualJvmMySql84IT` 1；合计 21 / 0 / 0 / 0 |
| P1 最终实跑 `p1-mysql-final.log` | 0 | 41 / 0 / 0 / 0：`FaceP1WorkflowMySql84IT` 8、`FaceP1RaceMySql84IT` 20、`FaceP1DualJvmMySql84IT` 1、`FaceP1FailureMySql84IT` 12 |
| 默认全仓离线 `p1-offline-full.log` | 1 | 1,344 / 1 / 0 / 6（总计 1,351）。未运行任何 `*IT`，无 Connector/J 连接池启动 |
| 最终故障类复验 `p1-fault-confirm.log` | 0 | 12 / 0 / 0 / 0；补验故障期间密码会话可登出、`srv-*` 的提前拒绝及用户名不泄露。不重复计入 41 项 |

基线首次失败原因是新库 V4_020 正确留下 `UNINITIALIZED`，旧的必需模式 IT 在 Spring 上下文启动时即拒绝（`CHECKPOINT_NOT_READY`），早于每个用例自己的初始化。仅在隔离基线 schema 预置 `READY` 和非零水位后原命令通过。应用库准备中还出现过测试脚本误写 `status` 而非 `checkpoint_status` 的 `1054`，改的是库外脚本；未改生产代码、历史 SQL 或旧的撤销 IT。实体探针确认真实 `utf8mb4_unicode_ci` 可将大小写拼写视为相等；已冻结基线的 Java 精确用户名检查在消费前拦截别名，别名挑战无法绑定真实模板，未发现需修改的生产 Mapper。

默认全仓回归遇到既有 `Phase06ExportAuditIntegrationTest#allControllerMethodsHavePermissionOrPublicDeclaration` 的反射断言。该断言只特判 `AuthController.login`，不识别人脸路由由 `SecurityConfig` 和 JWT 过滤链作精确配置。用 `git archive` 将固定基线 `37a825c` 解包到库外，清除数据库外部覆盖、明确指定 H2，针对该方法单独离线运行：退出 1，0 通过 / 1 失败 / 0 错误 / 0 跳过（基线首个不符合该断言的是 `FaceAuthController.update`，P1 默认全仓运行先遇到 `FaceAuthController.login`；反射遍历没有规定方法顺序）。这条测试和安全配置均未在本轮修改；日志 `run/baseline-37a825c-phase06-permission.log` 可复核。

必跑离线子集由同一全仓 Surefire 记录提取：人脸包 19 类 **231 / 0 / 0 / 0**；认证、RBAC、撤销与审计 6 类 **91 / 0 / 0 / 0**（AuthRbac 19、Phase11 6、DurableAuthFilter 7、TokenRevocation 18、S5A1 23、ExportDataScope 18）；人员、户籍、审批核心 6 类 **65 / 0 / 0 / 0**（Phase08Person 6、PersonRegion 1、Phase08Household 24、Issue15 24、Phase12Application 8、Issue62 2）。全仓 6 个跳过分别是 `Issue34FirstIssueRedTest` 3、`Issue37ExpiryBatchIntegrationTest` 1、`Issue64DurabilityRedGateTest` 1 和 `Issue64TargetPrerequisiteCheckTest` 1，均在必跑集外。双 JVM 的默认离线用例仍使用 H2，未把它计入 MySQL E3。

| 检查点 | 可复核验证 | 不属于本证据 |
|---|---|---|
| CP-00、CP-03、CP-20（E2） | 真实库两类基线 IT、原版本 DDL、迁移安全门禁、幂等数据保留、H2 同形约束 | 团队实际数据库升级 |
| CP-21～CP-24（E2） | MySQL 上 FAPI-01 状态矩阵、`512/12/16` 字节落库、AES-GCM 新旧密钥/篡改校验、非 UTC 会话里的 UTC 时间语义、复验/同意/挑战独立提交、60 秒冷却、登记更新撤销、CAS、事务内审计失败回滚 | 真实模型登记与更新 |
| CP-30～CP-32（E2） | 密码与人脸共用签发/RBAC，真实 MySQL 持久撤销；跨账号响应与大小写别名、实际 HMAC 账号/IP 限频；视觉数据来自回环替身 | 识别准确率、线上时序性质 |
| CP-33（E2/E3） | 同进程同步屏障、实际 JDBC 事务/行锁、Hikari 边界；另有双独立 OS JVM 通过真实 HTTP 使用同一 MySQL/InnoDB | 代理、跨主机及生产容量 |
| CP-34（E2） | 实际 HTTP 客户端与本地合成故障、MySQL 检查点最小权限故障与恢复；日志与 `operation_log` 检查 | 模型及代理实战故障观测 |

真实 MySQL 双进程首跑：A PID `6448` / HTTP `5128`，B PID `2616` / HTTP `5129`，推理替身 `10656`。最终实跑：A PID `40828` / HTTP `1594`，B PID `3076` / HTTP `1593`，推理替身 `14662`。均绑定 `127.0.0.1`。两次均观察到：两节点对同一挑战返回 `200/409`，T1 在推理返回前已提交；A 阻塞推理时 B `revoke=200` 提交，A 随后 `401` 且无 JWT；A 签发的 token 在 B `me=200`，B 登出后 A 即 `me=401`；A 的五次失败在 B 触发 `429`、`Retry-After=60`，未消费被限频挑战。子进程和监听均退出。

同步竞态沿用同一组服务用例在 H2 和 MySQL 运行。主库在真实 HTTP 屏障处的活跃连接为 `0`，独立观察连接已看到 T1 `CONSUMED`。最终实跑在 JDBC `prepare` 处验证两个登录 T2 均为 `READ_COMMITTED`，实际按 `sys_user FOR UPDATE → sys_role FOR SHARE → face_template FOR UPDATE` 加锁。权威撤销读取挂起外层事务，各占一个附加连接，四槽池峰值 `4` 后回落为 `0`。覆盖推理期间的撤销、更新、账号/角色停用、管理员提升、登出和撤销水位的提交先后；未观察到测试路径上的死锁。这不证明任意应用负载都没有死锁。

CP-34 的 9 种实际 HTTP 故障包括等待响应体超时、重定向、接收请求后断连、畸形 JSON、裸 NaN、模型版本不符、私有 401、503 和过大的响应。每例仅发一次私有请求、返回公开 503、已接收挑战保持消费，且可继续使用密码、RBAC、本人状态及撤销；关闭功能时连推理请求也不会发出。两项权限用例通过单独受限主体运行原 MyBatis 检查点查询，实际得到 `1142 / 42000`，验证全局必需撤销存储和认证后重验各自失败关闭，恢复权限路径后原会话和登出按契约工作。共享撤销故障本来就会阻断密码和已有会话，区别于单纯人脸故障。密钥轮换/篡改已有真实库用例；缺失/损坏密钥和限频密钥的组合隔离矩阵沿用 R06 的 H2 回归，不记作本轮真实数据库注入。日志和审计只检查合成输入；测试得到的 JWT、挑战、密文、凭证与分数均未摘录进证据。

P2 的真实模型、PoC-01/02，以及 R07 的 HTTPS 代理和前端联调继续 `BLOCKED`；本证据不宣布 G0～G3 整体放行。

## 收尾核查

`mysqladmin.exe --no-defaults --no-login-paths --protocol=TCP --host=127.0.0.1 --port=13308 --user=root --connect-timeout=4 shutdown` 退出 0，验收 mysqld PID `14596` 正常退出。`Get-Process` 和 `Get-NetTCPConnection -State Listen` 实查本轮 MySQL、双 JVM、H2 TCP 与推理监听：匹配的进程及监听均为 0。前后端口快照完全一致：`3306/33060 → 6688`、`3301 → 35124`、`3304 → 3880`；`MySQL84` 服务仍 Running，服务 PID `6104` 未变。`D:\tmp\yixun-p1-mysql84\data\` 和本轮日志保留。库外脚本仅比对本轮随机数据库凭证的字节串，检查 9 个运行日志，匹配 0；凭证没有输出。停库快照见 `run/shutdown-evidence.json`。

## P1 收尾：方法权限与实例绑定

收尾基线为 `personal/walker/face-auth/p1-mysql` / `c7413cee686e7589417eef0609893ab65e945891`。上文原 P1 首跑结果保留为历史证据。收尾无需改迁移、路由过滤链、功能开关或既有数据库。

上文唯一离线失败来自 `Phase06ExportAuditIntegrationTest#allControllerMethodsHavePermissionOrPublicDeclaration`：旧断言要求控制器映射有显式权限声明，除了既有的 `AuthController.login`，而人脸接口当时只依赖过滤链。`FaceAuthController` 和七个映射方法均改为 `public`，五个 `/api/me/face/…` 方法分别声明 `isAuthenticated()`，仅 `loginChallenge`、`login` 两个精确公开 POST 声明 `permitAll()`。审计保留原权限断言及 `AuthController.login` 唯一例外，禁止控制器类级 `permitAll`，方法级只允许 `HealthController.health` 和两个人脸公开方法三个精确方法签名，同时核对 Spring MVC 实际注册的七条路由、HTTP 方法和方法级注解。

新增普通 H2 测试和隔离 `face-mock` 回归，检查匿名、畸形 JWT 和已注销 JWT 的本人路由；直接调用受 Spring Security 保护的控制器代理；公开 POST、非 POST 和其他路径的认证边界；以及两个合成账号的本人资源隔离。跨账号校验核对对方挑战未被消费、对方模板定义与加密字段不变；本人合法撤销仍可完成。

P1 应用测试 URL 仅接受 `127.0.0.1`、1024～65535 排除 `3306/33060/3301/3304`、`face_p1_app(?:_[a-z0-9_]{1,36})?` 和三项固定 JDBC 选项（`createDatabaseIfNotExist=false`、`connectionTimeZone=UTC`、`forceConnectionTimeZoneToSession=true`，每项一次）。数据库账号必须匹配 `face_p1_[a-z0-9_]{1,24}`。测试启动时用 `FACE_P1_MYSQL84_EXPECTED_SCHEMA`、URL、`DATABASE()` 三方绑定，同步验证 `CURRENT_USER()`、MySQL 8.4、端口、回环地址、RR、UTC 会话和读写模式。`FACE_P1_MYSQL84_EXPECTED_SERVER_UUID` 须与 `@@server_uuid` 一致；提供 `FACE_P1_MYSQL84_EXPECTED_DATADIR` 时比对规范化的数据路径，即使未提供也拒绝系统默认目录。两个子 JVM 从私有 stdin 读取相同的预期值，并在启动 Spring 前复验。

`information_schema.SCHEMATA` 探针拒绝当前主体能看见的 `population_miniterm`；低权限查询不能证明不存在不可见 schema。真实补跑的库准备另以隔离实例 root 检查全局无该库，无需为了探针给应用或故障测试主体增加全局权限。

### E1：离线回归

在清除 MySQL IT 环境变量、13308 未运行时执行：

```powershell
./mvnw.cmd -o '-Djdk.httpclient.disableRetryConnect=true' '-Dpopulation.datasource.replica.enabled=false' '-Dpopulation.redis.enabled=false' test
```

收尾首跑退出 0，1,440 通过 / 0 失败 / 0 错误 / 6 跳过，共 1,446 项。包括原导出审计类 34 项、人脸权限测试 7 项、隔离 Mock HTTP 测试 2 项、MySQL 守卫纯离线单测 87 项。首跑编译后补齐了外账号 `username` 注入拒绝断言，以及保留端口、非应用库、系统账号和默认数据目录前缀负例，因此用同一命令对最终源码再跑一次。

最终复跑退出 **0**，**1,446 通过 / 0 失败 / 0 错误 / 6 跳过**，134 类、共 1,452 项；导出审计 34 项、人脸权限 7 项、隔离 Mock HTTP 2 项、守卫纯离线 93 项均全过。两次均依据本次生成的 Surefire XML 统计；未执行 `*IT`、未启动 Connector/J 连接池，运行前后 13308 未监听。六个跳过的类、方法和条件与原 P1 完全一致。仓库外证据：`D:\tmp\yixun-p1-closeout-evidence\offline-full.log`、`offline-full-repeat.log` 及同名 `.json` 报告摘要。

最终源码的人脸权限用例实测：五个本人路由在每种无效凭证下均 401；控制器是 Spring AOP 代理，清空认证上下文后直接调用五个方法均抛出认证/授权异常。两个公开 POST 的关闭态为 503、非法输入为 400，开启态挑战为 200；公开路径上的 GET、PUT、DELETE 及测试中的非白名单路径均 401。`face-mock` 的五个本人接口和六种公开非 POST 请求也均 401。以合成 A 请求 B 的状态仍只看到 A 的 `NOT_ENROLLED`；冒用 B 的 `userId` 或 `username` 复验为 400，套用 B 的登记或更新挑战为 409 且挑战仍 `ISSUED`，夹带 B 的 ID 撤销为 400。A 合法登记并撤销后，B 的 ACTIVE 行及加密字段仍与操作前一致。

六个既有跳过用例及条件：

| 类 | 方法 | 未开启的条件和用途 |
|---|---|---|
| `Issue34FirstIssueRedTest` | `anotherApplicantAlsoCreatesDuplicate` | 未设 `issue34.red=true`；原始基线 RED 验证 |
| `Issue34FirstIssueRedTest` | `simultaneousHttpRequestsBothCreateDrafts` | 未设 `issue34.red=true`；原始基线 RED 验证 |
| `Issue34FirstIssueRedTest` | `duplicateCreatesTwoRealHttpDrafts(String)` | 未设 `issue34.red=true`；原始基线 RED 验证 |
| `Issue37ExpiryBatchIntegrationTest` | `tenThousandCandidatesPerKindHaveBoundedResults` | 未设 `issue37.large=true`；万条数据的额外批处理验证 |
| `Issue64DurabilityRedGateTest` | `revokedJwtMustRemainRejectedAfterRedisEmptyRecovery` | 未设 `issue64.red=true`；原始撤销 RED 门禁 |
| `Issue64TargetPrerequisiteCheckTest` | `targetPrerequisiteCheckOnly_doesNotProveTargetGreen` | 未设 `issue64.target.prereq=true`；指定目标环境前置诊断 |

### E2/E3：独立 MySQL 8.4 补验

原 `D:\tmp\yixun-p1-mysql84\data\` 未用来启动或初始化。收尾新实例读取指纹：MySQL `8.4.8`，PID `12916`，仅监听 `127.0.0.1:13308`，数据目录 `D:\tmp\yixun-p1-closeout-mysql84\data\`，UUID `d392eea9-f1f1-11f1-b798-080058000005`，`REPEATABLE-READ`、`+00:00`、`read_only=0`、`super_read_only=0`。使用上文相同的程序绝对路径和隔离参数，`$p1` 改为收尾目录；复现时在全新目录生成新 UUID，不能沿用此旧值。

库外包装入口 `python -B 'D:\tmp\yixun-p1-closeout-evidence\closeout.py' mysql`。每次 CLI 使用 `mysql.exe --no-defaults --no-login-paths --protocol=TCP --host=127.0.0.1 --port=13308 --database=face_p1_app --user=face_p1_migrate`，SQL 走 stdin、凭证由子进程环境提供。先应用历史内存投影，再原字节执行 V4_020～022；V4_022 同连接设置 `@r00_expected_schema=DATABASE()`。仅在该库设置测试撤销水位 `READY/1000`，应用账号为 schema 内 DML，故障账号仅有表级 DML 且不能读取 `jwt_revocation_checkpoint`。此轮未编辑任何迁移文件。

```powershell
$p1Common = @('-o', '-Djdk.httpclient.disableRetryConnect=true',
  '-Dpopulation.datasource.replica.enabled=false', '-Dpopulation.redis.enabled=false',
  '-Dface.p1.mysql84.required=true')
# 在两个独立进程分别只改 EXPECTED_SERVER_UUID 或 EXPECTED_DATADIR，其余连接配置保持正确：
./mvnw.cmd @p1Common '-Dtest=FaceP1DualJvmMySql84IT' test
# 恢复实例真实指纹后：
./mvnw.cmd @p1Common '-Dtest=FaceP1WorkflowMySql84IT,FaceP1RaceMySql84IT,FaceP1DualJvmMySql84IT,FaceP1FailureMySql84IT' test
```

错误 UUID 与错误目录两次均退出 1，各为 0 通过 / 0 断言失败 / 1 预期守卫错误 / 0 跳过。拒绝点均在父 JVM 的 `FaceP1MySql84TestDb.require()`，早于 Spring、Hikari 或子 JVM 启动，分别报告实例身份和数据目录不符。库外日志为 `wrong-server-uuid.log`、`wrong-datadir.log`；这些预期拒绝不计入正常 IT 的统计。

正常 IT 退出 **0**，共 **41 通过 / 0 失败 / 0 错误 / 0 跳过**：`FaceP1WorkflowMySql84IT` 8、`FaceP1RaceMySql84IT` 20、`FaceP1DualJvmMySql84IT` 1、`FaceP1FailureMySql84IT` 12。两个 JVM 均实测通过相同守卫：A PID `18724` / HTTP `2916`，B PID `41092` / HTTP `2917`，合成回环推理端口 `2868`，MySQL TCP `13308`。跨实例同挑战得到 `200/409`；B 撤销先提交后，A 登录返回 401 且无 JWT；跨节点登出后旧会话被拒；共享限频返回 `429 / Retry-After: 60`。单库竞态与权限故障用例也都通过。E3 在同一台机器的两个独立 OS JVM 上完成，合成推理不能证明真实模型或代理联调。

### 收尾与证据边界

`mysqladmin.exe --no-defaults --no-login-paths --protocol=TCP --host=127.0.0.1 --port=13308 --user=root --connect-timeout=4 shutdown` 退出 **0**，独立实例 PID `12916` 也退出 **0**。实查无测试 MySQL、子 JVM 或回环推理监听残留。受保护快照前后一致：`MySQL84` Running、服务 PID `6104`；`3306/33060 → 6688`、`3301 → 35124`、`3304 → 3880`。进程/端口核验依据进程类型及实际监听；系统随后将 B 原 PID 重新分配给 Edge，已不是测试 JVM。原 P1 目录仍在，保留目录中 `auto.cnf`、`mysql.ibd` 和 `ibdata1` 的大小及修改时间一致。

只将新建的 `D:\tmp\yixun-p1-closeout-mysql84\` 移入系统回收站，Windows 回收操作退出 0，源路径消失；核对对应 `$I` / `$R` 元数据与载荷，保留的 221 个文件路径及大小相符，`data/auto.cnf` 的 SHA-256 相符。库外 `D:\tmp\yixun-p1-closeout-evidence\` 保留 `mysql-supervisor.log`、`mysql-it-final.log`、两组守卫负例、Surefire 摘要及 `recycle-evidence.json`。七份运行日志的随机数据库凭证匹配为 0。

E0：权限声明及文件范围静态核验；E1：离线全仓回归；E2：隔离 MySQL 8.4.8 应用、竞态、故障与守卫补验；E3：同一真实 MySQL 上的双独立 JVM。真实模型、PoC-01/02、HTTPS 代理与前端联调仍 `BLOCKED`，不据此放行整个门禁。
