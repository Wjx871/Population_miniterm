package com.wjx871.population.faceauth;

import static org.assertj.core.api.Assertions.assertThat;

import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Scope;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.time.LocalDateTime;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.parallel.ResourceLock;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/** R06 synchronization cases against a private MySQL 8.4 primary. */
@SpringBootTest(properties = {
    "spring.datasource.hikari.maximum-pool-size=4",
    "spring.datasource.hikari.connection-timeout=3000",
    "population.rabbitmq.enabled=false",
    "population.scheduling.enabled=false",
    "population.ai.precheck.enabled=false",
    "population.ai.precheck.rabbit-enabled=false",
    "population.s2.remote.enabled=false",
    "security.jwt.revocation.mode=DURABLE_DB_REQUIRED",
    "security.jwt.revocation.cleanup-interval=PT1H",
    "face.auth.enabled=true",
    "face.auth.service-available=true",
    "face.auth.template-key.version=p1-race-test"
})
@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@Import(FaceR06ConnectionProbe.Config.class)
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
@ResourceLock("face-p1-app")
class FaceP1RaceMySql84IT extends FaceTransactionRaceContract {
    private static final byte[] RATE_KEY = newKey();
    private static final byte[] TEMPLATE_KEY = newKey();

    @Autowired PlatformTransactionManager transactionManager;
    private JdbcTemplate observer;
    private Fixture fixture;

    @DynamicPropertySource
    static void mysql(DynamicPropertyRegistry registry) {
        FaceP1MySql84TestDb.properties(registry);
        registry.add("face.auth.template-key.material", () -> Base64.getEncoder().encodeToString(TEMPLATE_KEY));
        registry.add("face.auth.rate-limit.key", () -> Base64.getEncoder().encodeToString(RATE_KEY));
    }

    @Override
    Actors prepareFixture() {
        assertThat(db.queryForObject("SELECT DATABASE()", String.class)).isEqualTo("face_p1_app");
        assertThat(db.queryForObject("SELECT @@session.transaction_isolation", String.class)).isEqualTo("REPEATABLE-READ");
        var source = new DriverManagerDataSource(primary.getJdbcUrl(), primary.getUsername(), primary.getPassword());
        observer = new JdbcTemplate(source);
        fixture = new Fixture();
        return new TransactionTemplate(transactionManager).execute(tx -> fixture.createActors());
    }

    @Override
    JdbcTemplate challengeObserver() { return observer; }

    @Override
    long auditStart() { return fixture.lastLogId; }

    @Override
    void restoreFixture() {
        if (fixture != null) new TransactionTemplate(transactionManager).executeWithoutResult(tx -> fixture.remove());
    }

    private final class Fixture {
        private final Role viewerRole = db.queryForObject("""
                SELECT role_id, updated_at FROM sys_role WHERE role_code='QUERY_VIEWER' AND status='ENABLED'
                """, (rs, row) -> new Role(rs.getLong(1), rs.getObject(2, LocalDateTime.class)));
        private final long adminRoleId = db.queryForObject("""
                SELECT role_id FROM sys_role WHERE role_code='SYSTEM_ADMIN' AND status='ENABLED'
                """, Long.class);
        private final Checkpoint original = db.queryForObject("""
                SELECT min_valid_iat_epoch_ms, updated_at FROM jwt_revocation_checkpoint
                WHERE checkpoint_key='GLOBAL_JWT_CUTOFF' AND checkpoint_status='READY'
                """, (rs, row) -> new Checkpoint(rs.getLong(1), rs.getObject(2, LocalDateTime.class)));
        private final long lastLogId = db.queryForObject("SELECT COALESCE(MAX(log_id), 0) FROM operation_log", Long.class);
        private final String run = UUID.randomUUID().toString().replace("-", "");
        private final String viewer = "p1-race-v-" + run;
        private final String approver = "p1-race-a-" + run;

        Actors createActors() {
            assertThat(original.cutoff()).isPositive().isLessThan(System.currentTimeMillis());
            String password = UUID.randomUUID().toString();
            String hash = new BCryptPasswordEncoder().encode(password);
            long viewerId = createUser(viewer, hash, "QUERY_VIEWER", "QUERY");
            createUser(approver, hash, "APPROVER", "APPROVAL");
            return new Actors(viewer, approver, password, viewerId, viewerRole.id(), adminRoleId);
        }

        private long createUser(String username, String hash, String role, String department) {
            assertThat(db.update("""
                    INSERT INTO sys_user (username, password_hash, role_id, department_id, real_name, status)
                    SELECT ?, ?, r.role_id, d.department_id, 'P1 race fixture', 'ENABLED'
                    FROM sys_role r JOIN sys_department d ON d.department_code=?
                    WHERE r.role_code=? AND r.status='ENABLED' AND d.status='ENABLED'
                    """, username, hash, department, role)).isEqualTo(1);
            return db.queryForObject("SELECT user_id FROM sys_user WHERE username=?", Long.class, username);
        }

        void remove() {
            db.update("""
                    UPDATE jwt_revocation_checkpoint SET min_valid_iat_epoch_ms=?, updated_at=?
                    WHERE checkpoint_key='GLOBAL_JWT_CUTOFF' AND min_valid_iat_epoch_ms<>?
                    """, original.cutoff(), original.updatedAt(), original.cutoff());
            db.update("UPDATE sys_role SET status='ENABLED', updated_at=? WHERE role_id=? AND status='DISABLED'",
                    viewerRole.updatedAt(), viewerRole.id());
            db.update("DELETE FROM face_rate_limit WHERE scope_key IN (?, ?)",
                    rateDigest(Scope.LOGIN_CHALLENGE_IP, "127.0.0.1"), rateDigest(Scope.LOGIN_ATTEMPT_IP, "127.0.0.1"));
            for (var username : List.of(viewer, approver)) {
                db.update("DELETE FROM face_rate_limit WHERE scope_key IN (?, ?)",
                        rateDigest(Scope.LOGIN_CHALLENGE_USER, username), rateDigest(Scope.LOGIN_ATTEMPT_USER, username));
                var ids = db.queryForList("SELECT user_id FROM sys_user WHERE username=?", Long.class, username);
                for (long id : ids) {
                    var subject = Long.toString(id);
                    db.update("DELETE FROM face_rate_limit WHERE scope_key IN (?, ?)",
                            rateDigest(Scope.REAUTH_USER, subject), rateDigest(Scope.REVOKE_USER, subject));
                    for (var table : List.of("face_challenge", "face_template", "face_consent_record", "jwt_revocation",
                            "operation_log", "sys_user")) {
                        db.update("DELETE FROM " + table + " WHERE user_id=?", id);
                    }
                }
            }
            db.update("""
                    DELETE FROM operation_log WHERE log_id>? AND user_id IS NULL AND module_name='FACE_AUTH'
                    AND request_path='/api/auth/face/login' AND operation_type IN ('FACE_LOGIN_FAILED','FACE_SERVICE_ERROR')
                    """, lastLogId);
        }
    }

    private record Role(long id, LocalDateTime updatedAt) {}
    private record Checkpoint(long cutoff, LocalDateTime updatedAt) {}

    private static byte[] newKey() {
        var key = new byte[32];
        new SecureRandom().nextBytes(key);
        return key;
    }

    private static byte[] rateDigest(Scope scope, String subject) {
        try {
            var mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(RATE_KEY, "HmacSHA256"));
            mac.update("face-auth/rate-limit/v1\0".getBytes(StandardCharsets.US_ASCII));
            mac.update(scope.name().getBytes(StandardCharsets.US_ASCII));
            mac.update((byte) 0);
            return mac.doFinal(subject.getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException error) {
            throw new IllegalStateException("Could not derive synthetic rate bucket", error);
        }
    }
}
