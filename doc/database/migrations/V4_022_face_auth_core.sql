-- Set @r00_expected_schema to the authorized schema in this session; self challenges require user_id (P1).
DROP PROCEDURE IF EXISTS v4_022_face_auth_preflight;
DELIMITER $$
CREATE PROCEDURE v4_022_face_auth_preflight()
BEGIN
    DECLARE existing_tables INT DEFAULT 0;
    IF DATABASE() IS NULL OR @r00_expected_schema IS NULL
       OR BINARY DATABASE() <> BINARY @r00_expected_schema
       OR VERSION() NOT LIKE '8.4.%' OR @@session.foreign_key_checks <> 1 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'face migration: unauthorized schema or incompatible server';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.tables
          WHERE table_schema = DATABASE() AND table_name = 'sys_user' AND engine = 'InnoDB'
    ) OR NOT EXISTS (
        SELECT 1 FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'sys_user' AND column_name = 'user_id'
            AND column_type = 'bigint' AND column_key = 'PRI' AND is_nullable = 'NO'
    ) OR (SELECT COUNT(*) FROM information_schema.statistics
          WHERE table_schema = DATABASE() AND table_name = 'sys_user' AND index_name = 'PRIMARY') <> 1
       OR NOT EXISTS (
        SELECT 1 FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'sys_role'
            AND column_name = 'role_code'
    ) OR (SELECT COUNT(*) FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'operation_log'
            AND column_name IN ('user_id','module_name','operation_type','operation_result','detail')) <> 5 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'face migration: auth/audit baseline mismatch';
    END IF;
    SELECT COUNT(*) INTO existing_tables FROM information_schema.tables
      WHERE table_schema = DATABASE()
        AND table_name IN ('face_template','face_consent_record','face_challenge','face_rate_limit');
    IF existing_tables <> 0 AND COALESCE(@r00_verified_existing, 0) <> 1 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'face migration: review existing table definitions first';
    END IF;
END$$
DELIMITER ;
CALL v4_022_face_auth_preflight();
DROP PROCEDURE v4_022_face_auth_preflight;
SET @r00_verified_existing = NULL;

CREATE TABLE IF NOT EXISTS face_template (
    template_id BIGINT NOT NULL AUTO_INCREMENT,
    user_id BIGINT NOT NULL,
    template_version CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    row_version BIGINT UNSIGNED NOT NULL DEFAULT 0,
    status ENUM('ACTIVE','REVOKED') NOT NULL,
    active_user_id BIGINT GENERATED ALWAYS AS
      (CASE WHEN status = 'ACTIVE' THEN user_id ELSE NULL END) STORED,
    embedding_ciphertext VARBINARY(512) NULL,
    aes_nonce VARBINARY(12) NULL,
    aes_tag VARBINARY(16) NULL,
    key_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    aad_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    model_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    preprocess_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    policy_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    consent_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    enrolled_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    revoked_at DATETIME(3) NULL,
    PRIMARY KEY (template_id),
    UNIQUE KEY uk_face_template_active_user (active_user_id),
    UNIQUE KEY uk_face_template_version (template_version),
    KEY idx_face_template_user_history (user_id, revoked_at, template_id),
    KEY idx_face_template_retention (status, revoked_at, template_id),
    CONSTRAINT fk_face_template_user FOREIGN KEY (user_id) REFERENCES sys_user(user_id),
    CONSTRAINT ck_face_template_payload CHECK (
      (status = 'ACTIVE' AND revoked_at IS NULL
        AND embedding_ciphertext IS NOT NULL AND OCTET_LENGTH(embedding_ciphertext) = 512
        AND aes_nonce IS NOT NULL AND OCTET_LENGTH(aes_nonce) = 12
        AND aes_tag IS NOT NULL AND OCTET_LENGTH(aes_tag) = 16)
      OR
      (status = 'REVOKED' AND revoked_at IS NOT NULL
        AND embedding_ciphertext IS NULL AND aes_nonce IS NULL AND aes_tag IS NULL)
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS face_consent_record (
    consent_id BIGINT NOT NULL AUTO_INCREMENT,
    user_id BIGINT NOT NULL,
    purpose ENUM('ENROLL','UPDATE') NOT NULL,
    consent_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    accepted_at DATETIME(3) NOT NULL,
    revoked_at DATETIME(3) NULL,
    client_ip_hash BINARY(32) NULL,
    PRIMARY KEY (consent_id),
    KEY idx_face_consent_user (user_id, revoked_at, consent_id),
    KEY idx_face_consent_retention (revoked_at, consent_id),
    CONSTRAINT fk_face_consent_user FOREIGN KEY (user_id) REFERENCES sys_user(user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS face_challenge (
    challenge_id_hash BINARY(32) NOT NULL,
    purpose ENUM('ENROLL','UPDATE','LOGIN') NOT NULL,
    user_id BIGINT NULL,
    normalized_username VARCHAR(50) COLLATE utf8mb4_unicode_ci NULL,
    session_jti_sha256 BINARY(32) NULL,
    expected_template_version CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    accepted_consent_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    action ENUM('TURN_LEFT','TURN_RIGHT') NOT NULL,
    capture_policy_json JSON NOT NULL,
    status ENUM('ISSUED','CONSUMED','EXPIRED') NOT NULL DEFAULT 'ISSUED',
    issued_at DATETIME(3) NOT NULL,
    expires_at DATETIME(3) NOT NULL,
    consumed_at DATETIME(3) NULL,
    PRIMARY KEY (challenge_id_hash),
    KEY idx_face_challenge_status_expiry (status, expires_at, challenge_id_hash),
    KEY idx_face_challenge_purge (expires_at, challenge_id_hash),
    KEY idx_face_challenge_user (user_id),
    CONSTRAINT fk_face_challenge_user FOREIGN KEY (user_id) REFERENCES sys_user(user_id),
    CONSTRAINT ck_face_challenge_time CHECK (expires_at > issued_at AND
      ((status = 'CONSUMED' AND consumed_at IS NOT NULL) OR
       (status IN ('ISSUED','EXPIRED') AND consumed_at IS NULL))),
    CONSTRAINT ck_face_challenge_bindings CHECK (
      (purpose = 'LOGIN' AND normalized_username IS NOT NULL AND session_jti_sha256 IS NULL
                         AND accepted_consent_version IS NULL)
       OR
      (purpose IN ('ENROLL','UPDATE') AND user_id IS NOT NULL
                         AND normalized_username IS NULL AND session_jti_sha256 IS NOT NULL
                         AND accepted_consent_version IS NOT NULL AND
        ((purpose = 'ENROLL' AND expected_template_version IS NULL) OR
         (purpose = 'UPDATE' AND expected_template_version IS NOT NULL)))
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS face_rate_limit (
    scope_key VARBINARY(96) NOT NULL,
    window_start DATETIME(3) NOT NULL,
    window_ends_at DATETIME(3) NOT NULL,
    attempt_count INT UNSIGNED NOT NULL,
    locked_until DATETIME(3) NULL,
    expires_at DATETIME(3) NOT NULL,
    PRIMARY KEY (scope_key),
    KEY idx_face_rate_limit_expiry (expires_at, scope_key),
    CONSTRAINT ck_face_rate_limit_time CHECK (window_ends_at > window_start
      AND expires_at >= window_ends_at
      AND (locked_until IS NULL OR expires_at >= locked_until))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
