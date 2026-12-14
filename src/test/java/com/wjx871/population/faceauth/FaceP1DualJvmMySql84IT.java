package com.wjx871.population.faceauth;

import static org.junit.jupiter.api.Assertions.assertEquals;

import com.wjx871.population.faceauth.FaceR06DualJvmTest.FixtureKeys;
import com.wjx871.population.faceauth.FaceR06DualJvmTest.ScenarioUser;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Scope;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Base64;
import java.util.Map;
import java.util.UUID;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.parallel.ResourceLock;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.transaction.support.TransactionTemplate;

/** Opt-in P1 gate: two OS processes, a real MySQL 8.4 primary, and synthetic HTTP inference. */
@ResourceLock("face-p1-app")
class FaceP1DualJvmMySql84IT {
    @Test
    void twoProcessesShareMySqlChallengeTemplateJwtRevocationAndRateLimits() throws Exception {
        var settings = FaceP1MySql84TestDb.require();
        var source = new DriverManagerDataSource(settings.url(), settings.username(), settings.password());
        var db = new JdbcTemplate(source);
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        String run = UUID.randomUUID().toString().replace("-", "");
        var keys = FixtureKeys.create();
        try (var data = new Fixture(db, transactions, run, keys.rateLimit())) {
            var user = data.createUser();
            FaceR06DualJvmTest.verifyMySqlSharedState(run, settings, db, keys, user);
            assertEquals(1, db.queryForObject("""
                    SELECT COUNT(*) FROM face_rate_limit
                    WHERE scope_key = ? AND attempt_count = 5 AND locked_until IS NOT NULL
                    """, Integer.class, data.rateDigest(Scope.LOGIN_ATTEMPT_USER, user.unenrolled())));
        }
    }

    private static final class Fixture implements AutoCloseable {
        private final JdbcTemplate db;
        private final TransactionTemplate transactions;
        private final String username;
        private final String unenrolled;
        private final SecretKeySpec rateKey;
        private final long previousLogId;

        Fixture(JdbcTemplate db, TransactionTemplate transactions, String run, String rateKey) {
            this.db = db;
            this.transactions = transactions;
            this.username = "p1-dual-" + run;
            this.unenrolled = "p1-missing-" + run;
            this.rateKey = new SecretKeySpec(Base64.getDecoder().decode(rateKey), "HmacSHA256");
            previousLogId = db.queryForObject("SELECT COALESCE(MAX(log_id), 0) FROM operation_log", Long.class);
        }

        ScenarioUser createUser() {
            String password = UUID.randomUUID().toString();
            String hash = new BCryptPasswordEncoder().encode(password);
            assertEquals(1, db.update("""
                    INSERT INTO sys_user (username, password_hash, role_id, department_id, real_name, status)
                    SELECT ?, ?, r.role_id, d.department_id, 'P1 dual JVM fixture', 'ENABLED'
                    FROM sys_role r JOIN sys_department d ON d.department_code = 'QUERY'
                    WHERE r.role_code = 'QUERY_VIEWER' AND r.status = 'ENABLED' AND d.status = 'ENABLED'
                    """, username, hash));
            return new ScenarioUser(userId(), username, password, unenrolled);
        }

        private Long userId() {
            return db.query("SELECT user_id FROM sys_user WHERE username = ?",
                    rs -> rs.next() ? rs.getLong(1) : null, username);
        }

        byte[] rateDigest(Scope scope, String subject) {
            try {
                var hmac = Mac.getInstance("HmacSHA256");
                hmac.init(rateKey);
                hmac.update("face-auth/rate-limit/v1\0".getBytes(StandardCharsets.US_ASCII));
                hmac.update(scope.name().getBytes(StandardCharsets.US_ASCII));
                hmac.update((byte) 0);
                return hmac.doFinal(subject.getBytes(StandardCharsets.UTF_8));
            } catch (GeneralSecurityException failure) {
                throw new IllegalStateException("could not compute synthetic limiter digest", failure);
            }
        }

        @Override
        public void close() {
            transactions.executeWithoutResult(tx -> {
                Long userId = userId();
                db.update("DELETE FROM face_challenge WHERE normalized_username IN (?, ?)", username, unenrolled);
                for (var scope : Map.of(Scope.LOGIN_CHALLENGE_IP, "127.0.0.1", Scope.LOGIN_ATTEMPT_IP, "127.0.0.1")
                        .entrySet()) {
                    db.update("DELETE FROM face_rate_limit WHERE scope_key = ?", rateDigest(scope.getKey(), scope.getValue()));
                }
                for (String subject : new String[]{username, unenrolled}) {
                    db.update("DELETE FROM face_rate_limit WHERE scope_key IN (?, ?)",
                            rateDigest(Scope.LOGIN_CHALLENGE_USER, subject), rateDigest(Scope.LOGIN_ATTEMPT_USER, subject));
                }
                if (userId != null) {
                    db.update("DELETE FROM face_rate_limit WHERE scope_key IN (?, ?)",
                            rateDigest(Scope.REAUTH_USER, userId.toString()), rateDigest(Scope.REVOKE_USER, userId.toString()));
                    for (String table : new String[]{"face_challenge", "face_template", "face_consent_record",
                            "jwt_revocation", "operation_log", "sys_user"}) {
                        db.update("DELETE FROM " + table + " WHERE user_id = ?", userId);
                    }
                }
                // Public face failures intentionally have no account or trace link. Bound the cleanup to this
                // serialized test's time in the isolated app schema and to the specific face-login audit events.
                db.update("""
                        DELETE FROM operation_log WHERE log_id > ? AND user_id IS NULL AND module_name = 'FACE_AUTH'
                        AND request_path = '/api/auth/face/login' AND operation_type IN ('FACE_LOGIN_FAILED','FACE_SERVICE_ERROR')
                        """, previousLogId);
            });
        }
    }
}
