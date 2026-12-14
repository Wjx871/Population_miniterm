# Backend V1 API 总索引

业务响应使用 `ApiResponse<T>`；除登录、健康检查和标注为公开的路由外均需 Bearer JWT。以下为模块入口，细节以关联文档和 Controller 为准。

| 模块 | 正式入口 | 详细文档 |
|---|---|---|
| 认证 | `/api/auth/login`,`/me`,`/logout` | [auth-rbac-api.md](auth-rbac-api.md) |
| 人脸认证（公共契约 v1.0，采集与推理默认关闭） | 本人 `/api/me/face/*`；公开 POST `/api/auth/face/challenge` 签发一次性挑战，`/api/auth/face/login` 执行 1:1 验证并复用原会话。功能关闭时公开两路均返回 503 | [face-auth-api.md](face-auth-api.md) |
| 用户、角色、权限 | 当前用户信息及初始化 RBAC；V1 无在线管理 CRUD | [auth-rbac-api.md](auth-rbac-api.md) |
| 人口 | `/api/persons` | [household-master-data-api.md](household-master-data-api.md) |
| 家庭户、成员、户主 | `/api/households` | [household-master-data-api.md](household-master-data-api.md) |
| 户籍、迁移、归档 | `/api/migrations`,`/api/residence-archives`；迁移草稿取消走 `DELETE /api/applications/{id}`（同事务释放 `CANCELLED` 迁入批次，原批次号保留；已完成批次不可复用；批次冲突 409） | [household-migration-api.md](household-migration-api.md) |
| 注销 | `/api/cancellations`,`/api/household-archives` | [cancellation-management-api.md](cancellation-management-api.md) |
| 流动人口、居住证 | `/api/floating-registrations`,`/api/residence-permits` | [floating-residence-permit-api.md](floating-residence-permit-api.md) |
| 行政区划 | `/api/admin-regions` | [admin-region-api.md](admin-region-api.md) |
| 数据字典 | `/api/dictionaries` | [data-dictionary-api.md](data-dictionary-api.md) |
| 通用证件 | `/api/certificates`,`/api/persons/{id}/certificates` | [certificate-api.md](certificate-api.md) |
| 重点人口 | `/api/key-populations`,`/api/persons/{id}/key-populations` | [key-population-api.md](key-population-api.md) |
| 申请、材料、审批 | `/api/applications`,`/api/materials`,`/api/approvals` | [business-application-approval-api.md](business-application-approval-api.md) |
| 政策办理知识助手（含 S4-C Python 内部契约适配与本地降级，默认关闭远程适配） | `POST /api/assistant/policy/query`,`GET /api/assistant/policy/suggestions`,`POST /api/assistant/policy/check-materials` | [s4c-policy-python-adapter.md](../course/s4/s4c-policy-python-adapter.md) |
| 导出 | `/api/exports` | [export-audit-api.md](export-audit-api.md) |
| 综合查询 | `/api/query/persons`,`/households`,`/migration-history` | [query-statistics-api.md](query-statistics-api.md) |
| 统计 | `/api/statistics` | [query-statistics-api.md](query-statistics-api.md) |
| S2 远程统计派生摘要（默认关闭） | `GET /api/s2/statistics/aggregate` | [s2-statistics-api.md](s2-statistics-api.md) |
| S3 AI 材料暂存、异步预审与 S4 实体解析/显式确认（默认关闭） | `/api/ai/materials`,`/api/ai/tasks`,`/api/ai/tasks/{taskId}/resolution-preview`,`/api/ai/tasks/{taskId}/confirm` | [ai-precheck-api.md](ai-precheck-api.md) |
| 操作与登录日志 | `/api/logs` | [log-api.md](log-api.md) |
| 健康检查 | `/api/health` | [backend-v1-deployment.md](../deployment/backend-v1-deployment.md) |

`/api/residents` 已在 Phase 08 删除，只能作为历史迁移说明出现，不得作为正式入口使用。
