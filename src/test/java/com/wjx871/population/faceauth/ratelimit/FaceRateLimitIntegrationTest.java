package com.wjx871.population.faceauth.ratelimit;

import static com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Scope.LOGIN_CHALLENGE_IP;
import static com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Scope.LOGIN_CHALLENGE_USER;
import static com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Scope.REAUTH_USER;
import static com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Scope.REVOKE_USER;
import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;

import com.wjx871.population.faceauth.FaceAuthException;
import com.wjx871.population.faceauth.FaceErrorCode;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Key;
import java.security.SecureRandom;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.mybatis.spring.SqlSessionFactoryBean;
import org.mybatis.spring.SqlSessionTemplate;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.transaction.support.TransactionTemplate;

@Tag("integration")
class FaceRateLimitIntegrationTest {
    private JdbcTemplate jdbc;
    private FaceRateLimitMapper mapper;
    private DataSourceTransactionManager manager;
    private FaceRateLimitService limiter;
    private String key;

    @BeforeEach
    void init() throws Exception {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:face_rate_" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        jdbc = new JdbcTemplate(dataSource);
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql")).execute(dataSource);
        SqlSessionFactoryBean factory = new SqlSessionFactoryBean();
        factory.setDataSource(dataSource);
        factory.setMapperLocations(new ClassPathResource("mapper/FaceAuthRateLimitMapper.xml"));
        mapper = new SqlSessionTemplate(factory.getObject()).getMapper(FaceRateLimitMapper.class);
        manager = new DataSourceTransactionManager(dataSource);
        byte[] generated = new byte[32];
        new SecureRandom().nextBytes(generated);
        key = Base64.getEncoder().encodeToString(generated);
        limiter = new FaceRateLimitService(mapper, manager, key);
    }

    @AfterEach
    void closeDatabase() {
        if (jdbc != null) {
            jdbc.execute("SHUTDOWN");
        }
    }

    @Test
    void rejectionCommitsOneCooldownAndRetryDoesNotMoveTheDeadline() {
        for (int i = 0; i < 5; i++) {
            limiter.checkAndIncrement(REAUTH_USER, "7");
        }
        LocalDateTime fixedEnd = timestamp("window_ends_at");
        assertThat(rejected(() -> limiter.checkAndIncrement(REAUTH_USER, "7"))).isEqualTo(60L);
        LocalDateTime lockEnd = timestamp("locked_until");
        assertThat(lockEnd).isAfterOrEqualTo(fixedEnd);
        assertThat(rejected(() -> limiter.checkAndIncrement(REAUTH_USER, "7"))).isBetween(1L, 60L);
        assertThat(timestamp("locked_until")).isEqualTo(lockEnd);
        assertThat(timestamp("window_ends_at")).isEqualTo(fixedEnd);

        jdbc.update("""
                UPDATE face_rate_limit SET window_start = DATEADD(SECOND,-120,NOW(3)),
                  window_ends_at = DATEADD(SECOND,-60,NOW(3)),
                  locked_until = DATEADD(SECOND,-1,NOW(3)), expires_at = NOW(3)
                """);
        limiter.checkAndIncrement(REAUTH_USER, "7");
        assertThat(timestamp("locked_until")).isNull();
        assertThat(jdbc.queryForObject("SELECT attempt_count FROM face_rate_limit", Integer.class)).isEqualTo(1);
    }

    @Test
    void reservationsSurviveOutsideFailureAndScopesUseDistinctDigests() {
        assertThrows(IllegalStateException.class, () -> new TransactionTemplate(manager).executeWithoutResult(status -> {
            limiter.checkAndIncrement(REAUTH_USER, "7");
            throw new IllegalStateException("synthetic rejected password");
        }));
        assertThat(jdbc.queryForObject("SELECT attempt_count FROM face_rate_limit", Integer.class)).isEqualTo(1);
        limiter.checkAndIncrement(REVOKE_USER, "7");
        assertThat(jdbc.queryForList("SELECT attempt_count FROM face_rate_limit", Integer.class)).containsExactly(1, 1);
        assertThat(jdbc.queryForList("SELECT OCTET_LENGTH(scope_key) FROM face_rate_limit", Integer.class))
                .containsExactly(32, 32);
    }

    @Test
    void concurrentReversedRequestsAreReservedAtomicallyAcrossServiceInstances() throws Exception {
        FaceRateLimitService anotherInstance = new FaceRateLimitService(mapper, manager, key);
        Key ip = new Key(LOGIN_CHALLENGE_IP, "192.0.2.7");
        Key user = new Key(LOGIN_CHALLENGE_USER, "synthetic-account");
        int threads = 14;
        var executor = Executors.newFixedThreadPool(threads);
        try {
            CountDownLatch ready = new CountDownLatch(threads);
            CountDownLatch start = new CountDownLatch(1);
            List<Future<Boolean>> results = new ArrayList<>();
            for (int i = 0; i < threads; i++) {
                boolean reverse = i % 2 == 0;
                results.add(executor.submit(() -> {
                    ready.countDown();
                    if (!start.await(5, TimeUnit.SECONDS)) {
                        throw new IllegalStateException("test barrier timed out");
                    }
                    try {
                        if (reverse) {
                            anotherInstance.checkAndIncrement(user, ip);
                        } else {
                            limiter.checkAndIncrement(ip, user);
                        }
                        return true;
                    } catch (FaceAuthException denied) {
                        assertThat(denied.code()).isEqualTo(FaceErrorCode.RATE_LIMITED);
                        assertThat(denied.retryAfterSeconds()).isBetween(1L, 60L);
                        return false;
                    }
                }));
            }
            assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
            start.countDown();
            int admitted = 0;
            for (var result : results) {
                if (result.get(10, TimeUnit.SECONDS)) {
                    admitted++;
                }
            }
            assertThat(admitted).isEqualTo(10);
            assertThat(jdbc.queryForList("SELECT attempt_count FROM face_rate_limit", Integer.class))
                    .containsExactly(10, 10);
            rejected(() -> limiter.checkAndIncrement(user, new Key(LOGIN_CHALLENGE_IP, "192.0.2.8")));
            assertThat(jdbc.queryForList("SELECT attempt_count FROM face_rate_limit", Integer.class))
                    .containsExactly(10, 10);
        } finally {
            executor.shutdownNow();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        }
    }

    @Test
    void cleanupIsBoundedAndKeepsOpenWindowsAndLocks() {
        insertFixture((byte) 1, -120, -100, null, -100);
        insertFixture((byte) 2, -120, -90, -60, -60);
        insertFixture((byte) 3, -120, -60, 60, 60);
        insertFixture((byte) 4, -5, 55, null, 55);
        assertThat(limiter.cleanupExpired(1)).isEqualTo(1);
        assertThat(limiter.cleanupExpired(500)).isEqualTo(1);
        assertThat(limiter.cleanupExpired(500)).isZero();
        assertThat(jdbc.query("SELECT scope_key FROM face_rate_limit ORDER BY scope_key",
                (rs, row) -> rs.getBytes(1)[0])).containsExactly((byte) 3, (byte) 4);
    }

    @Test
    void noKeyAndDatabaseFailureBothFailClosed() {
        FaceRateLimitService disabled = new FaceRateLimitService(mapper, manager, "");
        assertThat(disabled.hasKey()).isFalse();
        assertThat(assertThrows(FaceAuthException.class, () -> disabled.checkAndIncrement(REAUTH_USER, "7")).code())
                .isEqualTo(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        jdbc.execute("DROP TABLE face_rate_limit");
        assertThat(assertThrows(FaceAuthException.class, () -> limiter.checkAndIncrement(REAUTH_USER, "7")).code())
                .isEqualTo(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
    }

    private void insertFixture(byte digest, int start, int end, Integer locked, int expiry) {
        LocalDateTime now = jdbc.queryForObject("SELECT NOW(3)", LocalDateTime.class);
        jdbc.update("INSERT INTO face_rate_limit VALUES (?, ?, ?, 1, ?, ?)", new byte[]{digest},
                now.plusSeconds(start), now.plusSeconds(end), locked == null ? null : now.plusSeconds(locked),
                now.plusSeconds(expiry));
    }

    private LocalDateTime timestamp(String column) {
        return jdbc.queryForObject("SELECT " + column + " FROM face_rate_limit", LocalDateTime.class);
    }

    private static long rejected(Runnable check) {
        FaceAuthException denied = assertThrows(FaceAuthException.class, check::run);
        assertThat(denied.code()).isEqualTo(FaceErrorCode.RATE_LIMITED);
        return denied.retryAfterSeconds();
    }
}
