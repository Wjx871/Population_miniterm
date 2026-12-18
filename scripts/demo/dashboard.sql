-- 只允许在 H2 内存库中初始化，全为合成记录。日期随启动日滚动。
SELECT 1 / CASE WHEN DATABASE_PATH() IS NULL THEN 1 ELSE 0 END;

-- 12 户，每户一名户主和一名家属。另有 4 人已迁出、8 人在本地暂住。
INSERT INTO person (person_id, name, gender, id_card, birth_date, current_address, current_status_code)
SELECT x, CONCAT('样例居民', x), CASE WHEN MOD(x, 2) = CASE WHEN x BETWEEN 13 AND 18 THEN 1 ELSE 0 END THEN '女' ELSE '男' END,
       CONCAT('TEST-PERSON-', x),
       DATEADD('YEAR', -CASE WHEN x BETWEEN 19 AND 24 THEN x - 13
                             WHEN x <= 18 THEN 31 + MOD((MOD(x - 1, 12) + 1) * 7, 46) ELSE x END, CURRENT_DATE),
       CASE WHEN x <= 24 THEN CONCAT('示例社区合成户', MOD(x - 1, 12) + 1)
            WHEN x > 28 THEN CONCAT('示例公寓', x) END,
       CASE WHEN x <= 24 THEN 'REGISTERED' WHEN x <= 28 THEN 'MIGRATED_OUT' ELSE 'PENDING' END
FROM SYSTEM_RANGE(1, 36) AS s(x);

INSERT INTO household (household_id, household_no, head_person_id, address, establish_date, status, region_code)
SELECT person_id, CONCAT('TEST-HH-', person_id), person_id, current_address, CURRENT_DATE - 365, 'ACTIVE',
       CASE WHEN person_id <= 7 THEN '110101' ELSE '110105' END
FROM person WHERE person_id BETWEEN 1 AND 12;

INSERT INTO household_member (household_id, person_id, relationship, join_date, status)
SELECT MOD(x - 1, 12) + 1, x, CASE WHEN x <= 12 THEN 'HEAD' WHEN x <= 18 THEN 'SPOUSE' ELSE 'CHILD' END,
       CASE WHEN x <= 12 THEN CURRENT_DATE - 365 ELSE CURRENT_DATE - MOD(x * 3, 7) END, 'ACTIVE'
FROM SYSTEM_RANGE(1, 24) AS s(x);

INSERT INTO residence (person_id, household_id, registered_address, region_code, register_type_code, register_date, start_date)
SELECT m.person_id, h.household_id, h.address, h.region_code, 'NORMAL', m.join_date, m.join_date
FROM household_member m JOIN household h ON h.household_id = m.household_id;

-- 迁入、迁出、流动登记和居住证均关联已办结的独立申请。
INSERT INTO business_application (application_id, application_no, business_type, title, applicant_user_id,
    applicant_department_id, applicant_region_code, target_person_id, target_household_id, status, reason, submitted_at, completed_at)
SELECT x, CONCAT('TEST-APP-', x), t.kind, CONCAT(t.label, ' · 样例居民', x - t.offset_id), 2, 2, '110000',
       x - t.offset_id, CASE WHEN x <= 28 THEN MOD(x - 1, 12) + 1 END, 'COMPLETED', t.label,
       CURRENT_DATE - MOD(x * 3, 7) - t.days_ago - 1, CURRENT_DATE - MOD(x * 3, 7) - t.days_ago
FROM SYSTEM_RANGE(13, 40) AS s(x) JOIN (VALUES
    (13, 24, 'MIGRATION_IN', '家属投靠', 0, 0),
    (25, 28, 'MIGRATION_OUT', '异地就业', 0, 0),
    (29, 32, 'FLOATING_REGISTRATION', '租住登记', 200, 0),
    (33, 36, 'FLOATING_REGISTRATION', '租住登记', 0, 0),
    (37, 40, 'RESIDENCE_PERMIT_FIRST_ISSUE', '居住证申领', 0, 8)
) t(lo, hi, kind, label, days_ago, offset_id) ON x BETWEEN t.lo AND t.hi;

INSERT INTO migration_in (application_id, person_id, migration_type, from_region_code, from_address, to_region_code,
    to_household_id, to_address_snapshot, in_date, reason, business_status, executed_at)
SELECT a.application_id, a.target_person_id, 'TRANSFER', '120000', '外区示例社区', h.region_code,
       h.household_id, h.address, a.completed_at, '家属投靠', 'COMPLETED', a.completed_at
FROM business_application a JOIN household h ON h.household_id = a.target_household_id WHERE a.business_type = 'MIGRATION_IN';

INSERT INTO migration_out (application_id, person_id, migration_type, from_region_code, from_household_id, from_address_snapshot,
    to_region_code, to_address, out_date, reason, business_status, executed_at)
SELECT a.application_id, a.target_person_id, 'TRANSFER', h.region_code, h.household_id, h.address,
       '120000', '外区示例社区', a.completed_at, '异地就业', 'COMPLETED', a.completed_at
FROM business_application a JOIN household h ON h.household_id = a.target_household_id WHERE a.business_type = 'MIGRATION_OUT';

INSERT INTO floating_population (floating_id, registration_no, source_application_id, person_id, source_region_code,
    current_region_code, current_address, residence_reason_code, residence_proof_type, arrival_date, registration_date,
    eligible_from_date, department_id, operator_id, status, current_flag)
SELECT p.person_id, CONCAT('TEST-F-', p.person_id), a.application_id, p.person_id, '120000', '110105', p.current_address,
       'WORK', 'LEASE', a.submitted_at, a.completed_at, DATEADD('MONTH', 6, a.completed_at), 2, 2, 'ACTIVE', 1
FROM business_application a JOIN person p ON p.person_id = a.target_person_id WHERE a.business_type = 'FLOATING_REGISTRATION';

INSERT INTO residence_permit (permit_no, person_id, floating_id, source_application_id, issue_region_code,
    issuing_department_id, issuing_authority, issue_date, valid_from, valid_until, status, current_flag)
SELECT CONCAT('TEST-RP-', f.person_id), f.person_id, f.floating_id, a.application_id, f.current_region_code,
       2, '示例签发机关', a.completed_at, a.completed_at, DATEADD('YEAR', 1, a.completed_at), 'ACTIVE', 1
FROM business_application a JOIN floating_population f ON f.person_id = a.target_person_id
WHERE a.business_type = 'RESIDENCE_PERMIT_FIRST_ISSUE';
