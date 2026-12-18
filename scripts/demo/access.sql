-- Only the in-memory presentation database gets this grant.
INSERT INTO sys_permission (permission_id,permission_code,permission_name,module_name,permission_type,status)
SELECT 97001,'statistics:view','查看工作台统计','STATISTICS','API','ENABLED'
WHERE NOT EXISTS (SELECT 1 FROM sys_permission WHERE permission_code='statistics:view');

INSERT INTO sys_role_permission (role_id,permission_id)
SELECT r.role_id,p.permission_id FROM sys_role r CROSS JOIN sys_permission p
WHERE r.role_code='SYSTEM_ADMIN' AND p.permission_code='statistics:view'
AND NOT EXISTS (SELECT 1 FROM sys_role_permission rp
                WHERE rp.role_id=r.role_id AND rp.permission_id=p.permission_id);
