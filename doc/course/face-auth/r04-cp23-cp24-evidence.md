# R04 · 私有推理 HTTP 与本人模板生命周期证据（CP-23、CP-24）

日期：2026-12-06（北京时间）。施工分支 `personal/walker/face-auth/r04`；基线 `e5e69f8ba7b250b2c28dc2f49f428d6a6e018a35`。按 walker 方案 2 继续采用公共 v0.2 与候选 V4_022。R00 契约及夹具、已验收迁移、既有认证模块和 R03 隔离 Mock 保持原范围。本轮未提交、推送、切分支或更改 Git 配置，未连接本机 MySQL84、共享 MySQL 或真实推理服务，未下载或运行模型。

| 检查点 | 已完成的 E0/E1 | 尚未完成／责任方 |
|---|---|---|
| CP-23 / F2-D：私有推理协议客户端 | **E0/E1 PASS**。Java 通过真实回环 HTTP 核验 R00 合法与非法响应、白名单及帧序、边界与错误转换；服务器替身没有模型。 | **BLOCKED**：真实资产许可、模型版本、隔离 CPU 主机和运行指标待授权；Java/Python 真实链路与内网部署待环境负责人确认。 |
| CP-24 / F2-E：本人登记、更新、撤销 | **E0/E1 PASS**。H2/MockMvc 覆盖 T1 提交后推理、T2 锁与 CAS、并发冲突、状态与撤销、成功审计失败回滚及原鉴权回归。 | **E2 BLOCKED**：待赵书亚确认 V4_022 与授权的 MySQL 8.4 隔离环境；还需实测 InnoDB 锁、主库 UTC 和并发行为。 |
| CP-01：公共 v1.0 冻结 | 仍按 v0.2 候选同步 [API 说明](../../api/face-auth-api.md)。 | **BLOCKED**：待张蕊与后端确认 v1.0。 |

**G2 未放行。** `face.auth.enabled=false`、`face.auth.service-available=false` 仍为默认值。FAPI-06/07 正常 Profile 对合法请求仍返回 503，不签发登录挑战或 JWT；`face-mock` 独立七路由仍可联调。没有开放 FAPI-04 PUT。

## 私有推理 HTTP（CP-23）

- JDK HttpClient 直接请求配置中的 HTTP(S) 源地址，固定 `POST /internal/v1/face/analyze`，连接默认 1500 ms、请求及完整响应体默认 5000 ms。应用不跟随重定向、不重试、不发送浏览器 Authorization、身份字段、用户数据、模板或客户端动作提示。动作取已消费挑战，请求 ID 由服务端生成，多帧按原顺序发送。仅网络传输自身的协议头由 JDK 管理。
- 真实配置必须在独立 JVM 启动时设 `-Djdk.httpclient.disableRetryConnect=true`，且不能启用全方法重试。否则客户端标为不可用；应用不在运行中修改进程属性。发送体只允许一次订阅，防止重复上传。回环测试检查 307、超时和收完请求后的断连没有二次请求。该 JVM 选项不是业务功能开关，默认禁用仍然有效。
- 响应最多 16 KiB，严格 UTF-8、JSON、字段和类型。独立 mapper 开启重复键及尾随内容检查；流式验证 PASS 的请求 ID、三版、下标、质量与活体门禁、时间及特征。双精度线值和转换后的 float32 均须满足单位范数区间，不自动修补；在边界处因 float32 舍入超界也拒绝。REJECT 不能含 embedding，含 null 也拒绝；只转出经过验证的视觉错误和 400/413。未知错误、401、版本错配、读体前 `srv-*` 503 和传输异常均公开为 503，内部 ID 和响应体不转出。
- 验证使用按原顺序发送的内存合成 JPEG；合同夹具直接读取仓库原件。覆盖 3 个 PASS、9 个 REJECT、缺省预解析 ID 的 2 例、18 个非法响应及 3 个裸非有限值，并补充重复键、尾随 JSON、非法 UTF-8、异常响应量、认证、截止时间、重定向、断连和数值边界。不是模型准确率、真机摄像头或网络部署证据。

## 本人生命周期（CP-24）

- 登记/更新在常规 multipart 校验与角色/配置门禁后，调用独立 T1 原子消费并提交。推理替身在调用点断言没有活动事务和绑定数据库资源；推理失败、同意变更或 T2 失败不恢复挑战。提交帧数还受签发时采样快照限制。
- T2 固定从 `sys_user FOR UPDATE` 到 `sys_role FOR SHARE`（H2 使用 `FOR UPDATE`），再锁生成列定位的有效模板。登记/更新在锁内复核账号、角色、有效会话和同意；更新 CAS 使用旧模板版本和行版本，保持 `enrolledAt` 并原子换版本。锁定用户或角色后，不声称与外部 JWT 撤销存储实现跨库原子提交；现有撤销检查是 T2 的权威会话复核。本轮没有改变全局主从路由或事务隔离级别。
- 撤销独立于推理、开关和模板主密钥，仍要求本人密码、会话、主库和独立限频密钥。支持管理员本人遗留模板，禁止代他人。T2 复核密码散列未变，清空密文/nonce/tag、递增行版本、撤回同意并写审计；重复撤销保留首次时间，原有效 JWT 不注销。
- 通过 H2 对成功审计注入约束失败，验证登记、更新、撤销事务回滚；失败审计在事务结束后独立尝试。核对 FACE_AUTH 行只含必要 ID、固定路径/方法/类别，无 IP、UA、内部错误、模板或凭证。应用日志只记录固定消息或异常类型；推理响应缓冲区与外层持有的结果数组清零。生产日志采集、数据库备份和真实代理边界仍待隔离环境验收。

## 测试环境与复现

Windows 11 x64，Oracle JDK 21.0.7（项目 Java release 17），Maven 3.9.16，Spring Boot 3.5.3。只使用 H2 `MODE=MySQL`、MockMvc、回环 Tomcat 与回环推理假 HTTP 服务。

```powershell
$tests = 'com/wjx871/population/faceauth/**/*Test,AuthRbacIntegrationTest,Phase11TokenRevocationTest,DurableAuthFilterAndWatermarkTest,TokenRevocationServiceConsistencyTest,S5A1StrictRevocationHttpIntegrationTest,ExportDataScopeAuditIntegrationTest'
mvn -o "-Djdk.httpclient.disableRetryConnect=true" "-Dpopulation.datasource.replica.enabled=false" "-Dpopulation.redis.enabled=false" "-Dtest=$tests" test
```

首轮并行联调时，生命周期 16 项及无 AI 撤销 1 项先通过；客户端暴露 Jackson 2.19 对禁自动编码探测的字节解析问题，旧状态测试也需注入推理可用性替身。修复为严格 UTF-8 Reader 与独立 parser，并重新跑整组。测试报告位于本地 `target/surefire-reports/`，日志、二进制构建产物和测试令牌未纳入交付。

最终整组 Maven 退出码 0，`BUILD SUCCESS`：**234 通过 / 0 失败 / 0 错误 / 0 跳过**。

另以 `mvn -o "-Dpopulation.datasource.replica.enabled=false" "-Dpopulation.redis.enabled=false" "-Dtest=HttpFaceInferenceClientTest" surefire:test` 验证未显式传 JVM 开关的普通测试启动：45 通过、退出码 0。夹具仅在测试 JVM 中临时配置缺失的属性并恢复；应用运行时仍须显式配置。

| 分组 | 测试类 | 通过 |
|---|---|---:|
| CP-23 | HttpFaceInferenceClientTest | 45 |
| CP-24 | FaceLifecycleIntegrationTest | 16 |
| CP-24 | FaceRevokeWithoutInferenceTest | 1 |
| R03 回归 | FaceAuthHttpIntegrationTest | 11 |
| R03 回归 | FaceChallengeTxServiceTest | 8 |
| R03 回归 | FaceTemplateCryptoServiceTest | 5 |
| R03 回归 | FaceRateLimitIntegrationTest | 5 |
| R03 回归 | FaceMultipartServletTest | 5 |
| R03 回归 | FaceMockHttpIntegrationTest | 1 |
| R03 回归 | FaceMockIsolationGuardTest | 17 |
| R03 回归 | FaceMockShellTest | 29 |
| 认证基线 | AuthRbacIntegrationTest | 19 |
| 认证基线 | Phase11TokenRevocationTest | 6 |
| 认证基线 | DurableAuthFilterAndWatermarkTest | 7 |
| 认证基线 | TokenRevocationServiceConsistencyTest | 18 |
| 认证基线 | S5A1StrictRevocationHttpIntegrationTest | 23 |
| 认证基线 | ExportDataScopeAuditIntegrationTest | 18 |

E0：`git diff --check -- src doc/api` 退出码 0；逐项核对文件白名单、应用配置只追加、未更改 10 MB multipart、无人脸副本注解、外层无事务及索引未改动。工作区在基线上的 10 个修改文件、15 个新增文件均在 R04 范围内；原有 `.gitignore`、`scripts/windows/start_all.bat` 与 `.agent-teams/` 保留。
