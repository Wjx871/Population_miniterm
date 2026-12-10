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

### 5.1 既有工具复用能力矩阵与最小测试层改动评估（严禁扩大为新平台）

对仓库既有 `src/test/` 与 `scripts/ops/` 逐项代码核对结论：**既有工具可直接复用约 80% 隔离基础设施（SSH 身份、MySQL 8.4 守卫与凭据、Linux Nginx 固定 digest 容器与 `inotify` 监控、TLS 证书与恢复闸门、Servlet 零落盘监视），但存在 4 处精确测试层缺口（`T1–T4`），当前无法不改代码直接完成全部 R08-B2 实机补验**。本轮 R08-B1.1 仅作如实提出与范围界定，**暂未实施代码改动**，仅在 walker 授权进入 R08-B2 前按最小白名单实施并离线单测冻结：

| 既有资产 | 能否直接复用 | 精确缺口与最小测试层改动提案（仅限 `src/test/` 与 `scripts/ops/`，零生产改动） |
| --- | --- | --- |
| `scripts/windows/get-walker-azure-ssh.ps1`、`scripts/ops/r07a/{real-runtime,linux-ssh-harness}.mjs`、`scripts/ops/r08a/{r08-mysql,r08-config,dual-recovery}.mjs`、`R07aBusinessHarnessControl.java`、`FaceP1MySql84TestDb.java`、`config/nginx/face-auth-https-linux-isolated.conf.template` | **直接复用（零改动）** | 覆盖 Tailscale 严格 Ed25519 SSH、仓外临时 CA/严格 TLS 客户端、MySQL `face_d2_app_r08` 隔离守卫与 `face_d2_app` 不变性校验、8 字段 Nginx 日志校验、持久化 `UNKNOWN → RECONCILED` 恢复闸门与 Java `0B` Servlet 落盘监控。 |
| `src/test/.../IsolatedMySqlBusinessHarnessMain.java` | **需最小改动（`T1`）** | 现有实现 L441 硬编码 `face.auth.enabled=true`、L500 强制断言 `availability.available()==true` 且 L118 无条件探测上游推理，无法承载 `44-2` 功能关闭态。<br>**最小改动**：仅新增可选布尔配置字段 `faceAuthEnabled`（默认 `true`，保持既有行为不变）；当 `false` 时注入 `face.auth.enabled=false`、`verifyRuntime` 反向断言 `!availability.available()`、跳过上游推理连通探针并将 `faceAuthEnabled` 纳入 `configDigest`；同时在 `READY` 回执增加只读 `jvmHeapDumpDisabled` 布尔字段（校验 `ManagementFactory.getRuntimeMXBean().getInputArguments()` 含 `-XX:-HeapDumpOnOutOfMemoryError`）。 |
| `scripts/ops/r07a/real-azure.mjs` | **需最小改动（`T2`）** | 现有 `initAzure` 仅返回 `{ inferenceToken, tunnel }`，未暴露运行中受控 `docker stop` / `docker start` 接口（`44-1` 需在保持隧道畅通下停/启同一容器并维持 `started` 身份校验），也未采集 Python 容器进程实际 `/proc/<pid>/limits`。<br>**最小改动**：在 `initAzure` 返回对象中增加受控 `stopContainer()`、`restartContainer()`（复验同一容器 ID 与端口 8870 归属）与只读 `readDumpLimits()`，不改任何安全/资产/清场不变量。 |
| `scripts/ops/r08a/r08-remote-agent.py` | **需最小改动（`T3`）** | 现有 `preflight()`/`runtime()` 未采集宿主 `core_pattern` / coredump 服务及 Nginx 容器实际运行进程的有效 `/proc/<pid>/limits`、`Dumpable`。<br>**最小改动**：增加只读 `dump_audit` 动作（零写盘、零改配置），采集宿主转储配置与 Nginx 容器当前全部运行 PID 的有效 `Max core file size` 与 `Dumpable`。 |
| `scripts/ops/r08a/r08-stage-b.mjs` | **不可直接改写（需薄编排 `T4`）** | `r08-stage-b.mjs` 硬编码 R08-A 分支与固定阶段 B 剧本，为保护已冻结的 R08-A 验收脚本不被破坏，**不得覆写 `r08-stage-b.mjs`**。<br>**最小改动**：新增 1 份只服务 R08-B2 的薄编排脚本（如 `scripts/ops/verify-r08b-security-closure.mjs`，复用上述全部模块），内置极简本地回环合成 PASS/慢响应 HTTP 替身（仅实现 `/internal/v1/{health,ready,analyze}`，确定性向量 A/B 与可配延迟）及 §2.4 自然窗口调度器；强制门禁 `R08_B2_AUTHORIZED=1` + 冻结 SHA + 干净检出，默认离线仅输出 `NOT_RUN`。绝不新建前端/UI/框架或重复恢复状态机。 |

> **R08-B2.1 离线落地更新（优先于 §5.2 的实机步骤）**：R08-B2.2 保持 **`NOT_RUN / PENDING_WALKER_AUTHORIZATION`**，仅产生 E0/E1。现有冻结单路模板使用 `/run/r07a3`，R08 远端 `start` 只承认固定摘要的双路 UDS 模板并挂载 `/run/r08a`。经确认，本轮交付带虚拟时钟和注入接口的离线编排，冻结模板和原 R08-A 阶段 B 保持原样；不臆造单路实机适配。即使五重门禁通过，`--run-r08-b2` 也以 `R08B2_SINGLE_UDS_TOPOLOGY_NOT_APPROVED` 停止。下列实机步骤须另审单路 UDS/恢复路由适配并获得 walker 授权后方可执行。

| 工具 | R08-B2.1 文件及证据边界 |
| --- | --- |
| T1 | `IsolatedMySqlBusinessHarnessMain.java`、`FaceR08BHarnessGuardTest.java`：开关为严格 JSON 布尔，省略等价开启并沿用历史实例摘要；关闭只跳过推理预检。`READY` 提供 `faceAuthEnabled`、`jvmHeapDumpDisabled`。B2 启动须显式传 `-XX:-HeapDumpOnOutOfMemoryError`，并核对最后生效参数及 HotSpot 实际值；旧启动方无显式禁用仍可按原流程运行，证明字段为 `false`。 |
| T2 | `scripts/ops/r07a/real-azure.mjs`、`scripts/ops/r08b/azure.test.mjs`：保留原隧道的容器停启、回执不明时按固定身份收口、只读 Python 容器转储摘要。 |
| T3 | `scripts/ops/r08a/r08-remote-agent.py`、`test_r08_remote_agent.py`：宿主和 Nginx 实效转储只读核查。`Dumpable` 缺失保留 `UNAVAILABLE`，管道式 `core_pattern` 即使配合零软硬限额仍保留风险。 |
| T4 | `scripts/ops/verify-r08b-security-closure.mjs`、`scripts/ops/r08b/{entry-guard,campaign,rate-windows,synthetic-inference,cancel-boundary,windows-dump-audit,closure.test}.mjs`：固定阶段及轮转、按桶等待、原位留存脱敏异常、回环合成替身、取消分支和只读 Windows 摘要。替身按 Java 固定协议使用 `/internal/v1/face/analyze`，仅接收本轮程序生成的 JPEG。编排适配器的阶段回执在离线由合成夹具注入，不作为真实 MySQL 或代理证据。 |

离线入口：`node scripts/ops/verify-r08b-security-closure.mjs`。实机入口保留 `node scripts/ops/verify-r08b-security-closure.mjs --run-r08-b2`，先要求 `R08_B2_AUTHORIZED=1`、`R08_B2_FROZEN_SHA` 等于当前分支的冻结 HEAD、暂存区空且工作区仅有准许的本地保留项、数据库目标固定 `127.0.0.1:13328/face_d2_app_r08`，再检查上述拓扑阻断。不会启动任何实机资源。

§2.4 与下列步骤中的 `t0 + 62s` 仅说明单桶自然窗口，不能用作全轮闸门。调度器取每个受影响桶的 `max(windowEndsAt, lockedUntil)`，再取全体最晚值并加 `2000 ms` 余量；429 按实际 `Retry-After` 和其他桶的自然到期同时收口。预热不计时，异常留痕且不补样，同轮不得通过更换限频密钥重开桶。

### 5.2 R08-B2 最小实机操作顺序（待适配与授权）

1. **步骤 0｜只读预检与有效进程转储核查（零写入）**
   - 核验本机干净冻结检出、目标 8 端口（`8080/8766/8879/10093/13308/13328/18870/18443`）零监听、`face_d2_app` 与 `face_d2_app_r08` 全部恢复标记均为 `RECONCILED` / `COMPLETED`。
   - 启动隔离 MySQL 8.4.8（`D:\tmp\yixun-d2-mysql84` / `13328`），核验 UUID `da6700e2-f388-11f1-8000-080058000005`、`log_bin=OFF`、`face_d2_app` 摘要不变、`face_d2_app_r08` 结构与 `READY` 水位正常。
   - 经严格 Tailscale Ed25519 SSH 执行 Azure 只读预检（`MemAvailable ≥ 2304 MiB`、`SwapTotal = 0 B`、Nginx digest 缓存、正式容器 `exited` 与 5 模型资产散列、`foreignBefore` 基线）及宿主 `core_pattern` / coredump 只读核查；同步只读采集本机 Windows 页面文件与 WER `LocalDumps` 边界事实。
2. **步骤 1｜子轨道 33-A + `44-1`（Azure 正式模型线 + 有效进程转储核查）**
   - 启动 `yixun-face-auth-p2-c`（`127.0.0.1:8870`）与私有 SSH 隧道（`18870 → 8870`），启动隔离 Linux Nginx `1.30.8`（方案 A 原生 UDS）与单节点隔离 Java Harness（连 `face_d2_app_r08`，显式带 `-XX:-HeapDumpOnOutOfMemoryError`，核验 `D2-HARNESS-V1` 与 `jvmHeapDumpDisabled=true`）。
   - 在运行态执行 **CP-43 有效进程转储只读核查**（采集正在运行的 Nginx master/worker PID 与 Python 容器 Uvicorn PID 的有效 `/proc/<pid>/limits` 及 `Dumpable`）。
   - 严格按 §2.4 依次执行 **A-Pre → A-W1 →（等 62s）→ A-W2（含保持隧道畅通下真实 `docker stop`/`start` `yixun-face-auth-p2-c` 与密码/状态/撤销/业务复查）→（等 62s）→ A-W3（USER `429` + 第 3 账号 IP 未耗尽反向证明）→（等 `max(Retry-After)+2s`）→ A-W4（自然恢复复查）**。
   - 采集步骤 1 的 Nginx `inotify`、容器 `runtimeWritableLayerDelta`、Servlet `spills`、Python `/tmp` & `docker diff` 及 `timing-summary`；随后正常停止 `yixun-face-auth-p2-c` 并核实 `exited` 与 8870 释放，停止步骤 1 Java 实例。
3. **步骤 2｜`44-2`（目标 Linux HTTPS 下 `FACE_AUTH_ENABLED=false`）**
   - 保持 `yixun-face-auth-p2-c` `exited` 且不启合成替身；启动 `faceAuthEnabled=false` 的隔离 Java 实例并绑定同一 Linux Nginx 方案 A UDS。
   - 按 §4.1 合同请求矩阵依次验证 `FAPI-01`（`200`, `faceServiceAvailable=false`）、`FAPI-02/03/04/06/07`（全部 `503` 且推理 `sampleCount=0`）、密码登录、`/api/auth/me`、`/api/persons`、`/api/approvals/pending`、`FAPI-05` 本人撤销与登出/旧 JWT `401`。
   - 优雅停止步骤 2 Java 实例；确认距 `t0(A-W4) >= 62s`。
4. **步骤 3｜子轨道 33-B + `44-3`（本机回环受控合成推理替身线）**
   - 启动本机独立回环端口的受控合成推理替身（严格非 `18870`），重启 `faceAuthEnabled=true` 的隔离 Java 实例指向该替身，验证 `D2-HARNESS-V1`。
   - 依次执行 **B-Pre（`r08b_b_*` 8 组正常合成闭环夹具准备）→ B-W0（预热 8 次，不计入正式统计）→（等 62s）→ B-W1～B-W5（5 窗 × 16 次均衡轮转 = 每组 `n=10`，每窗自然等待 62s）→ B-W6（`44-3a` 慢替身 `5000 ms` 读取超时 `503` + `44-3b①` 未完整上传 + `44-3b②` 已受理断开走恢复闸门 `UNKNOWN → FINISHED/库事实 → RECONCILED`）**。
   - 采集步骤 3 的 `inotify`、`runtimeWritableLayerDelta`、Servlet `spills`、脱敏描述性时序统计与 `anomalies`；清除本轮全部 `r08b_a_*` / `r08b_b_*` 合成账号与测试模板并核实 `face_d2_app_r08` 无残留 `ACTIVE` 模板。
5. **步骤 4｜全量净核、清场与归档**
   - 按 §5.4 逐项核对清场表，保留全部成功与失败脱敏回执至 `D:\tmp\yixun-r08-b2\`，整理实测结论至仓库证据文档，严禁自提 CP/Gate。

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
