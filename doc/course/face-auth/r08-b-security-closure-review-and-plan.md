# R08-B：安全验收离线复审与最小补验方案（CP-33 / CP-43 / CP-44）

> **阶段定位**：R08-B1 / R08-B1.1 离线证据复审、限频预算校核、运维规程固化与实机准入方案（**E0 静态复审与设计规划**）。
> **施工分支**：`personal/walker/face-auth/r08-b-security-closure`，派生自已冻结的 `personal/walker/face-auth/r08-a-dual-instance` @ `2cce9127cf3a15984f2c3fcb7a25b40778cf30ce`；本修订（R08-B1.1）在 `66180d207073c443466860b349aedee800ea5b61` 上直接增量修正，未另建分支。
> **执行边界**：本轮**不启动 Azure VM、正式推理容器、MySQL、摄像头或实机故障注入**，**不修改生产源码、模型、阈值、数据库迁移及冻结契约**，不合并或删除任何分支，不修改已冻结的 R08-A、D3（`5ef2a86c10c108f66a8319ff76c37f75d8b1c961`）、个人集成、团队集成及 `main` 分支。所有实机补验项均保持 **`NOT_RUN / PENDING_WALKER_AUTHORIZATION`**。

---

## 1. 基线与最新正式裁定同步

### 1.1 历史冻结与小 g 远端复核裁定（2026-12-10）

1. **R08-A 结项冻结（PASS）**：小 g 已完成 R08-A2（`0cd81e1a565be41c8fde5f6bde995098026a6204`）及最终裁定同步提交 `2cce9127cf3a15984f2c3fcb7a25b40778cf30ce` 的远端核验，正式裁定 **R08-A2 `PASS`**、**R08-A 结项冻结**（详见 [R08-A 证据文档 §8](r08-a-dual-instance-evidence.md#8-小-g-最终裁定与-r08-a-结项冻结2026-12-10)）。
2. **R08-B 离线方案复核（E0 PASS，准入待本轮修正）**：小 g 已核验 `personal/walker/face-auth/r08-b-security-closure` @ `66180d207073c443466860b349aedee800ea5b61`、相关限频与认证源码及 Google Drive 路线图/进度总览，裁定 **R08-B 离线复审与总体方案 `E0 PASS`**，**R08-B2 实机执行准入待 R08-B1.1 最小修正（限频窗口预算、CP-43 有效进程转储核查与书面 SOP、CP-44 故障边界及工具复用评估）及 walker 明确授权**。

| 维度 | 最新正式状态（2026-12-10，R08-B1.1 保持不变，不自提任何 CP/Gate） |
| --- | --- |
| R08-A 最终新增裁定 | `CP-42`：`IN_PROGRESS` → **`PASS`**；`CP-34`：`BLOCKED` → **`PASS`**（认可 R06/P1/D2/R07/R08 组合证据，P1 已证真实 MySQL 中有效模板遇推理故障不变及故障期间本人撤销清载荷，不要求重做真人登记）；`CP-44`：`NOT_STARTED` → **`IN_PROGRESS`** |
| R08-B1.1 裁定同步 | R08-A 冻结 **`PASS`**；R08-B 离线方案 **`E0 PASS`**；R08-B2 实机准入维持 **`NOT_RUN / PENDING_WALKER_AUTHORIZATION`** |
| 正式通过数 | **`15 / 28 PASS（53.6%）`** |
| `PASS`（15） | `CP-00` / `01` / `02` / `03`、`CP-10` / `13`、`CP-20` / `21` / `22` / `23` / `24`、`CP-30` / `31` / `34`、`CP-42` |
| `IN_PROGRESS`（3） | `CP-40`、`CP-43`、`CP-44` |
| `BLOCKED`（5） | `CP-04`、`CP-11`、`CP-12`、`CP-32`、`CP-33` |
| `NOT_STARTED`（5） | `CP-41`、`CP-50`、`CP-51`、`CP-52`、`CP-53` |
| Gate（G0–G5） | **`G2 = PASS`**；`G0 / G1 / G3 = BLOCKED`；`G4 / G5 = NOT_STARTED` |

本轮收口优先级：**`CP-33`（优先收口与严格限频预算） → `CP-43`（后端数据流、有效进程转储核查与可执行书面 SOP） → `CP-44`（最小故障补验精确边界与两人演练清单） → R08-B2 执行顺序、既有工具复用评估、停止条件与清场核验表 → 后续正式前端与团队联调待办**。

---

## 2. CP-33 优先收口：既有证据复审、源码限频实证与精确窗口预算

### 2.1 既有核心证据映射（不再重复开发或全量重测事务竞态内核）

对照路线图 v1.2 `F3-D / CP-33` 原始验收条件，现有三层证据已覆盖事务竞态内核与锁序：

| 既有证据来源 | 证据等级 | 已覆盖的 CP-33 原条件 | 不重复施工的原因 |
| --- | --- | --- | --- |
| [R06 竞态、时序与故障隔离](r06-cp33-cp34-evidence.md) | E0/E1 | 20 项同步屏障竞态（推理期间撤销/更新/停用/角色停用/升管理员/登出/水位推进与三路并发）、T1 独立提交时主库活跃连接=0、4 槽连接池双并发 T2+权威读峰值=4 归零、真实双 OS JVM（H2 TCP）与八组账号防枚举描述性时序（MockMvc/H2，预热后 32 次/组，7 个拒绝组 `FAPI-07` P50 `13.053–15.091 ms` / P95 `15.842–20.558 ms`）。 | 事务内核、锁序和 20 项同步屏障逻辑已冻结且无变更。 |
| [P1 独立 MySQL 8.4 验证](p1-mysql84-e2-evidence.md) | E2/E3 | 真实 MySQL 8.4.8（InnoDB）41/41：20 项同步屏障竞态实库复跑、JDBC `prepare` 实证 `READ_COMMITTED` 与 `sys_user FOR UPDATE → sys_role FOR SHARE → face_template FOR UPDATE` 真实加锁顺序、双独立 OS JVM 跨节点同挑战 `200/409`、推理期间跨节点撤销拦截、跨节点共享限频 `429 / Retry-After: 60` 与 `utf8mb4_unicode_ci` 大小写别名拦截。 | 真实 InnoDB 事务隔离、锁序与跨进程竞态内核已完成 41/41 实库验证。 |
| [R08-A2 双实例实机验收](r08-a-dual-instance-evidence.md#7-r08-a2-实机验收2026-12-10e2-pass) | E2 | 专库 `face_d2_app_r08` 阶段 A 双 OS JVM 12 项一致性矩阵（含 A/B 跨节点更新、撤销、停用账号/角色、共享限频与只读观测）；阶段 B 目标 Linux Nginx `1.30.8`（方案 A 原生 UDS）→ 双 Java → 真库 → Azure 正式 Python 无脸 `422 NO_FACE`、重放 `409`、断隧道 `503` 与主备 `502` 不重放。 | 双实例跨节点一致性已获小 g 裁定 `CP-42 PASS`。 |

### 2.2 生产源码限频与执行顺序精核（实机窗口预算的唯一依据）

逐行复核冻结生产源码 [`FaceLoginService.java:35-63`](../../../src/main/java/com/wjx871/population/faceauth/FaceLoginService.java#L35-L63)、[`FaceLoginChallengeService.java:21-48`](../../../src/main/java/com/wjx871/population/faceauth/FaceLoginChallengeService.java#L21-L48)、[`FaceReauthService.java:28-58`](../../../src/main/java/com/wjx871/population/faceauth/FaceReauthService.java#L28-L58)、[`FaceLifecycleService.java:44-90`](../../../src/main/java/com/wjx871/population/faceauth/FaceLifecycleService.java#L44-L90)、[`FaceAuthProperties.java:14-27`](../../../src/main/java/com/wjx871/population/faceauth/FaceAuthProperties.java#L14-L27) 及 [`FaceRateLimitService.java:52-124,187-196`](../../../src/main/java/com/wjx871/population/faceauth/ratelimit/FaceRateLimitService.java#L52-L124)，确认 6 条硬约束：

1. **全量限频桶配额（统一 `windowSeconds = 60`、`cooldownSeconds = 60`）**：
   - `LOGIN_CHALLENGE_IP`：**`30 / 60s`**；`LOGIN_CHALLENGE_USER`：**`10 / 60s`**（用于 `FAPI-06`）；
   - `LOGIN_ATTEMPT_IP`：**`20 / 60s`**；`LOGIN_ATTEMPT_USER`：**`5 / 60s`**（用于 `FAPI-07`）；
   - `REAUTH_USER`：**`5 / 60s`**（按 `userId` 独立计，用于 `FAPI-02`）；`REVOKE_USER`：**`5 / 60s`**（按 `userId` 独立计，用于 `FAPI-05`）。
2. **重放同样消耗 `LOGIN_ATTEMPT_*` 额度**：`FaceLoginService.login` 在第 40 行调用 `limits.checkAndIncrement(LOGIN_ATTEMPT_IP, LOGIN_ATTEMPT_USER)`，**位于第 45 行 `challenges.consumeLoginChallenge` 之前**。因此，只要 `availability.available() == true`，**任何到达该行的 `FAPI-07` 请求（含正常视觉拒绝 `422`、重放旧挑战 `409`、推理故障 `503`、正向登录 `200`、后置失败 `401`、以及已受理客户端取消）均消耗 `1` 次 `LOGIN_ATTEMPT_IP` 与 `1` 次 `LOGIN_ATTEMPT_USER`**。
3. **功能关闭态不消耗限频**：`FAPI-02/06/07` 均在 `checkAndIncrement` 之前校验 `availability.available()`，故 `FACE_AUTH_ENABLED=false` 返回 `503` 时 `0` 限频消耗；`FAPI-03/04` 先经 `multipart.read` 再检查 `availability.available()`；`FAPI-05` 不依赖 `availability.available()`，仅受 `REVOKE_USER (5/60s)` 约束。
4. **单跳代理共享 IP 桶**：`FaceLoginChallengeService.remoteAddress()` 仅读取 `request.getRemoteAddr()`，忽略 `X-Forwarded-For`/`Forwarded`。经 Azure Linux Nginx → 方案 A UDS → 本地 Java 时，所有公开请求共享 `127.0.0.1` 的 IP 限频桶（`LOGIN_CHALLENGE_IP=30`、`LOGIN_ATTEMPT_IP=20`）。
5. **自然窗口重置 vs `429` 冷却计时差异**（`FaceRateLimitService.reserve:92-123`）：
   - **未触发 `429` 的正常窗口**：从该窗口**首条请求时刻 `t0`** 打开，`windowEndsAt = t0 + 60s`；自然等待至 `t >= t0 + 62s`（含 2s 时钟/调度余量），下一条请求自然开启新窗口（`attemptCount = 1`）。
   - **触发 `429` 的被锁桶**：当某桶 `attemptCount >= limit` 时，在**触发 `429` 的时刻 `t_block`** 写入 `lockedUntil = latest(windowEndsAt, t_block + 60s) = t_block + 60s`，且**被拒请求不递增任何桶计数**；必须按响应头 `Retry-After` 自然等待 `>= Retry-After + 2s`（即自 `t_block` 起至少 62s）方可恢复。
6. **挑战有效期与重放真伪判别**：`FaceAuthProperties.challengeTtlSeconds = 120`（2 分钟）。为避免把自然过期导致的 `409` 误当成重放证据，**代表性重放必须在原挑战消费后数秒内（剩余 TTL > 100s）执行，并在重放前/后通过只读库观测核实 `face_challenge.status = 'CONSUMED'` 且 `expires_at > NOW(3)`**。

### 2.3 CP-33 精确缺口与双轨分离方案（R08-B2，实机待授权）

保留原方案 3 项精确缺口（`33-G1` 目标 Linux HTTPS 多账号视觉/服务失败与限频对照、`33-G2` 目标 Linux HTTPS + 真实 MySQL 后置账号相关失败描述性评估、`33-G3` 真实模型前置拒绝 vs 合成替身后置裁决严格分栏），在 `face_d2_app_r08` 上使用全新独立前缀隔离合成账号（**绝不触碰 `face_d2_app`、真实用户库或真实人口数据**）：

- **子轨道 33-A（正式模型线，E2）**：复用 Azure 正式 `yixun-face-auth-p2-c`（`127.0.0.1:18870→8870`），相同 3 帧 `320×240` 无脸合成 JPEG，覆盖 6 组隔离合成状态：`r08b_a_unknown`（不存在）、`r08b_a_not_enrolled`（未登记）、`r08b_a_revoked`（合规空载荷 `REVOKED` 记录，满足 `ck_face_template_payload`，**严禁直写假有效模板**）、`r08b_a_user_disabled`（用户停用）、`r08b_a_role_disabled`（隔离停用角色 `R08B_DISABLED_ROLE`）、`r08b_a_sysadmin`（`SYSTEM_ADMIN`）。
- **子轨道 33-B（受控合成推理替身线，E1/E2 组合）**：先确认 `yixun-face-auth-p2-c` 已恢复 `exited` 后，将隔离 Java 指向本机独立回环端口的受控合成推理替身（返回合规 `PASS` 与确定性 128 维单位向量 A/B），完整对齐 [`FaceR06AccountConsistencyTest.java:323-324`](../../../src/test/java/com/wjx871/population/faceauth/FaceR06AccountConsistencyTest.java#L323-L324) 的 **8 组**：`ACTIVE_MATCH`（正向对照，单独统计，不混入拒绝组）、`ACTIVE_NONMATCH`（登记向量 A，登录替身返回正交向量 B → `401`）、`UNKNOWN`、`NOT_ENROLLED`、`REVOKED`（经正常合成 `FAPI-02 + FAPI-03 + FAPI-05` 闭环产生）、`DISABLED_USER`（先正常合成登记后仅将该隔离合成账号置 `DISABLED`）、`DISABLED_ROLE`（先正常合成登记后仅将该隔离测试角色 `R08B_SIM_DISABLED_ROLE` 置 `DISABLED`）、`SYSTEM_ADMIN_LEGACY_ACTIVE`（先正常合成登记后将该隔离合成账号切至 `SYSTEM_ADMIN` 复现遗留模板，结束后立即清除）。所有账号使用独立 `r08b_b_*` 前缀，不与 33-A 重叠。

### 2.4 R08-B2 全流程限频窗口精确预算表（同时校核 IP 与 USER 双维度）

> **预算铁律**：全过程**不清 `face_rate_limit` 表、不轮换 `FACE_RATE_LIMIT_KEY`、不伪造来源 IP、不修改 `Scope` 阈值**；将预热、视觉拒绝、代表性重放、服务故障对照、自然 `429`、恢复探针、正向对照、夹具准备与 `44-3` 全部纳入下表统一核算。

| 窗口 | 所属步骤与精确请求构成 | `LOGIN_CHALLENGE_IP`（上限 30） | `LOGIN_CHALLENGE_USER`（单账号上限 10） | `LOGIN_ATTEMPT_IP`（上限 20） | `LOGIN_ATTEMPT_USER`（单账号上限 5） | `REAUTH_USER` / `REVOKE_USER`（单账号上限 5） | 窗末自然等待规则与专项归因核验 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **A-Pre** | 33-A 隔离夹具 SQL 初始化（`r08b_a_*` 5 个库内合成账号 + 1 个空载荷 `REVOKED` 行，无假有效模板） | `0 / 30` | `0 / 10` | `0 / 20` | `0 / 5` | `0 / 5` | 无需等待；核对 `face_rate_limit` 无残留锁。 |
| **A-W1** | **33-A 视觉拒绝 R1–R2（6 组×2 轮交错 = 12 次）+ 6 组代表性同窗重放（每组 R1 `422` 后 1–2s 内重放同 `challengeId` = 6 次 `409`）** | **`12 / 30`**（余 18） | 每组 **`2 / 10`**（余 8） | **`18 / 20`**（12+6，余 2） | 每组 **`3 / 5`**（2+1，余 2） | `0 / 5` | 6 次代表性重放均在签发后 ~2s 内完成（TTL 120s 余量 >115s），重放前只读查库证实 `status='CONSUMED' AND expires_at > NOW(3)`。窗末自然等待至 **`t >= t0(A-W1) + 62s`**。 |
| **A-W2** | **33-A 视觉拒绝 R3（6 组×1 轮 = 6 次，累计 18 次 `422`）+ `44-1` 停正式容器服务故障对照（`UNKNOWN`/`NOT_ENROLLED`/`USER_DISABLED` 各 1 次 `503` = 3 次）+ 停容器期密码/状态/本人撤销回归 + `docker start` 恢复后 1 次复查（`NOT_ENROLLED` `422`）** | **`10 / 30`**（6+3+1，余 20） | `NOT_ENROLLED` **`3 / 10`**；`UNKNOWN`/`USER_DISABLED` `2 / 10`；其余 `1 / 10` | **`10 / 20`**（6+3+1，余 10） | `NOT_ENROLLED` **`3 / 5`**；`UNKNOWN`/`USER_DISABLED` `2 / 5`；其余 `1 / 5` | `REVOKE_USER`：`NOT_ENROLLED` **`1 / 5`** | 停容器期间的密码登录、`/api/auth/me`、`/api/persons`、`/api/approvals/pending`、`FAPI-01`、登出均不耗登录限频。窗末自然等待至 **`t >= t0(A-W2) + 62s`**。 |
| **A-W3** | **33-A 自然触发 USER 维度 `429` 专项（含 IP 未耗尽反向证明）**：<br>① `r08b_a_unknown`：`6×FAPI-06` + `5×FAPI-07(422)` + 第 6 次 `FAPI-07 → 429 + Retry-After`（第 6 挑战保持 `ISSUED`）；<br>② `r08b_a_not_enrolled`：`6×FAPI-06` + `5×FAPI-07(422)` + 第 6 次 `FAPI-07 → 429 + Retry-After`（第 6 挑战保持 `ISSUED`）；<br>③ 紧接发 1 次第 3 账号 `r08b_a_revoked` 的 `FAPI-06 → FAPI-07 → 422 NO_FACE`。 | **`13 / 30`**（6+6+1，余 17） | `UNKNOWN` **`6 / 10`**；`NOT_ENROLLED` **`6 / 10`**；`REVOKED` `1 / 10` | **`11 / 20`**（5+5+1，余 9；两次 `429` 不递增 IP 桶） | `UNKNOWN`：5 次通过 + 第 6 次 **`429`**；`NOT_ENROLLED`：5 次通过 + 第 6 次 **`429`**；`REVOKED`：`1 / 5`（返回 `422`） | `0 / 5` | **精确归因证明**：① `UNKNOWN` 触发 `429` 时 IP 仅 `5/20`；② `NOT_ENROLLED` 触发 `429` 时 IP 仅 `10/20`；③ 第 3 账号随即返回 `422` 而非 `429`，直接证明共享 IP 桶未耗尽、两个 `429` 严格由 `LOGIN_ATTEMPT_USER` 触发且不依赖账号存在性。窗末按响应头等待 **`max(Retry-After_1, Retry-After_2) + 2s`（自最后一次 `429` 起 ≥ 62s）**。 |
| **A-W4** | **33-A `429` 冷却到期自然恢复验证**：`r08b_a_unknown` 与 `r08b_a_not_enrolled` 各执行 1 次 `FAPI-06 → FAPI-07 (422 NO_FACE)` 确认自然解封 | **`2 / 30`**（余 28） | 两者各 **`1 / 10`** | **`2 / 20`**（余 18） | 两者各 **`1 / 5`** | `0 / 5` | 记录 `t0(A-W4)`；确保在进入步骤 3（`B-W0`）前满足 **`t >= t0(A-W4) + 62s`**。 |
| **S2（44-2）** | **功能关闭态（`FACE_AUTH_ENABLED=false`）**：隔离 Java 重启为关闭态，按接口合同验证 `FAPI-01..07` + 密码/RBAC/登出 | `0 / 30`（`FAPI-06` 在限频前 `503`） | `0 / 10` | `0 / 20`（`FAPI-07` 在限频前 `503`） | `0 / 5` | `REVOKE_USER`：`NOT_ENROLLED` **`1 / 5`**（`FAPI-02` 在限频前 `503`） | 不消耗任何登录限频；完成后确认 `t >= t0(A-W4) + 62s` 再进入步骤 3。 |
| **B-Pre** | **33-B 8 组隔离合成夹具准备（`r08b_b_*`，经正常合成 `FAPI-02/03/05` 构造，无直写假密文）** | `0 / 30` | `0 / 10` | `0 / 20` | `0 / 5` | 需登记账号各 `REAUTH_USER 1/5`；`REVOKED` 另 `REVOKE_USER 1/5` | 仅使用独立用户 `REAUTH/REVOKE` 桶，零消耗 `LOGIN_*` 桶；确认 `ACTIVE_MATCH` 等正向登出不耗人脸限频。 |
| **B-W0** | **33-B 预热窗（8 组各 1 次 = 8 次，不计入正式时序）** | **`8 / 30`**（余 22） | 每组 **`1 / 10`** | **`8 / 20`**（余 12） | 每组 **`1 / 5`** | `0 / 5` | 预热仅稳定 JVM/连接池/MySQL 页缓存，结果单独记录不入正式统计；`ACTIVE_MATCH` 签发令牌随轮登出。窗末自然等待至 **`t >= t0(B-W0) + 62s`**。 |
| **B-W1 ～ B-W5** | **33-B 正式采样（5 个独立自然窗口；每窗 8 组×2 轮均衡轮转 = 16 次/窗，总计每组 `n = 10`、总 80 次，含 `ACTIVE_MATCH` 正向对照 10 次 + 7 拒绝组各 10 次）** | 每窗 **`16 / 30`**（余 14） | 每窗每组 **`2 / 10`**（余 8） | 每窗 **`16 / 20`**（余 4） | 每窗每组 **`2 / 5`**（余 3） | `0 / 5` | 每窗固定轮转 8 组顺序避免顺序偏差；每窗结束自然等待至 **`t >= t0(B-Wk) + 62s`**（`k=1..5`）。 |
| **B-W6** | **`44-3` 受控慢替身读取超时（1 次）+ 客户端中途取消双子场景（未完整上传 1 次 + 已受理客户端断开 1 次）** | **`3 / 30`**（余 27） | 单账号最多 **`3 / 10`** | 至多 **`3 / 20`**（未完整上传若于 Nginx 终止则实耗 `2 / 20`，预算按上限 `3` 计） | 单账号至多 **`3 / 5`** | `0 / 5` | 慢替身延迟 > 5500 ms 触发 Java 生产配置 `5000 ms` 读取超时 `503`；已受理断开走既有恢复闸门。总实机耗时约 11–12 分钟。 |

**样本净化与异常处理铁律（对应 R08-B1.1 §3.A 第 7–8 条）**：
- `B-W1～B-W5` 中若发生任何非预期 `429`、传输中断、`502/503/504` 或非合同响应，**绝不混入正常时序统计数组**，也**绝不选择性删除失败样本**；必须保留其完整脱敏原始回执至 `anomalies` 字段，按冻结原合同如实判定 `FAIL` 或触发停止条件。
- 正式统计明确输出：每组 `FAPI-06`/`FAPI-07` 的 `n`、min、P50、P95、max（nearest-rank，ms）、客户端/Nginx/Java 三层耗时、7 个后置拒绝组间最大 P50 差值与 P95 跨度、`ACTIVE_MATCH` 正向对照分栏统计、以及明确声明“不设人为耗时通过阈值、不修改冻结算法、不向正式 Python 植入人工同步屏障、不声称消除所有侧信道”。

---

## 3. CP-43 后端证据收口：完整数据流、有效进程转储核查与可执行 SOP

> **持久化边界总纲**：
> - **允许合法持久化**：隔离 MySQL `face_template` 中经 AES-256-GCM 加密的模板密文（512 B）、随机 `aes_nonce`（12 B）、认证标签 `aes_tag`（16 B）及非生物状态元数据（撤销后立即置 `NULL` 并受 `ck_face_template_payload` 强约束）；脱敏 `operation_log` 审计；获批脱敏测试回执。
> - **严禁持久化**：原始人脸图像/帧字节、视频流、裁剪图与 128 维明文特征向量。
> - **明确剩余边界（绝不以本轮合成替身或无脸拒绝冒充）**：① **正式 Python 模型成功产出 128 维特征向量时的动态运行观察**（待后续获授权真人线补充）；② **浏览器侧与正式 Vue 页面零落盘验收**（归属 R07 联合验收 `CP-41` + `CP-43` 前端侧）。

### 3.1 后端 10 条核心数据流与保留路径复核矩阵

| # | 数据流 / 保留路径 | 源码与配置静态实证 | 持久化定性 | 既有实测证据 | R08-B 补充核查与精确边界 |
| --- | --- | --- | --- | --- | --- |
| 1 | **Java 内存 multipart** | [`FaceMultipartConfiguration.java:15-27`](../../../src/main/java/com/wjx871/population/faceauth/ingress/FaceMultipartConfiguration.java#L15-L27) 排除 3 条人脸 POST；[`FaceMultipartFilter.java:21-64`](../../../src/main/java/com/wjx871/population/faceauth/ingress/FaceMultipartFilter.java#L21-L64) 阻断隐式 Servlet spool；[`FaceMultipartValidator.java:31-135`](../../../src/main/java/com/wjx871/population/faceauth/ingress/FaceMultipartValidator.java#L31-L135) 纯内存有界解析；[`FaceLifecycleService.java:67`](../../../src/main/java/com/wjx871/population/faceauth/FaceLifecycleService.java#L67) / [`FaceLoginService.java:61`](../../../src/main/java/com/wjx871/population/faceauth/FaceLoginService.java#L61) 在 `finally` 覆零（诚实标注 JVM/GC 不承诺物理内存瞬时擦除）。 | 严禁落盘 | R07-A1/A2、R08-A2 `0B` 阈值专用 Servlet 目录 `spills=0`（A1 普通 4 MiB 材料阳性对照 `spills=4`）。 | R08-B2 在超时与中途取消双场景复验 `spills=0`；未来若容器化部署 Java 再补 Linux 容器复核。 |
| 2 | **Python multipart 与内存解码** | [`multipart_parser.py:73-204`](../../../services/face-auth/app/multipart_parser.py#L73-L204) 低层回调有界 `bytearray`（无 `UploadFile`/`SpooledTemporaryFile`）；[`image_io.py:14-91`](../../../services/face-auth/app/image_io.py#L14-L91) 纯字节 SOF + `cv2.imdecode` 内存解码。 | 严禁落盘 | R01/R02 单测；P2-C/C.1、R07-A2、R08-A2 均证 `/tmp=0`、`docker diff=0`。 | **剩余项**：正式模型成功返回 128 维向量时的同轮动态观察，不以无脸拒绝或合成替身代替。 |
| 3 | **OpenCV / ORT 处理** | [`assets.py:50-76`](../../../services/face-auth/app/assets.py#L50-L76) 字节读入创建 CPU `InferenceSession`（`log_severity_level=4`）；[`main.py:45-48`](../../../services/face-auth/app/main.py#L45-L48) 关闭 OpenCV 日志；全程 NumPy `ndarray` 内存推理。 | 严禁落盘 | P2-C 60s 负载（479 次）与 P2-C.1 强杀均 `/tmp=0`、`docker diff=0`。 | 诚实标注：超时/断连后原生线程须待当前算子退出才释放内存与信号量槽位。 |
| 4 | **Linux Nginx 临时目录** | [`face-auth-https-linux-r08-dual-isolated.conf.template`](../../../config/nginx/face-auth-https-linux-r08-dual-isolated.conf.template) 与单实例模板对 3 条人脸 POST 强制 `proxy_request_buffering off`、`proxy_buffering off`、`client_body_in_file_only off`、`3m` 同等缓冲与 16 MiB 有界 `tmpfs`。 | 严禁落盘（人脸路径） | R07-A3.2 阳性对照 `buffer-control` 捕获 31/61 次 `inotify`，正式人脸与 R08-A2 三阶段全 `fileEvents=0 / peakFiles=0 / finalFiles=0 / maxUsedBytes=0`。 | R08-B2 在 33-A/33-B/44-3（含超时与中途取消）同步验证 `inotify=0`。 |
| 5 | **容器可写层与 tmpfs** | Python [`docker-compose.yml:6-25`](../../../services/face-auth/deploy/p2-c/docker-compose.yml#L6-L25) 与 Linux Nginx 容器均非 root、`read_only: true`、`cap_drop: [ALL]`、`no-new-privileges:true`、只读挂载、有界 `tmpfs`、`memory.swap.max=0`。 | 严禁运行期写入可写层 | R07-A3.2 写探针均 `EROFS`；R07-A3.2 / R08-A2 `runtimeWritableLayerDelta==0`；Python `docker diff=0`。 | Java 后端目前运行于本地 Windows 隔离进程，若未来启用 [`backend.Dockerfile`](../../../config/docker/backend.Dockerfile) 须同步实测只读根与可写层。 |
| 6 | **日志与异常转储** | 日志：Java `INFO` + 仅记异常类名 + 零载荷审计；Python `--no-access-log`；Nginx 8 字段 schema + `emerg` + `json-file` 限额轮转。 | 仅允许脱敏结构化事件；严禁原图/向量/凭据与异常转储 | 全历史链路敏感扫描 `0` 命中。 | **R08-B2 只读核查升级为“宿主配置 + 实际运行进程有效配置”双层核验**（见 §3.2）：绝不仅查宿主默认值；Windows 系统转储配置仅作只读观察与边界记录，不擅自修改系统设置。 |
| 7 | **宿主机 Swap / 页面文件** | Azure 隔离主机 `yixun-face-auth` 无 Swap；容器 `memory.swap.max=0`。 | 严禁人脸内存页换出至未受控磁盘 | P2-C、R07-A3.2、R08-A2 实证 Azure `SwapTotal=0 B`、全容器 `memory.swap.current=0`。 | **边界如实记录**：本机开发 Windows 11 存在系统 `pagefile.sys`（R08-B2 仅只读查询 `Win32_PageFileUsage` 并记录，**不修改 Windows 系统设置**），不构成 Java/MySQL 层面的零 Swap 证明；目标 Linux 部署 Java/MySQL 时须复核 `SwapTotal=0`。 |
| 8 | **MySQL binlog 与备份** | [`V4_022_face_auth_core.sql:68-76`](../../database/migrations/V4_022_face_auth_core.sql#L68-L76) `ck_face_template_payload` 强约束 `REVOKED` 载荷全 `NULL`；隔离实例 `--skip-log-bin`；但团队实验室模板 [`compose.mysql.yaml:5,23`](../../../config/docker/compose.mysql.yaml#L5-L23) 启用 `--log-bin=mysql-bin --binlog-format=ROW`。 | 仅合法存 AES-GCM 密文与元数据；明文向量/原图禁止入库 | P1/D2-C/R07-A2/R08-A2 实查隔离库 `log_bin=OFF`、`general_log=OFF`、`slow_query_log=OFF`，撤销后密文/nonce/tag 为 `NULL`。 | 见 **§3.3 SOP-43-A**（书面可执行运维规程；**SOP 不代表生产运维已完成，本轮严禁删历史数据、备份或 binlog**）。 |
| 9 | **模板加密及密钥退役** | [`FaceTemplateCryptoService.java:38-221`](../../../src/main/java/com/wjx871/population/faceauth/crypto/FaceTemplateCryptoService.java#L38-L221) AES-256-GCM（32 B 钥、96-bit `SecureRandom` nonce、128-bit tag、7 字段长度前缀 AAD），支持 `FACE_TEMPLATE_PREVIOUS_KEYS` 双读与 `finally` 清零明文缓冲。 | 密文合法落库；密钥仅由秘密存储/受控环境注入 | R03 单测与 P1 MySQL 8.4 实测双读轮换与 AAD/密文篡改拒接。 | 见 **§3.4 SOP-43-B**（书面可执行退役规程；**SOP 不代表已执行实际密钥退役，本轮严禁删既有密钥文件**）。 |
| 10 | **授权测试材料保留** | [`p2-b-sample-governance-plan.md`](p2-b-sample-governance-plan.md) §3/§5/§6；所有仓外回执仅存脱敏统计。 | 默认零原图/零视频留存；例外须独立台账与到期双人销毁 | D2-C 本人单人测试结束后已核实 `face_d2_app` 撤销清载荷且无原图落盘；全历史回执敏感扫描 `0` 命中。 | 历史证据原样保留；多主体志愿者授权材料保留与销毁随 `CP-04/11/12/50` 另行审批。 |

### 3.2 异常转储与 Windows 页面文件只读核查规范（覆盖实际运行进程有效配置）

在 R08-B2 步骤 0 与运行态（步骤 1/3），按以下三层执行**纯只读**核查，禁止修改 Azure 宿主或本机 Windows 系统配置：

1. **Azure Linux 宿主与守护服务（只读）**：
   - 读取 `/proc/sys/kernel/core_pattern`、`/proc/sys/fs/suid_dumpable`；
   - 查询 `systemd-coredump.socket` / `apport.service` 存在与激活状态，及 `/var/lib/systemd/coredump` / `/var/crash` 非空计数（只读，不删任何文件）。
2. **Azure 实际运行容器进程的有效配置（核心，不仅看宿主默认值）**：
   - 对运行中的 **Linux Nginx 容器**（master 及全部 worker PID）与运行中的 **正式 Python 推理容器 `yixun-face-auth-p2-c`**（Uvicorn PID），分别只读采集 `/proc/<pid>/limits` 中的 `Max core file size`（软/硬上限）及 `/proc/<pid>/status` 中的 `Dumpable`；
   - 核验实际运行进程的有效 core dump 限制，若有效 `Max core file size` 非 `0` 则在回执中标出为目标部署硬化项（如容器 `--ulimit core=0:0`），不隐瞒或用宿主默认值替代。
3. **本机 Windows 隔离 Java 进程有效参数与系统边界（只读）**：
   - 隔离 Java 启动命令显式附加 `-XX:-HeapDumpOnOutOfMemoryError`，运行态通过进程有效 JVM 参数（`RuntimeMXBean.getInputArguments()` 或 `jcmd <pid> VM.flags` 只读）核实 `-XX:-HeapDumpOnOutOfMemoryError` 已生效且未配置 `-XX:+HeapDumpOnOutOfMemoryError` / `-XX:HeapDumpPath`；
   - 对本机 Windows 系统页面文件（`Get-CimInstance Win32_PageFileUsage` 只读存在性）与 Windows Error Reporting `LocalDumps` 注册表键（`HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting\LocalDumps` 只读查询）仅作事实与风险边界记录，**严禁修改注册表、页面文件或系统转储策略**。

### 3.3 SOP-43-A：MySQL `ROW` binlog、备份与恢复后撤销重放规程（书面 SOP，未在生产执行）

> **声明**：本节为面向团队目标部署（如启用 `--log-bin=mysql-bin --binlog-format=ROW` 的 MySQL 实例）的书面恢复规程。尚未进行实际恢复、生产演练或删除数据、备份、binlog；不得将核对示例当成生产恢复脚本。

| 阶段 | 责任角色 | 强制核查点 / 操作步骤 | 异常阻断条件 |
| --- | --- | --- | --- |
| **1. 基线与保留期治理** | 数据库运维（赵书亚）+ 后端（walker） | 确认目标库 `binlog_expire_logs_seconds` 有界（建议 ≤ 7 天且符合组织合规）；核实备份静态加密、仅运维账号可读，`general_log` 关闭且慢日志不记带参敏感 SQL。独立于业务快照保存外部不可变撤销台账，以稳定事件标识、有序时间水位、用户及模板版本标识覆盖全部撤销路径，包括本人 FAPI-05 和未来获准的管理员清理（如 FR-10），不归档载荷。同库 `operation_log` 会随业务库快照或 PITR 一起回滚，不能单独证明恢复点后的撤销已全部重放。 | 备份明文存放于公用目录、binlog 无过期上限、台账覆盖不全或不独立 → **阻断上线**。 |
| **2. 故障恢复前置冻结** | 后端（walker）+ 数据库运维 | 执行任何时间点恢复（PITR）或历史备份回档**之前**，必须先将全部应用实例置为 `FACE_AUTH_ENABLED=false`（确认 `FAPI-01` 返回 `faceServiceAvailable=false`，原密码登录与 `FAPI-05` 仍独立可用），严禁在未完成撤销重放前开放人脸登录。 | 未先关闭人脸开关即回档开放流量 → **立即阻断并停用人脸入口**。 |
| **3. 关闭态恢复、撤销重放与只读事实核验** | 数据库运维 + 后端复核 | 依外部不可变台账核对恢复点至冻结点的完整性，再使用单独评审、可追溯且满足幂等与事务约束的恢复操作。保持 `FACE_AUTH_ENABLED=false`，只读对账：模板 `REVOKED`、`embedding_ciphertext`/`aes_nonce`/`aes_tag` 全 `NULL`、`row_version` 演进、`active_user_id` 生成列与唯一约束、`face_consent_record` 撤销状态、`face_challenge` 过期或明确失效，以及 `DURABLE_DB_REQUIRED` 的 `jwt_revocation`/`jwt_revocation_checkpoint` 权威水位。FAPI-01 核对本人状态；合法 FAPI-07 此时应返回 `503 FACE_SERVICE_UNAVAILABLE`。 | 台账不连续、版本谓词冲突、载荷非空、挑战仍可被恢复快照复活或撤销水位未核实 → **保持关闭，人工审计**。 |
| **4. 隔离恢复演练或受控重开后的行为核验** | 双方签字 | 在隔离恢复演练环境启用人脸功能，或在阶段 3 审批通过后受控重启；重新签发挑战，使用符合门禁条件的获准验证输入，单独验证已撤销用户 FAPI-07 返回 `401 FACE_AUTH_FAILED`，同时核对 FAPI-01 为 `REVOKED`。保存脱敏核验记录。 | 任何撤销账号仍 `ACTIVE`、签发了人脸 JWT 或无法证实后置拒绝 → **停止并保持或恢复关闭态**。 |

冻结实现的 [`revokeActive`](../../../src/main/resources/mapper/FaceAuthTemplateMapper.xml) 以模板版本和行版本等谓词更新，清空三列载荷并递增 `row_version`；`active_user_id` 由状态生成，不能手工赋值。[`FaceLifecycleTxService.revoke`](../../../src/main/java/com/wjx871/population/faceauth/FaceLifecycleTxService.java) 同事务执行 `revokeOutstanding`，本人登记/更新挑战也受模板状态或版本复核约束；[`face_challenge` 的消费与过期语义](../../../src/main/resources/mapper/FaceAuthChallengeMapper.xml) 要单独核对，不能假定正常撤销会批量删除或失效所有挑战。恢复前仍须评审旧挑战的过期/失效处理及业务、同意、审计与会话水位的一致性；简化 `UPDATE` 不可直接用于生产恢复。

### 3.4 SOP-43-B：模板加密密钥轮换与退役规程（书面 SOP，未在生产执行）

> **声明**：仅书面规程。本轮不轮换、退役或删除任何密钥，不修改生产密钥配置，不执行数据库恢复或离线重加密作业。

| 阶段 | 责任角色 | 强制核查点 / 操作步骤 | 异常阻断条件 |
| --- | --- | --- | --- |
| **1. 先部署新旧双读，再切换写钥** | 后端（walker）+ 部署运维 | 在受控秘密存储生成新 32 B 随机密钥和版本 `K_new`。第一步：全部节点保持 `K_old` 为写钥，并预置 `FACE_TEMPLATE_PREVIOUS_KEYS` 条目 `K_new=<base64-or-hex>`；核验全节点均可双读后才进入第二步。第二步：滚动将 `FACE_TEMPLATE_KEY_VERSION`/`FACE_TEMPLATE_KEY_MATERIAL` 切换至 `K_new`，在每个已切节点的 `PREVIOUS_KEYS` 以 `K_old=<base64-or-hex>` 留存旧钥，同时移除该节点的 `K_new` 历史条目，避免主钥版本冲突。配置解析以 [`FaceTemplateCryptoService.loadKeys`](../../../src/main/java/com/wjx871/population/faceauth/crypto/FaceTemplateCryptoService.java#L191) 为准：条目以逗号分隔、版本与材料以 `=` 分隔。核验跨节点双读、新登记与更新写入 `K_new`。 | 任一节点不能双读、版本冲突或自检失败 → **停止滚动，回到经验证的双读配置**。 |
| **2. 业务更新与密钥迁移分别核验** | 后端（walker）+ 数据库运维 | 用户主动 FAPI-04 会产生新 UUID `template_version`、保留 `enrolled_at`、追加新同意记录并递增 `row_version`。经审批的独立离线重加密只更换 `key_version` 和加密载荷：按原 `Binding` 校验 AAD 并解密，以 `K_new` 与新随机 96-bit nonce 重加密，保留原业务 `template_version` 和 `enrolled_at`，用 CAS 递增 `row_version`，不伪造用户同意，最后清零明文缓冲且不落盘。 | AAD/GCM 校验失败、并发版本冲突未按规程收口、出现明文泄露或误改业务字段 → **中断任务并人工排查**。 |
| **3. 退役前强制前置核查** | 数据库运维 + 后端复核 | 执行只读核查 SQL：<br>`SELECT key_version, COUNT(*) FROM face_template WHERE status='ACTIVE' GROUP BY key_version;` 必须确认 **`K_old` 计数严格为 `0`**；同时核查 `K_old` 所覆盖的全部历史 binlog 与数据库备份均已超过保留期并按规程完成轮转/清理（或在明确接受历史备份不可再解密人脸密文的前提下获书面签批）。 | `status='ACTIVE' AND key_version='K_old'` 计数 `> 0`、或仍存在计划内需要用 `K_old` 解密的有效窗口 → **严格阻断退役，禁止移除 `K_old`**。 |
| **4. 移除旧钥与不可逆验证** | 部署运维 + 后端复核 | 从 `FACE_TEMPLATE_PREVIOUS_KEYS` 移除 `K_old` 并滚动更新实例；验证新密文（`K_new`）登录与更新正常，且构造的隔离测试旧密文（`K_old`）解密明确失败关闭（不泄漏明文、不阻断原密码登录与本人撤销）；按秘密存储规范吊销/销毁 `K_old` 并归档脱敏退役记录。 | 移除后出现活跃用户解密异常或错误降级为明文/跳过校验 → **立即阻断并切换人脸开关 `false` 保护现网**。 |

---

## 4. CP-44 故障证据收口：原条件映射、精确边界与两人演练清单

### 4.1 既有故障证据 → CP-44 原条件逐项映射与最小补验边界

小 g 已于 2026-12-10 裁定 `CP-44` 转为 **`IN_PROGRESS`**。维持既有 **3 项最小后端补验范围（`44-1`、`44-2`、`44-3`）**，并严格规定**四类故障证据绝不混用**（停正式推理容器 vs 断 SSH 隧道 vs 功能关闭态 vs 合成替身超时）：

| CP-44 原始验收条件 | 既有实证覆盖 | 是否在 R08-B2 补验 | 精确边界与强制核验点 |
| --- | --- | --- | --- |
| **1. 停推理容器与恢复** | P2-C.1 仅直连容器 `SIGKILL`；D2-B/R07-A2/R08-A2 仅断 SSH 隧道（未真实停 `yixun-face-auth-p2-c`）。 | **是（`44-1`）** | **必须保持 SSH 隧道进程与本地 `18870` 监听畅通**，经目标 Linux HTTPS → Java → 真库对正式容器执行受控 `docker stop yixun-face-auth-p2-c`（不关 Azure VM），验证 `FAPI-07` 返回统一 `503` + 挑战 `CONSUMED`，密码/状态/`FAPI-05` 撤销/登出/核心业务正常，再人工 `docker start` 恢复并核对 `/internal/v1/ready=READY` 与业务恢复。**绝不以断隧道替代停容器证据。** |
| **2. 网络中断（断隧道 / 主备节点宕机）** | D2-B、R07-A2、R08-A2 已完整实证断隧道 `503` + 恢复，以及主节点停机 `GET/HEAD` 切备与 `POST` `502` 不重放。 | **否（后端已充分覆盖）** | 与 `44-1` 分栏引用；仅剩前端断网 UI 提示归 R07 联合演练。 |
| **3. 功能关闭状态与密码回退** | R03/R06/P1 仅直连 Java；未经目标 Linux HTTPS 代理实测。 | **是（`44-2`）** | 经目标 Linux HTTPS 代理对 `FACE_AUTH_ENABLED=false` 的隔离 Java 发送**全部符合冻结接口合同的请求**：<br>• `FAPI-01`（有效 Bearer JWT `GET`）：`200`，`faceServiceAvailable=false`、`canEnroll=false`、`canUpdate=false`；<br>• `FAPI-02`（Bearer + 合法 JSON `{purpose:"ENROLL", currentPassword, consentAccepted:true, consentVersion:"face-consent-v0.2"}`）：`503 FACE_SERVICE_UNAVAILABLE`；<br>• `FAPI-03` & `FAPI-04`（Bearer + 合法 multipart：合规 UUID `challengeId` + 3 帧合法 JPEG ≤ 200 KiB、总长 ≤ 3 MiB）：均通过 `multipart.read` 后返回 `503 FACE_SERVICE_UNAVAILABLE`；<br>• `FAPI-06`（合法 JSON `{username}`）：`503 FACE_SERVICE_UNAVAILABLE`；<br>• `FAPI-07`（合法 multipart：`username` + 合规 UUID `challengeId` + 3 帧合法 JPEG）：返回 `503 FACE_SERVICE_UNAVAILABLE`；<br>• 核实私有推理调用计数 `sampleCount == 0` 且正式容器保持 `exited`；<br>• 同时验证密码登录 `200`、`/api/auth/me` `200`、`/api/persons` `200`、`/api/approvals/pending` viewer `403`、`FAPI-05` 本人复验撤销（合法 `{currentPassword}`）`200`、`/api/auth/logout` `200` 及旧 JWT `401`。 |
| **4. 请求超时与用户取消** | P2-C 与 R07-A1/A3.2 为分段验证，缺目标链路端到端实证。 | **是（`44-3`）** | **子项 44-3a（合成替身读取超时，与停容器/断隧道严格区分）**：受控慢替身延迟 > 5500 ms 触发 Java 生产配置 `read-timeout-ms=5000` 超时，返回 `503`、`timing-summary.timeoutCount >= 1`、挑战 `CONSUMED` 不重放，经既有恢复闸门核验。<br>**子项 44-3b（客户端中途取消 — 严格区分 3 态，绝不假定取消等于服务端回滚）**：<br>① **未完整上传（`INCOMPLETE_UPLOAD`）**：发送合法 `Content-Length` 与约 40% multipart 请求体后主动断开 TLS 流（无终结边界）→ 观测 Nginx 记录 `499`/中断、Java `timing-summary` 推理增量 `= 0`、挑战维持 `ISSUED`、`inotify=0`、`spills=0`；<br>② **已受理但客户端提前断开（`ACCEPTED_CLIENT_ABORT` / `OUTCOME_UNKNOWN`）**：先落盘持久化 `UNKNOWN` 恢复标记并携带 `X-D1-Operation-Id`，完整发送合法 `FAPI-07` multipart 并待慢替身确认受理进入处理后再主动断开 TLS 流 → **严禁假定服务端事务回滚** → 保持 `UNKNOWN` 阻断后续写入与重放 → 经既有恢复闸门查询同实例签名 `FINISHED` + 查库核实 `challenge=CONSUMED` 与模板状态不变 → 确认后方转 `RECONCILED`，并同步核验 `inotify=0`、`spills=0`。 |
| **5. 非 JSON 代理错误与限频** | R07-A1/A2/A3.2、R08-A2 已证 HTML `413/502/504`；33-A 补目标代理下自然 USER `429`。 | **随 33-A 顺带覆盖** | 前端 UI 对非 JSON 错误与 `Retry-After` 的友好展示归 R07 联合演练。 |
| **6. 不假报成功、不自动重放、结果不明后状态核对** | D1-R01/D2-B/R07-A2/R08-A2 已多次实战验证 `UNKNOWN → 签名 FINISHED / 库事实 → RECONCILED`。 | **复用既有恢复闸门** | 在 `44-3a`、`44-3b②` 中全程复用既有持久化恢复闸门，不绕过、不换路径。 |
| **7. 原密码、状态与撤销独立及核心业务回归** | R06/P1 91+65 回归 + `CP-34 PASS` 认可。 | **随 44-1/44-2 顺带复核** | 在 `44-1` 与 `44-2` 期间顺带验证密码登录、`/api/auth/me`、`/api/persons`、`/api/approvals/pending` 与 `FAPI-05`。 |
| **8. 与知识库组协调共用路由/端口/迁移** | 零改动 `ai-service/`、`services/ocr/` 及其他组迁移，`V4_022` 无冲突。 | **静态核对** | 团队总集成合入前与王家兴/知识库组做最终核对。 |
| **9. 两人团队联合演练** | **尚未执行**（待张蕊正式 Vue 页面、真人样本治理及另行授权）。 | **维持 `NOT_RUN`** | 详见 §4.2；**未完成前绝不宣称 `CP-44 PASS`**。 |

### 4.2 两人团队联合演练操作清单（`NOT_RUN / PENDING_FRONTEND_AND_AUTHORIZATION`）

> 严禁由 Agent 代点摄像头或单人冒充两人演练；仅在正式 Vue 页面就绪、真人样本治理获批且 walker 另行授权后由 **成员 A（walker，后端与隔离运维）** 与 **成员 B（张蕊，正式 Vue 前端操作者）** 共同执行。

1. **前置核查**：确认隔离库恢复标记均为 `RECONCILED`、镜像与模型 SHA-256 一致、测试账号为独立隔离账号、客户端引导资产完成课程分发准入确认。
2. **主线 A（正常全生命周期）**：密码登录 → `FAPI-01`（`NOT_ENROLLED`）→ 同意 + `FAPI-02` + 手动采集预览确认 + `FAPI-03` 登记（`ACTIVE`）→ 登出 → `FAPI-06/07` 人脸登录与 RBAC 核对 → `FAPI-02/04` 更新模板（`templateVersion` 变、`enrolledAt` 不变）→ 登出（旧 JWT `401`、模板仍 `ACTIVE`）→ 再登录并 `FAPI-05` 撤销（状态 `REVOKED`、当前会话不退出、随后人脸登录 `401 FACE_AUTH_FAILED`、库内载荷全 `NULL`）。
3. **主线 B（受控故障与恢复）**：① 停正式推理容器（不关 VM）→ 页面友好 `503` 无自动重放 → 同页切换密码登录、`FAPI-01`/`FAPI-05` 均正常 → 人工 `docker start` 恢复；② 切 `FACE_AUTH_ENABLED=false` → 人脸关闭提示、密码与本人撤销可用；③ 采集/上传中途取消（立即释放 `track`/Worker/Canvas/ObjectURL）与结果不明提示（锁定禁用重放、引导刷新 `FAPI-01` 核对并回退密码）；④ `429` 按 `Retry-After` 提示等待且不自动重试，公开 `401` 不清已有密码会话。
4. **收尾归档**：核查模板撤销清载荷、录屏/截图/日志零敏感信息、容器与端口清场、与知识库组路由/端口/迁移零冲突，双方签字归档后提交小 g 评审 `CP-44`。

---

## 5. R08-B2 可执行最小实机顺序、既有工具复用评估、异常停止条件与清场核验表

> **准入状态**：R08-B2 全部步骤当前为 **`NOT_RUN / PENDING_WALKER_AUTHORIZATION`**。以下给出可直接落地的最小执行顺序、既有工具能力诚实评估及最小测试层改动提案，待小 g 复核及 walker 明确授权后按序实施。

### 5.1 R08-B2.1 FINAL 实机适配、冻结门禁与证据口径

R08-B2.1 FINAL 为已授权时的 R08-B2.2 实机补验提供测试层适配。它复用冻结的 **R08-A2 方案 A：Linux Nginx HTTPS → `/run/r08a` 原生双路 UDS → Windows 双 JVM → 隔离 MySQL 8.4**。A、S2、B 各使用一对独立启动的隔离 JVM，Nginx 运行 `active-active`、两个 worker；全部恢复受控写操作走既有 `PROXIED_DUAL`。冻结 Nginx 模板、八字段日志、生产代码和 R08-A2 原有入口及阶段剧本照旧。

| 工具 | 复用与适配范围 |
| --- | --- |
| T1：隔离 JVM | 每阶段校验两个不同实例的进程和端口归属、`D2-HARNESS-V1`、一致的配置摘要与同一数据库、密钥及版本；Redis 关闭，撤销强制主库。`faceAuthEnabled` 由 `READY` 证明；B2 两 JVM 均显式禁用 OOM 堆转储并核对实际生效，R08-A2 原调用不变。 |
| T2：正式推理容器 | 复用 `real-azure.mjs` 的身份、固定镜像、资产证明和受控停启。`44-1` 保持同一 SSH 隧道，按同一容器身份和经验证的 `StartedAt` 同步代理侧观察基线；Python 转储只读核验。 |
| T3：目标代理与转储 | 复用 `r08-stage-b.mjs` 的严格 SSH、仓外临时 CA、端口所有权检查、双路 UDS 及 `r08-remote-agent.py` 的固定资源管理；仅在 A 对正式容器运行态采集 Python、Nginx 有效转储配置。缺失的 `Dumpable` 保留 `UNAVAILABLE`；管道式 `core_pattern` 即使软硬限额均为零，仍保留风险。Windows 页面文件及 WER `LocalDumps` 摘要只读。 |
| T4：编排与隔离观察 | `verify-r08b-security-closure.mjs` 门禁通过后加载 `r08b/real-adapter.mjs`，复用 R08-A2 恢复闸门，连接 14 个固定阶段、限频调度、按本轮 namespace 管理的夹具、无落盘检查与脱敏回执。限频观测在隔离主库用同一运行密钥按固定 scope 和目标主体计算 HMAC，以汇总计数、锁定状态和变化量证明归因；不导出密钥、桶标识或主体明细，不清表、不换密钥。 |

默认入口 `node scripts/ops/verify-r08b-security-closure.mjs` 只给出 E0 计划。`node scripts/ops/verify-r08b-security-closure.mjs --run-r08-b2` 须经 walker 明确授权，并设置 `R08_B2_AUTHORIZED=1` 与 `R08_B2_FROZEN_SHA`。后者须为当前 Windows 仓库根目录中 `personal/walker/face-auth/r08-b-security-closure` 的 40 位冻结 HEAD，且必须是 **`942bd53339536c6c9a08c93952b60b4bd7b11e82` 的严格后继**。暂存区须空；工作区仅允许既定本地修改 `.gitignore`、`scripts/windows/start_all.bat` 及 `.agent-teams/` 下未跟踪文件。数据库目标只接受 `127.0.0.1:13328/face_d2_app_r08`。离线测试使用注入夹具或本机受控替身，只提供 E0/E1，不能替代真实代理、MySQL 或正式模型证据。

实际等待以调度器为准：对所有受影响桶取 `max(windowEndsAt, lockedUntil)` 的最晚值，再加 `2000 ms`；真实 `429` 使用响应的 `Retry-After`。§2.4 的 `t0 + 62s` 是单桶预算说明。`A-W4` 后的等待由 `S2` 完成时执行，覆盖 A 余下的登录桶和 S2 消耗的撤销桶，再进入 `B-Pre`。本轮密钥保持一致，异常原位脱敏留痕，停止且不补样。

正式时序按 **33-A 正式模型视觉拒绝**与 **33-B 合成推理后置裁决**分别归档。前两层逐样本通过响应 `traceId` 关联：客户端往返耗时，以及冻结 Nginx 日志的请求耗时和上游耗时；按组及 `FAPI-06` / `FAPI-07` 分报 `n`、min、P50、P95、max（nearest-rank，毫秒）。33-B 七个拒绝组与 `ACTIVE_MATCH` 正向对照分栏，报告拒绝组 P50 最大差、P95 跨度及相对正向对照的差值。第三层是各 JVM 通过 nonce 和 HMAC 验证的**实例生命周期推理汇总**，含调用数、丢弃数、超时数、P50/P95/max 和按推理目的计数；无法按 trace、账号、HTTP 接口或窗口归因，也不能剥离预热或故障样本。`B-W0` 的 HTTP 统计单列。算法、阈值和正式模型保持冻结；上述结论仅为描述性比较，不能据此设定时延通过门限或证明消除了侧信道。

### 5.2 R08-B2.2 实机操作顺序（待冻结与 walker 授权）

1. **步骤 0｜入场预检。** 确认固定恢复标记无未核清写操作，检查 `8080/8766/8879/10093/13308/13328/18870/18443` 监听空闲。启动隔离 MySQL 8.4.8（`D:\tmp\yixun-d2-mysql84` / `13328`），验证预期 UUID、`log_bin=OFF`、隔离库结构和初始水位及 `face_d2_app` 摘要不变。经严格 Tailscale Ed25519 SSH 核验 Azure 内存、磁盘、`SwapTotal=0`、固定镜像、正式容器为 `exited` 及本轮外部资源基线；只读采集宿主与 Windows 转储边界。
2. **步骤 1｜33-A + `44-1`：`A-Pre → A-W1 → A-W2 → A-W3 → A-W4`。** 正式容器经隔离隧道 `18870 → 8870` 供两 JVM 使用；采集运行态转储与零落盘观察。`A-Pre` 创建 6 组 `r08b_a_*` 隔离状态（未知组无账号、撤销模板只有空载荷）。`A-W1` 两轮共 12 次视觉拒绝，逐组在首轮后用同一未过期且已消费的挑战重放 6 次；`A-W2` 第三轮视觉拒绝 6 次，再做保持同一隧道的停容器 3 次 `503`、密码/状态/撤销与业务回归、同容器恢复后 1 次 `422`；`A-W3` 对两个账号自然触发 USER `429`，核对挑战保持 `ISSUED`、IP 桶仍有余额及第三账号立即返回 `422`；`A-W4` 核对两个账号自然恢复。正式时序仅计 6 组各 3 次视觉拒绝及相应挑战，重放、限频、服务故障和恢复探针另记。
3. **步骤 2｜`S2` 对应 `44-2`。** A 的代理和 JVM 退出，正式容器保持 `exited`，8870 释放，不启合成替身。新建一对 `faceAuthEnabled=false` 的 JVM，保持同一双 UDS 拓扑。验证 `FAPI-01` 返回 `200` 且 `faceServiceAvailable=false`，`FAPI-02/03/04/06/07` 统一 `503`，推理调用与限频观测均无增加；密码、本人状态、本人撤销、登出和旧令牌失效保持正常。`QUERY_VIEWER` 对 `/api/persons` 为 `200`，对 `/api/approvals/pending` 为符合原 RBAC 的 `403`。
4. **步骤 3｜33-B + `44-3`：`B-Pre → B-W0 → B-W1…B-W5 → B-W6`。** S2 的代理和 JVM 退出；正式容器继续 `exited`。新建开启人脸功能的双 JVM 指向独立回环端口（非 `18870`）的受控合成推理替身，替身只处理程序生成的 JPEG 和确定性向量 A/B。`B-Pre` 经 `FAPI-02/03/05` 与隔离状态迁移构造 8 组独立 `r08b_b_*` 夹具。`B-W0` 预热 8 次；之后 5 个自然窗口每窗 2 轮、每轮轮转起始组，共 80 次，每组 `n=10`。正向 `ACTIVE_MATCH` 单列，逐轮验登出及旧 JWT `401`；其余七组统一 `401 FACE_AUTH_FAILED`。`B-W6` 验证慢替身触发实际读取超时与 `503`，并区分未完整上传和已受理后断开。33-B 只证明合成输入下的后端裁决、故障和恢复边界，不作为正式识别或活体证据。
5. **步骤 4｜清场与归档。** 按 §5.3、§5.4 核验所有阶段的代理存储、Servlet、端口、容器及数据库状态。只有既有恢复闸门已核清、JVM 和应用连接均已退出、且夹具所有权匹配时，才清除本轮合成夹具；保留公共失败审计和自然限频状态。仓外脱敏回执写入 `D:\tmp\yixun-r08-b2\`，记录运行 SHA、回执 SHA-256、验证结果及清场异常；不以客户端断开或未知结果自动重放写操作。

`B-W6` 未完整上传仅发送约 40% 请求体，凭挑战仍为 `ISSUED`、推理及业务写入无增量和零落盘判定，边缘状态仅作观察。已受理后断开的恢复须同时具备以下四层证据，任一层不足即保持 `UNKNOWN`：

1. 隔离且串行的 HTTPS 请求结束后，从完整且不变的冻结八字段日志基线中只新增 **一条 POST**；以该行的 `traceId` 和双 UDS `upstream` 定位节点。日志没有 URI 或 `operationId`；该归因依赖排他窗口，不能声称日志直接记录了二者。
2. 同一操作 ID 的双节点回执均通过各自的 nonce/HMAC 和实例身份校验，且日志命中节点为确切 `FINISHED`、另一节点为确切签名 `UNKNOWN`，没有第二个执行节点。
3. 合成替身独立确认只接受过一次完整的三帧 `LOGIN` 推理请求；观察到接受后才关闭客户端连接。客户端断开本身不能证明服务端执行结果。
4. 隔离主库证实挑战 `CONSUMED`、模板及撤销水位不变，D2 摘要不变；双 JVM 只读状态检查和 Servlet/Nginx 零落盘观察通过。四层证据汇合后，既有恢复标记才从 `UNKNOWN` 转为 `RECONCILED`。

R08-B2.2 当前仍为 **`NOT_RUN / PENDING_WALKER_AUTHORIZATION`**。正式进度为 **`15 / 28 PASS（53.6%）`**；`G2 = PASS`，`G0 / G1 / G3 = BLOCKED`，`G4 / G5 = NOT_STARTED`。本修订不变更 §1.1 的 CP/Gate 裁定。

### 5.3 异常停止条件（Abort Gates，触发任一条立即停测、留证并收尾）

1. **基线/恢复门禁异常**：任一既有恢复标记不为 `RECONCILED`/`COMPLETED`、`face_d2_app` 摘要变化、MySQL UUID/schema/权限或 `yixun-face-auth-p2-c` 镜像/5 资产散列不符 → **零写入立即中止**。
2. **资源与安全红线触发**：Azure 可用内存低于 `2304 MiB`、宿主 `SwapTotal > 0`、任一容器 `runtimeWritableLayerDelta != 0`、`inotify > 0`、Servlet `spills > 0`、Python `/tmp > 0` 或 `docker diff > 0`、或任何日志/回执命中敏感正则 → **立即中止并保留现场回执**。
3. **非预期限频/合同违背**：在非 `A-W3` 窗口出现非预期 `429`、或在 `A-W3` 中 `r08b_a_revoked` 反向证明返回 `429`（说明共享 IP 桶提前耗尽）、或任一后置拒绝组返回非 `401 FACE_AUTH_FAILED`、或 `UNKNOWN` 恢复标记未能经签名 `FINISHED` 与库事实确认 → **立即中止，不删除异常样本、不自动重放、不强行清表**。
4. **进程/端口身份漂移**：Java PID / `instanceId` / `configDigest` 变化、SSH 隧道非预期断开（除受控测试步骤外）、或容器停止超时 → **立即停止后续业务写入并进入既有恢复闸门**。

### 5.4 清场核验表（Zero-Residual Cleanup Checklist）

| # | 核验对象 | 通过判据（全部必须显式记录于回执） |
| --- | --- | --- |
| 1 | **Azure 正式推理容器** | `yixun-face-auth-p2-c` 恢复 `Exited (0)`、`restart_count == 0`、`127.0.0.1:8870` 无监听、5 资产前/后 SHA-256 逐项一致、`docker diff == 0`、`/tmp == 0`、日志敏感扫描 `0` 命中。 |
| 2 | **Azure 隔离容器与宿主基线** | 本轮受控容器/网络/卷/UDS 全部按标签与清单清理，`cleanupErrors == []`、`foreignAfter == foreignBefore`、宿主 `SwapTotal == 0 B`、Azure VM 未被关停或改配。 |
| 3 | **本机进程与监听端口** | 全部隔离 Java JVM、合成替身、SSH 隧道、隔离 MySQL 8.4.8 均已退出；`8080/8766/8879/10093/13308/13328/18870/18443` 与本轮动态端口均为 `0` 监听。 |
| 4 | **数据库与恢复状态** | `face_d2_app` 摘要前/后完全一致（D2-C 撤销记录原样）；`face_d2_app_r08` 中本轮 `r08b_*` 合成账号/角色/模板清理完毕（`ACTIVE` 模板数 `= 0`，且未清 `face_rate_limit` 伪造计数）；全部固定恢复标记最终状态为 `RECONCILED` / `COMPLETED`。 |
| 5 | **临时证书与仓外回执** | 仓外临时 CA/私钥/会话工作目录安全回收（本地清理走回收站）；仓外脱敏回执（含全部成功与异常样本）完整保留并记录 SHA-256；全量回执与日志敏感模式扫描 `0` 命中。 |
| 6 | **Git 与受保护路径** | 工作区无未授权改动，冻结生产代码/模型/阈值/迁移/契约及受保护分支 `SHA-256` / `rev-parse` 零变化。 |

---

## 6. 后续正式前端与团队联调待办

本节汇总面向后续 R07-B、R08 联合演练与 R09 最终交付的跨成员待办：

| 责任方 | 关联检查点 | 具体待办事项 | 前置条件 / 交付判据 |
| --- | --- | --- | --- |
| **张蕊（前端主责）** | `CP-41`、`CP-43`（前端侧）、`CP-44`（两人演练） | 1. 基于冻结交付分支 [`p2-d3-backend-handoff`](p2-d-backend-handoff.md)（`5ef2a86c`）与 `face-mock` 完成正式 Vue 页面开发及 M01–M14 对账；<br>2. 实现 [`frontend/src/api/request.js`](../../../frontend/src/api/request.js) 公开/受保护路由 401 精确分流（`FAPI-07` `401 FACE_AUTH_FAILED` 不清已有密码会话）；<br>3. 接入仓库可复用采集核心 [`frontend/src/modules/face-capture/index.js`](../../../frontend/src/modules/face-capture/index.js)，严格读取服务端 `capturePolicy`，落实取消/过期/切后台/卸载时的相机 `track`、Worker、Canvas、ObjectURL 释放与零持久存储；<br>4. 与 walker 书面共同确认接口 `v1.1` 采集语义草案是否冻结，以及正式页面的“结果未确认”锁、刷新核对和密码回退交互。 | 正式 Vue 页面在 `face-mock` 通过 M01–M14；DevTools 核实零外联、零持久原图残留；具备参与 R07-B/CP-44 两人联合演练条件。 |
| **walker（后端主责）** | `CP-33`、`CP-40`、`CP-43`、`CP-44`、`CP-04/11/12/32/50` | 1. 结合小 g 对本修订方案（R08-B1.1）的复核结论，择机授权 §5.1 最小测试层补齐（`T1–T4`）及 §5.2 R08-B2 实机补验；<br>2. 协调客户端引导资产（MediaPipe `0.10.35` + `face_landmarker.task`）课程网络自托管/分发准入审批；<br>3. 若推进真实多主体评测与正式模型动态向量不落盘观察（`CP-04/11/12/32/43/50`），按 [`p2-b-sample-governance-plan.md`](p2-b-sample-governance-plan.md) 落实校方/伦理/志愿者知情同意及合规部署路径；<br>4. 配合张蕊在隔离 HTTPS 环境完成 `CP-40`、`CP-41`、`CP-43`（含浏览器）与 `CP-44` 两人演练。 | 获批后逐步推进；每项补验均须经独立复核与小 g 裁定，不自行跳级。 |
| **赵书亚 / 王家兴（团队共享与总集成，非当前阻塞项）** | `CP-43`（目标库运维）、`CP-44`（路由协调）、`CP-52`、`CP-53` | 1. 仅在最终合入团队共享库/共享分支阶段：与赵书亚复核 `V4_022_face_auth_core.sql` 迁移占号与共享库执行授权，并落地 §3.3 SOP-43-A（`ROW` binlog / 备份 / 撤销重放）与 §3.4 SOP-43-B（密钥退役）团队责任分工；<br>2. 与知识库组核对最终 Nginx 共用路由、端口及迁移编号零冲突；<br>3. 由王家兴确认最终个人集成分支合并窗口、清洁部署复现验收与团队联合演示安排。 | 未经 walker 明确授权，任何 Agent 仍严禁写入 `main`、团队基线、共享集成分支或团队共享库。 |

---

## 7. R08-B2.2 冻结实机验收记录（2026-12-10，未通过）

本节追加实机执行结果，保留上文送审时的状态与计划。执行分支 `personal/walker/face-auth/r08-b-security-closure`，执行基线 `4455db052dc76f78cff14a11f2ff9a2bbea5f940`。本轮正式 CP 仍为 **15/28 PASS**，既有 Gate 裁定不变。

### 7.1 唯一执行、预检与脱敏回执

- 只读预检通过：本地 HEAD 与授权远端一致，暂存区空，工作区仅有三项既有保留项；八条受保护分支与任务单给定值一致；指定八端口零监听。D2 与 R08 代理恢复标记为 `RECONCILED`，R08 阶段 A 标记为 `COMPLETED`。
- 经固定 Ed25519 主机指纹校验的 Tailscale SSH 可达；目标正式容器初始为 `exited`（退出码 0、重启 0），固定镜像一致，8870/18443 空闲；`MemAvailable=3,370,568 KiB`，`SwapTotal=0`。
- 只执行一次 `node scripts/ops/verify-r08b-security-closure.mjs --run-r08-b2`；CLI 退出 **1**，`result=FAIL`、`evidenceLevel=LIVE_NOT_PASSED`、`failureCode=R08B2_UNEXPECTED_RESPONSE`、`cleanupErrors=[]`。授权变量均在 `finally` 中清除，无重跑。
- 运行时间 `2026-12-10T12:46:43.640Z` 至 `2026-12-10T12:59:21.514Z`。仓外原始回执文件名 `r08b2-aae74ce2c2536928.json`，**109,929 B**，SHA-256 `fdea2614a7530c6bdf781f3b1c7dd06631574ece57765926f9a39c98a4e5e1fe`，与 CLI 一致。只归档本脱敏摘要；JWT、Bearer 值、私钥、凭据字段值和图像格式扫描 0 命中。
- MySQL 8.4.8：只使用 `face_d2_app_r08`；九张 InnoDB 表、活动模板唯一索引、挑战 CHECK 与 UTC 撤销水位 `READY` 已核验。两 JVM 经独立 `D2-HARNESS-V1` 证明，主库耐久撤销模式 `DURABLE_DB_REQUIRED`、Redis 关闭、Hikari 池各 12 槽。通过双 UDS 访问正式模型线，未启用摄像头或使用真人样本。

### 7.2 逐阶段结果与首个失败点

| 阶段 | 状态 | 实测结果或未运行原因 |
| --- | --- | --- |
| A-Pre | PASS | 正式模型线、隔离数据与双 JVM 身份准入通过。 |
| A-W1 | PASS | 12 次挑战签发 `200`，12 次无脸提交 `422 NO_FACE`；6 次仍在有效期内的已消费挑战重放均 `409 CHALLENGE_INVALID`。 |
| A-W2 | PASS | 10 次挑战签发 `200`；6 次正式模型 `422 NO_FACE`，正式容器停机期 3 次 `503 FACE_SERVICE_UNAVAILABLE`，恢复后 1 次 `422 NO_FACE`。CP-44-1 对照见下。 |
| A-W3 | FAIL | 第一组 `UNKNOWN` 的 6 次挑战均 `200`。前 5 次提交通过视觉拒绝断言，第 6 次实测 HTTP `422`，预期 `429 RATE_LIMITED`。未取得 `Retry-After`、限频归因或被限挑战保持 `ISSUED` 的证据，立即中止。第二组与第三账号 IP 反证未运行。 |
| A-W4 | NOT_RUN | 未进入自然解封验证。 |
| S2 | NOT_RUN | 未进入双节点同步关闭态（44-2）。 |
| B-Pre | NOT_RUN | 未启动合成替身或建立本阶段夹具。 |
| B-W0 | NOT_RUN | 未运行 8 组预热。 |
| B-W1 | NOT_RUN | 未采样。 |
| B-W2 | NOT_RUN | 未采样。 |
| B-W3 | NOT_RUN | 未采样。 |
| B-W4 | NOT_RUN | 未采样。 |
| B-W5 | NOT_RUN | 未采样。 |
| B-W6 | NOT_RUN | 未执行慢替身超时与两类取消（44-3）。 |

失败回执以 `CAMPAIGN.COMPLETE/STOP` 还原阶段状态。CP-33 的 33-A 正式样本 18 个（两种随机动作各 9 个），窗口末等待分别约 62,002 和 62,004 ms；这两次等待证明了**窗间**调度，不能证明 A-W3 六次请求都落在同一个数据库自然窗口。早停前未录到最终公共失败审计汇总。33-B 无 8 组 × 10 次样本、无分层时序统计、无正向合成登录登出证据；不以空统计或既有离线数据补位。

定位：[campaign.mjs:365](../../../scripts/ops/r08b/campaign.mjs#L365) 假定同组串行提交的第六次仍在同一 60 秒 USER 窗口；[real-adapter.mjs:390](../../../scripts/ops/r08b/real-adapter.mjs#L390) 与 [real-adapter.mjs:584](../../../scripts/ops/r08b/real-adapter.mjs#L584) 的身份、远端日志与库观测开销未计入单条 HTTPS 耗时；[FaceRateLimitService.java:95](../../../src/main/java/com/wjx871/population/faceauth/ratelimit/FaceRateLimitService.java#L95) 按数据库时间判窗，过期会重开桶。**窗内超时是待验证假设**：回执没有逐次数据库时钟、桶期限和尝试数，无法证明第六次实际仍在原窗口，也不能据此判定正式限频缺陷。最小建议是先在测试适配器记录逐次脱敏桶计数、数据库时钟、窗尾余量及实际错误码，客户端控时测试覆盖慢探针跨窗，再由复核方决定如何缩短窗内执行路径；不更改生产阈值、重试或清空桶。本轮未改执行工具。

### 7.3 CP-43 / CP-44 实测范围

- **CP-43 转储**：两台 JVM 回执均为 `jvmHeapDumpDisabled=true`。Nginx master 和两 worker、Python Uvicorn 的 core 软/硬上限均 `unlimited`，`Dumpable=UNAVAILABLE`；宿主 `core_pattern` 管道指向 Apport，服务 active，`suid_dumpable=2`；两个转储目录在观察点均为 0 条目。Windows 只读观测：一个 pagefile，分配 12,800 MiB、当时使用 78 MiB；WER LocalDumps 存在，12 个应用项，未识别顶层 DumpType。零观察条目不等于无转储风险；目标环境仍需评估和硬化。
- **CP-43 存储**：两次正式 Python 审计均 `docker diff=0`、`/tmp=0`、敏感日志命中 0。早停走清场路径，回执无 `STAGE_STORAGE`；本轮没有可用的 Linux Nginx `inotify`、运行期可写层增量或 Java Servlet spills 最终采样，不将资源已清空当作不落盘证明。超时、两类取消、浏览器保留与备份/密钥 SOP 未验证。
- **CP-44-1**：正式容器受控停启，SSH 隧道 PID 前后相同；停机期间 3 次面部路径 `503`，密码登录、当前会话、允许的 RBAC、本人状态、幂等撤销、登出通过，越权审批返回 `403`，登出后旧 JWT 探针被拒；恢复四探针 `[401,404,200,200]`，正式模型恢复无脸 `422`。本人撤销对象原为 `NOT_ENROLLED`，没有有效模板撤销的新增证据。**44-2 / 44-3：NOT_RUN**。恢复标记已回到 `RECONCILED`，没有遗留待确认写入；不把这一结果当成 44-3 的已受理取消恢复证据。

### 7.4 清场复核

| 项目 | 实测结果 |
| --- | --- |
| 1. Azure 正式容器 | 独立只读复核：`Exited (0)`、PID 0、重启 0、8870 无监听。5/5 固定资产大小/权限/SHA-256 一致；`docker diff=0`，运行期 `/tmp=0` 和脱敏日志 0 命中见两次正式审计，停机后复扫日志格式仍 0 命中。 |
| 2. Azure 隔离资源 | 回执 `cleanupErrors=[]`，`foreignAfter==foreignBefore`（容器、网络、卷、镜像、监听摘要逐项一致）；独立复测 R08 标签容器、网络、卷、UDS 运行目录均 0，18443 释放、Swap 0；未关停或改配 VM。 |
| 3. 本机进程与端口 | 收尾后 13 个已观察的归属 PID 均不存在；八个指定端口加动态 3336/4910/9816 均零监听。两 JVM、SSH 隧道及隔离 MySQL 已退出；合成替身未启动。 |
| 4. 数据库与恢复 | 原 D2 摘要不变；R08 当轮夹具按归属清场，`ACTIVE=0`，停库前会话与 InnoDB 事务均 0；未清理限频表。两份业务恢复标记 `RECONCILED`，阶段 A 标记 `COMPLETED`。 |
| 5. 证书与仓外回执 | 活动锁与 scratch（含仓外临时证书工作目录）均已释放；原始回执完整保留，字节数、散列及脱敏扫描见 §7.1。 |
| 6. Git 与保护路径 | 归档前保护路径和暂存区无差异；既有本地保留项仍在。本轮只追加本节，八条受保护远端分支不在写入范围；发布后另行核对远端引用。 |

待小 g 独立核查 A-W3 首个失败、限频窗口假设与测试工具最小调整；不在本次未通过回执基础上放行 CP/Gate，也不自动补跑。

---

## 8. R08-B2.2 修复、恢复与最终实机验收（2026-12-10）

### 8.1 执行版本与原始回执索引

分支 `personal/walker/face-auth/r08-b-security-closure`。保留 §7 首轮失败记录及归档提交 `5befb731cd80bf639cd17a69ed9e0a8e8e6120c4`。`9e6d98ed5fe5ab8606228fe73528c5a7f9de7c01` 将同组 6 个挑战预签发，并把逐次 SSH/库核验移至窗外批量逐条验证；窗内仍逐次执行持久恢复和所有权检查，记录 MySQL 时间、USER/IP 桶次数、剩余窗口和实际状态。已用慢客户端离线探针验证跨窗能被识别。最终实机冻结执行 SHA：`f0360ff0dfff02223d49963d138cdf17e3e69cb1`。该提交修正测试适配器与编排层：`429 RATE_LIMITED` 正文仅允许 `errorCode` 和 `retryAfterSeconds`，秒数为正整数且与 `Retry-After` 一致；其他被测失败指纹仍不允许该额外字段。两层校验都在确认操作结果前或进入计数前执行。生产限频、阈值、模型、迁移、冻结模板和恢复状态机均未改动。

| 证据 | 仓外原始回执文件名 | 字节 | SHA-256 |
| --- | --- | ---: | --- |
| 首轮失败，见 §7 | `r08b2-aae74ce2c2536928.json` | 109,929 | `fdea2614a7530c6bdf781f3b1c7dd06631574ece57765926f9a39c98a4e5e1fe` |
| 第一次自主复验失败：测试层误拒合法 429 正文 | `r08b2-8ca7264329bf9075.json` | 113,430 | `3e75dcdf548f939d59f1f3ae7c0bc921aef4278da4e1218e2020ef69e1df43bd` |
| 停机恢复只读取证 | `r08b2-recovery-8ca7264329bf9075-readonly.json` | 1,310 | `f2a2cf7d8ecc8cc236b663f82c15ff192d2f96da65e0f52422cdc385d62a9dae` |
| 停机恢复与清场结果 | `r08b2-recovery-8ca7264329bf9075-outcome-2.json` | 1,923 | `b8e6ba248b990c1190dc6fd491986c19e864efe8161d64cb4293d2baee3a6a47` |
| 第二次自主复验：最终 PASS | `r08b2-445eb3a0fefe6909.json` | 279,218 | `3672cd8f6976494b78f360caaae4e4d2d083148080061170dabb587f8795bd3f` |

第一次自主复验到达 A-W3：第六次请求前数据库桶 5 次、剩 38,256 ms，实际返回 `429 RATE_LIMITED`，测试层因旧字段白名单在绑定 trace 前报 `R08B2_DEFERRED_RESPONSE_SHAPE`，保留 `UNKNOWN`、夹具与锁。只读恢复初查的时间上下界校验未通过，未改恢复标记（`r08b2-recovery-8ca7264329bf9075-outcome.json`，SHA-256 `dd84148fb7244a4890cf54cc1023bed9b899c1db373bb7adb654585453d9d4e3`）；改用同一回执中的首个请求前和第六个请求前两个数据库时间重新关联。获批恢复后，确认两个旧 JVM、代理与旧运行器已退场，0 会话、0 InnoDB 事务；按同轮边界精确匹配 10 条挑战，前 9 条已消费，目标第 10 条仍 `ISSUED`，请求时有效；唯一原有 REVOKED 合成模板载荷为空、版本未变，`ACTIVE=0`，撤销水位仍 `READY / 1796880388000`，D2 历史库摘要不变。通过既有双节点停机分支收口为 `RECONCILED`，未补造 trace 或签名。再按所有权守卫清除同轮夹具并回收活动锁；限频表聚合保持 46 行 / 85 次尝试 / 1 条锁记录，八个指定端口均释放。上述失败及恢复回执均为独立文件，未覆盖或删除。

最终运行 UTC `2026-12-10T13:42:21.114Z` → `2026-12-10T14:38:08.760Z`。唯一入口 `node scripts/ops/verify-r08b-security-closure.mjs --run-r08-b2` 退出 0；`result=PASS`、`evidenceLevel=E2`、`recoveryStatus=RECONCILED`、`cleanupErrors=[]`，无 `failureCode`；两项授权环境变量均在 `finally` 中清除。离线 R08-B 43/43、R08-A 17/17、R07-A3 19/19，三者均退出 0、0 失败、0 跳过；默认入口退出 0，`E0 / NOT_RUN / blockers=[]`，修改的四份 Node 文件语法检查均通过。

### 8.2 最终 14 阶段结果

| 阶段 | 结果 | 实测摘要 |
| --- | --- | --- |
| A-Pre | PASS | 隔离 MySQL、冻结正式模型、双 JVM 实例证明和 SSH/UDS 边界准入。 |
| A-W1 | PASS | 12 次签发、12 次 `422 NO_FACE`；6 个未过期的已消费挑战均拒绝再次使用（`409`）。 |
| A-W2 | PASS | 10 次签发；7 次 `422`（含恢复后 1 次），停机期 3 次 `503`；密码与权限路径对照通过。 |
| A-W3 | PASS | 两组各 5 次 `422` 后第六次 `429`；两挑战保持 `ISSUED`；第三组返回 `422`，共享 IP 未触限。 |
| A-W4 | PASS | 自然解封后 2 次签发与 `422`，未清限频表。 |
| S2 | PASS | 两节点同步关闭；5 条面部路径均 `503`，密码回退与登出正常，登录桶和推理增量均 0。 |
| B-Pre | PASS | 隔离合成推理、6 次登记和 1 次撤销；完成 8 组状态准备。 |
| B-W0 | PASS | 8 组预热：1 次成功、7 次 `401`；成功后登出并核实旧令牌被拒。预热单列。 |
| B-W1 | PASS | 16 对测量：2 次成功、14 次 `401`。 |
| B-W2 | PASS | 16 对测量：2 次成功、14 次 `401`。 |
| B-W3 | PASS | 16 对测量：2 次成功、14 次 `401`。 |
| B-W4 | PASS | 16 对测量：2 次成功、14 次 `401`。 |
| B-W5 | PASS | 16 对测量：2 次成功、14 次 `401`。 |
| B-W6 | PASS | 慢推理 `503`；未上传完与已受理取消分别观测，后者充分证明后收口。 |

### 8.3 CP-33：正式模型与合成语义双轨

**33-A 正式模型。** 正式测量为 6 组 × 3 次（A-W1、A-W2，方向 8 左 / 10 右），均返回 `422 NO_FACE` 且挑战已消费；另有 6 次仍有效的已消费挑战重放拒绝、3 次停机 `503`、2 次 USER `429`，以及 A-W4 两次自然解封对照。面部登录失败审计 `FACE_LOGIN_FAILED` 38 条，用户字段均为空，敏感字段 0；另记服务错误 3 条。USER 归因见下表；冷却头与正文均为 60 秒。

| 第六次的组 | 自然窗口剩余 ms（前 → 后） | USER 次数与锁 | IP 次数与锁 | 响应 / 冷却 / 挑战 |
| --- | ---: | --- | --- | --- |
| `UNKNOWN` | 38144 → 33515 | 5 → 5，锁定 | 未锁定，5 → 5 | `429 RATE_LIMITED` / 60 s / `ISSUED` |
| `NOT_ENROLLED` | 37709 → 33123 | 5 → 5，锁定 | 未锁定，5 → 5 | `429 RATE_LIMITED` / 60 s / `ISSUED` |

**33-B 合成语义。** 正向 `ACTIVE_MATCH` 正式 10 次均成功，7 个拒绝组各 10 次均为 `401 FACE_AUTH_FAILED`、挑战已消费且无令牌；失败正文仅含 `errorCode`。8 组预热与正式样本分开，预热拒绝 7 次；失败审计 77/77 用户字段为空，敏感字段 0。正式样本随机方向 36 左 / 44 右，预热 4 左 / 4 右；正向含预热共 11 次登出、11 次旧 JWT 拒绝。统计完整、异常样本 0。

客户端端到端、Nginx 请求总时长与上游时长来自同一请求的记录，单元格为 **n/min/P50/P95/max**（ms，nearest-rank）。

| 正式模型组 | 端点 | 客户端 | Nginx 请求 | Nginx 上游 |
| --- | --- | --- | --- | --- |
| `UNKNOWN` | FAPI-06 | 3/513/539/633/633 | 3/374/404/480/480 | 3/176/182/238/238 |
| `UNKNOWN` | FAPI-07 | 3/617/747/951/951 | 3/470/605/802/802 | 3/362/362/567/567 |
| `NOT_ENROLLED` | FAPI-06 | 3/372/503/557/557 | 3/232/378/385/385 | 3/95/190/191/191 |
| `NOT_ENROLLED` | FAPI-07 | 3/523/747/924/924 | 3/392/601/779/779 | 3/279/358/542/542 |
| `REVOKED` | FAPI-06 | 3/374/379/701/701 | 3/237/241/552/552 | 3/99/100/110/110 |
| `REVOKED` | FAPI-07 | 3/836/869/927/927 | 3/622/734/765/765 | 3/369/495/519/519 |
| `USER_DISABLED` | FAPI-06 | 3/349/353/364/364 | 3/202/212/225/225 | 3/95/98/121/121 |
| `USER_DISABLED` | FAPI-07 | 3/769/790/853/853 | 3/606/623/648/648 | 3/363/378/412/412 |
| `ROLE_DISABLED` | FAPI-06 | 3/349/387/393/393 | 3/217/224/250/250 | 3/96/99/107/107 |
| `ROLE_DISABLED` | FAPI-07 | 3/737/740/785/785 | 3/599/604/627/627 | 3/359/362/381/381 |
| `SYSTEM_ADMIN` | FAPI-06 | 3/343/422/1119/1119 | 3/198/250/970/970 | 3/97/114/175/175 |
| `SYSTEM_ADMIN` | FAPI-07 | 3/779/780/889/889 | 3/556/644/750/750 | 3/378/448/504/504 |

| 合成语义组 | 端点 | 客户端 | Nginx 请求 | Nginx 上游 |
| --- | --- | --- | --- | --- |
| `ACTIVE_MATCH` | FAPI-06 | 10/312/324/362/362 | 10/190/197/266/266 | 10/89/93/113/113 |
| `ACTIVE_MATCH` | FAPI-07 | 10/330/365/482/482 | 10/204/238/348/348 | 10/105/114/189/189 |
| `ACTIVE_NONMATCH` | FAPI-06 | 10/384/462/517/517 | 10/270/347/387/387 | 10/162/167/176/176 |
| `ACTIVE_NONMATCH` | FAPI-07 | 10/389/463/531/531 | 10/278/339/404/404 | 10/171/178/196/196 |
| `UNKNOWN` | FAPI-06 | 10/312/334/722/722 | 10/182/218/606/606 | 10/89/93/189/189 |
| `UNKNOWN` | FAPI-07 | 10/341/430/512/512 | 10/220/302/379/379 | 10/106/116/181/181 |
| `NOT_ENROLLED` | FAPI-06 | 10/315/323/551/551 | 10/191/194/391/391 | 10/93/95/173/173 |
| `NOT_ENROLLED` | FAPI-07 | 10/338/392/704/704 | 10/217/267/502/502 | 10/99/109/272/272 |
| `REVOKED` | FAPI-06 | 10/325/345/775/775 | 10/198/219/652/652 | 10/87/96/169/169 |
| `REVOKED` | FAPI-07 | 10/334/413/489/489 | 10/221/288/328/328 | 10/98/108/184/184 |
| `DISABLED_USER` | FAPI-06 | 10/311/340/469/469 | 10/184/214/353/353 | 10/89/97/163/163 |
| `DISABLED_USER` | FAPI-07 | 10/334/421/563/563 | 10/212/286/419/419 | 10/98/108/190/190 |
| `DISABLED_ROLE` | FAPI-06 | 10/308/316/378/378 | 10/182/187/247/247 | 10/86/92/109/109 |
| `DISABLED_ROLE` | FAPI-07 | 10/318/343/587/587 | 10/202/225/385/385 | 10/102/105/184/184 |
| `SYSTEM_ADMIN_LEGACY_ACTIVE` | FAPI-06 | 10/306/319/500/500 | 10/180/195/377/377 | 10/87/92/165/165 |
| `SYSTEM_ADMIN_LEGACY_ACTIVE` | FAPI-07 | 10/341/346/466/466 | 10/210/225/344/344 | 10/97/106/177/177 |

七拒绝组之间的最大 P50 差 / P95 跨度（ms）；正向单列于上表，各组对正向的差值在原始回执 `statistics.tracks.33-B.rejectionComparisons`。

| 端点 | 客户端 | Nginx 请求 | Nginx 上游 |
| --- | ---: | ---: | ---: |
| FAPI-06 | 146 / 397 | 160 / 405 | 75 / 80 |
| FAPI-07 | 120 / 238 | 114 / 174 | 73 / 95 |

Java 签名计时来自各节点对私有推理请求的生命周期聚合，含热身、准备和故障等事件；不覆盖 FAPI-06，也不具备逐请求分组或最小值。B 两个超时来自故障阶段，未混入 80 对正式统计。此处为隔离环境描述性观测，不为 P50 或 P95 设置通过阈值，不宣称消除所有时序侧信道。

| 轨 | 节点 | 总样本 | 丢弃 | 超时 | P50 / P95 / max（ms） | 推理调用构成 |
| --- | --- | ---: | ---: | ---: | --- | --- |
| 33-A | A | 21 | 0 | 0 | 181 / 309 / 314 | ENROLL 0 / LOGIN 21 |
| 33-A | B | 14 | 0 | 0 | 186 / 343 / 343 | ENROLL 0 / LOGIN 14 |
| 33-B | A | 26 | 0 | 1 | 5 / 28 / 5007 | ENROLL 3 / LOGIN 23 |
| 33-B | B | 70 | 0 | 1 | 5 / 7 / 5012 | ENROLL 3 / LOGIN 67 |

### 8.4 CP-43 / CP-44：后端观察范围

- **CP-43：** A / S2 / B 三条线分别核查，Nginx `inotify=0`、最终临时文件 0、运行期可写层增量 0、Java Servlet spills 0，Linux Swap 0，错误日志脱敏通过。正式 Python 两次运行期审计均 `docker diff=0`、`/tmp=0`、敏感日志命中 0。双节点各阶段均 `jvmHeapDumpDisabled=true`。Nginx master、两个 worker、Python Uvicorn 的 core 软硬限额仍为 `unlimited`，`Dumpable=UNAVAILABLE`；宿主 `core_pattern` 管道到 active 的 Apport，`suid_dumpable=2`，两个检查目录采样时均为 0 条目。Windows 有 1 个 pagefile（12,800 MiB 分配、采样时使用 95 MiB），WER LocalDumps 存在、12 个应用项、无可确认的顶层 DumpType。零观察文件不等于没有转储风险：宿主与目标环境仍需硬化；前端本地留存、生产备份及密钥处置这次未验证。
- **44-1：** 停止正式容器但不重启推理 SSH 隧道；同一 PID 下 3 次面部推理 `503`，密码登录、本人状态、权限对照、撤销接口及登出可用，旧 JWT 拒绝；重启容器后四探针 `[401,404,200,200]`、正式线恢复 `422 NO_FACE`。该撤销检查为无模板夹具的幂等路径。
- **44-2：** 双 JVM 同步关闭且状态接口报告不可用；5 条预期面部路径 `503`，登录相关四类桶和数据表汇总前后一致，推理增量 0。密码、本人状态、撤销接口、登出和旧令牌拒绝保持正常。
- **44-3：** 受控慢推理返回 `503`，有限等待后挑战仍 `CONSUMED`、签名恢复 `RECONCILED`。未传完取消由 Nginx 记录 `400`，挑战保持 `ISSUED`，推理/业务写入增量和 spills/inotify 均 0。已受理取消的挑战 `CONSUMED`、模板不变；独占日志差量唯一单节点 POST、对应节点签名 `FINISHED`、对端签名 `UNKNOWN` 及只读库事实一致，经 `PROXIED_DUAL` 收口 `RECONCILED`，未将断开连接视为事务回滚。正式前端异常提示和两人联合演练不在本次范围。

### 8.5 六项清场复核

| 项目 | 实测结果 |
| --- | --- |
| 1. Azure 正式容器 | 独立复查 `Exited (0)`、重启 0、PID 0，8870 无监听；5 份资产前后大小、权限、SHA-256 逐项吻合，`docker diff=0`。两次运行期 `/tmp=0`；停机后复扫日志敏感模式 0。 |
| 2. Azure 隔离资源 | 三条线分别清理 Nginx、观察器、网络、卷和工作目录内 UDS，三份回执均 `foreignAfter==foreignBefore`。独立复查本轮标签容器、网络、卷、目录均 0，18443 释放，Swap 0 B，未修改 VM。 |
| 3. 本机进程与端口 | 双 JVM（逐阶段）、合成替身、SSH 隧道及 MySQL 均退出；77 个已观察的归属 PID 均不存在，八个指定端口及 10 个动态端口均零监听。 |
| 4. 数据库与恢复 | `face_d2_app` 历史摘要前后不变；R08 当轮夹具清场 `ACTIVE=0`，停库前 0 会话和 0 事务，未清限频表；两个业务恢复标记 `RECONCILED`，阶段 A `COMPLETED`。 |
| 5. 证书与回执 | 活动锁与 scratch（含临时证书工作目录）均已释放；原始成功、失败和恢复回执保留于仓外，SHA-256 见 §8.1。最终回执 0 敏感模式命中，工具哨兵检查通过。 |
| 6. Git 与保护路径 | 归档前暂存区空，仅有三项既有本地保留；生产、模型、冻结模板、迁移、契约和恢复状态机零差异。八条受保护远端分支不在任何写入 refspec 内，须在精确发布前后均核对。 |

以上是专用隔离部署的 E2 后端证据，提交小 g 独立复核。正式 CP 保持 **15/28 PASS**，Gate 状态不变。

## 9. 小 g 最终裁定、流程偏差记录与分支冻结（2026-12-10）

### 9.1 正式裁定

小 g 正式裁定 **R08-B2.2 E2 PASS，R08-B 结项冻结**。实机 14 阶段（含故障、状态恢复与清场）已通过。**CP-33 由 BLOCKED 转为 PASS**；**CP-43 维持 IN_PROGRESS**；**CP-44 后端故障专项结项，正式 CP-44 维持 IN_PROGRESS**。下表是本节生效后的正式状态，§7–§8 中的状态保留为当时记录。

| 维度 | 正式状态 |
| --- | --- |
| 正式通过数 | **16 / 28 PASS（57.1%）** |
| PASS（16） | CP-00 / 01 / 02 / 03 / 10 / 13 / 20 / 21 / 22 / 23 / 24 / 30 / 31 / 33 / 34 / 42 |
| IN_PROGRESS（3） | CP-40 / 43 / 44 |
| BLOCKED（4） | CP-04 / 11 / 12 / 32 |
| NOT_STARTED（5） | CP-41 / 50 / 51 / 52 / 53 |
| Gate | G2 PASS；G0 / G1 / G3 BLOCKED；G4 / G5 NOT_STARTED |
| 个人 MVP 后端 | 8 / 8 PASS，维持不变 |

### 9.2 裁定依据与剩余边界

- **CP-33**：依据 [R06 竞态、时序与故障隔离](r06-cp33-cp34-evidence.md)、[P1 独立 MySQL 8.4](p1-mysql84-e2-evidence.md)、[R08-A 双实例实库验证](r08-a-dual-instance-evidence.md)与本文件 §8 的 R08-B 双轨证据组合通过。33-A 用正式模型验证无脸拒绝、重放、故障、限频与恢复；33-B 用合成替身验证登录正向对照与七组后置拒绝。正式模型成功识别性能不在本次通过范围。Java 计时仅为实例生命周期内的私有推理聚合，无逐账号 Java 时序数据；描述性时序结果不证明已消除所有侧信道。
- **CP-43**：保留 Nginx 和推理进程的 core dump 风险、宿主管道式转储与 active 的 Apport、`suid_dumpable=2`、Windows 开发机 pagefile / WER 风险。正式模型成功生成向量时的持久化边界、浏览器端留存与目标部署的转储、备份及密钥运维边界仍待验证。采样时转储目录为空不等于不会产生转储。
- **CP-44**：不重复已通过的后端故障专项。正式前端异常提示与恢复行为、两人联合演练及团队部署协调仍待完成。

### 9.3 原始回执索引

§7–§8 保留首次失败、恢复过程及最终成功的原记录和结论。以下文件均保存在仓外 `D:\tmp\yixun-r08-b2\`，本提交不包含原始回执。归档时逐个重算字节数和 SHA-256，与先前记录一致。

| 阶段 | 文件名 | 字节 | SHA-256 |
| --- | --- | ---: | --- |
| §7 首轮实机失败 | `r08b2-aae74ce2c2536928.json` | 109,929 | `fdea2614a7530c6bdf781f3b1c7dd06631574ece57765926f9a39c98a4e5e1fe` |
| §8 第一次自主复验，429 响应断言失败 | `r08b2-8ca7264329bf9075.json` | 113,430 | `3e75dcdf548f939d59f1f3ae7c0bc921aef4278da4e1218e2020ef69e1df43bd` |
| §8 恢复初查未通过，未改标记 | `r08b2-recovery-8ca7264329bf9075-outcome.json` | 370 | `dd84148fb7244a4890cf54cc1023bed9b899c1db373bb7adb654585453d9d4e3` |
| §8 停机后只读取证 | `r08b2-recovery-8ca7264329bf9075-readonly.json` | 1,310 | `f2a2cf7d8ecc8cc236b663f82c15ff192d2f96da65e0f52422cdc385d62a9dae` |
| §8 恢复收口与清场 | `r08b2-recovery-8ca7264329bf9075-outcome-2.json` | 1,923 | `b8e6ba248b990c1190dc6fd491986c19e864efe8161d64cb4293d2baee3a6a47` |
| §8 最终 E2 PASS | `r08b2-445eb3a0fefe6909.json` | 279,218 | `3672cd8f6976494b78f360caaae4e4d2d083148080061170dabb587f8795bd3f` |

### 9.4 授权经过与流程偏差

- **2026-12-10 21:06（北京时间）**：据本次裁定提供的授权记录，walker 口头／聊天授权 Codex 在测试层自主调试并推进 R08-B2.2 实机闭环及推送，云端 Gem 据此下发施工单。
- **2026-12-10 21:34（北京时间）**：第一次自主复验中，测试断言未接受合法 429 的 `retryAfterSeconds` 字段，请求恢复状态停在 `UNKNOWN`。walker 转报，云端 Gem 随后裁定允许按既有 SOP 通过双节点停机与隔离库只读取证恢复，并修正 429 断言。该裁定不等同于小 g 对修订提交的远端预复核。
- **流程偏差**：提交 `9e6d98ed5fe5ab8606228fe73528c5a7f9de7c01` 和 `f0360ff0dfff02223d49963d138cdf17e3e69cb1` 在各自实机执行前未履行小 g 远端预复核，偏离 R08-B2.2 §6「未经复核的新提交不得继续实机执行」的要求。小 g 最终给出的技术证据 PASS 不追溯构成历史授权。后续即使已有 walker 施工授权，也须先完成小 g 对拟执行 SHA 的远端预复核并记录确认，再在该冻结提交上执行；未获确认不得继续实机。

### 9.5 分支冻结

本节追加于 `478a8b2d0b2241825c881a7c082aff8fb0b77356` 之后。载有本节的提交即 `R08B_FINAL_SHA`；精确推送到 `personal/walker/face-auth/r08-b-security-closure` 并复核远端后，该分支冻结，不再写入。R08-C 从该 SHA 派生，独立提交纯离线设计，不修改本分支。
