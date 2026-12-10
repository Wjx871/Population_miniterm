package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceR06DualJvmTest.assertHealthy;
import static com.wjx871.population.faceauth.FaceR06DualJvmTest.challengeId;
import static com.wjx871.population.faceauth.FaceR06DualJvmTest.challengeState;
import static com.wjx871.population.faceauth.FaceR06DualJvmTest.expect;
import static com.wjx871.population.faceauth.FaceR06DualJvmTest.expectError;
import static com.wjx871.population.faceauth.FaceR06DualJvmTest.issue;
import static com.wjx871.population.faceauth.FaceR06DualJvmTest.HTTP;
import static com.wjx871.population.faceauth.FaceR06DualJvmTest.JSON;
import static com.wjx871.population.faceauth.FaceR06DualJvmTest.LOOPBACK;
import static com.wjx871.population.faceauth.FaceR06DualJvmTest.secret;
import static com.wjx871.population.faceauth.FaceR06DualJvmTest.token;
import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.wjx871.population.PopulationMinitermApplication;
import com.wjx871.population.faceauth.FaceR06DualJvmTest.FixtureKeys;
import com.wjx871.population.faceauth.FaceR06DualJvmTest.InferenceFixture;
import com.wjx871.population.faceauth.FaceR06DualJvmTest.Node;
import com.wjx871.population.faceauth.FaceR06DualJvmTest.NodeDatabase;
import com.wjx871.population.faceauth.FaceR06DualJvmTest.Reply;
import com.wjx871.population.faceauth.FaceR06DualJvmTest.SharedH2;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Scope;
import com.zaxxer.hikari.HikariDataSource;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Test;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.transaction.support.TransactionTemplate;

/** Two independent normal application JVMs sharing one database and a loopback synthetic inference fixture. */
class FaceR08DualInstanceConsistencyTest {
    static final String CONSENT = "r08-fixture-consent";
    static final int POOL_SIZE = 12;
    private static final int MAX_CONCURRENT_T2 = 4;
    private static final int POOL_MARGIN = 4;
    private static final int IP_MAX = 20;
    private static final String AUTH = "/api/auth";
    private static final String FACE = "/api/me/face";
    private static final String LOGIN = AUTH + "/face/login";
    private static final String ME = AUTH + "/me";
    private static final String STATUS = FACE + "/status";

    @Test
    void twoIndependentJvmsMaintainAllTwelveScenariosWithH2() throws Exception {
        String run = runId();
        try (var h2 = new SharedH2(run)) {
            String dbPassword = secret();
            h2.start(dbPassword);
            runMatrix(run, h2.port(), h2.db(), null, new NodeDatabase(h2.url(), "sa", dbPassword), null, phase -> {});
        }
        System.out.println("R08 E1 all 12 scenarios; JVM, H2 and synthetic HTTP listeners closed");
    }

    private static String runId() {
        return UUID.randomUUID().toString().replace("-", "");
    }

    @FunctionalInterface
    interface Observation {
        void snapshot(String phase) throws Exception;
    }

    static void runMySqlMatrix(FaceP1MySql84TestDb.D2Settings settings, JdbcTemplate db, TransactionTemplate cleanup,
                               Observation observe) throws Exception {
        runMatrix(runId(), settings.port(), db, cleanup, null, settings, observe);
    }

    private static void runMatrix(String run, int dbPort, JdbcTemplate db, TransactionTemplate cleanup,
                                  NodeDatabase h2, FaceP1MySql84TestDb.D2Settings mysql, Observation observe)
            throws Exception {
        FixtureKeys keys = FixtureKeys.create();
        try (var data = new Fixture(run, db, cleanup, keys.rateLimit());
             var inference = new InferenceFixture(keys.inference(), true);
             var a = new R08Node("r08-" + run + "-A");
             var b = new R08Node("r08-" + run + "-B")) {
            data.seed();
            observe.snapshot("before");
            if (h2 != null) {
                a.start(h2, inference.port(), keys);
                b.start(h2, inference.port(), keys);
            } else {
                byte[] inputA = a.r08MysqlInput(mysql, inference.port(), keys);
                byte[] inputB = b.r08MysqlInput(mysql, inference.port(), keys);
                try {
                    IsolatedMySqlBusinessHarnessMain.verifyR08Pair(
                            IsolatedMySqlBusinessHarnessMain.readConfig(new ByteArrayInputStream(inputA)),
                            IsolatedMySqlBusinessHarnessMain.readConfig(new ByteArrayInputStream(inputB)));
                    a.startR08MySql(inputA);
                    b.startR08MySql(inputB);
                } finally {
                    Arrays.fill(inputA, (byte) 0);
                    Arrays.fill(inputB, (byte) 0);
                }
            }
            a.awaitReady();
            b.awaitReady();
            assertHealthy(a);
            assertHealthy(b);
            assertThat(List.of(a.pid(), b.pid(), ProcessHandle.current().pid())).doesNotHaveDuplicates();
            assertThat(List.of(a.port(), b.port(), dbPort, inference.port())).doesNotHaveDuplicates();
            assertNotEquals(a.id(), b.id());
            assertTrue(a.instanceId().matches("[a-f0-9-]{36}") && b.instanceId().matches("[a-f0-9-]{36}"));
            assertNotEquals(a.instanceId(), b.instanceId());
            a.assertIndependentProof(b);
            b.assertIndependentProof(a);
            if (mysql != null) assertEquals(a.configDigest(), b.configDigest());
            System.out.printf("R08 %s A nodeId=%s pid=%d port=%d; B nodeId=%s pid=%d port=%d; DB_TCP=%d synthetic_HTTP=%d%n",
                    h2 != null ? "E1/H2" : "A2/MySQL", a.id(), a.pid(), a.port(), b.id(), b.pid(), b.port(),
                    dbPort, inference.port());
            assertTrue(POOL_SIZE >= 2 * MAX_CONCURRENT_T2 + POOL_MARGIN);
            samplePools(a, b, "before");

            User owner = data.owner;
            var ownerJwt = password(a, owner);
            var initial = expect(b.upload(FACE + "/enroll", ownerJwt, null, reauth(a, owner, ownerJwt, "ENROLL")), 200);
            assertEquals("ACTIVE", initial.path("status").asText()); // 01
            var across = token(b.upload(LOGIN, null, owner.name(), issue(a, owner.name())));
            expect(a.get(ME, across), 200); // 02

            var raceJwt = password(a, data.race);
            race(a, b, data, inference, data.race, raceJwt, true);
            race(a, b, data, inference, data.race, null, false); // 03 (both)

            User rotate = data.rotate;
            var rotateJwt = password(a, rotate);
            var rotateInitial = expect(a.upload(FACE + "/enroll", rotateJwt, null,
                    reauth(a, rotate, rotateJwt, "ENROLL")), 200);
            assertEquals("ACTIVE", expect(b.get(STATUS, rotateJwt), 200).path("status").asText()); // 04
            var rotated = expect(a.upload(FACE + "/template/update", rotateJwt, null,
                    reauth(a, rotate, rotateJwt, "UPDATE")), 200);
            var visible = expect(b.get(STATUS, rotateJwt), 200);
            assertFalse(rotateInitial.path("enrolledAt").isMissingNode() || rotateInitial.path("enrolledAt").isNull());
            assertNotEquals(rotateInitial.path("templateVersion"), rotated.path("templateVersion"));
            assertEquals(rotated.path("templateVersion"), visible.path("templateVersion"));
            assertEquals(rotateInitial.path("enrolledAt"), visible.path("enrolledAt")); // 05

            changeWhileLoginIsPaused(a, b, data, inference, rotate, rotateJwt, false);
            changeWhileLoginIsPaused(a, b, data, inference, rotate, rotateJwt, true); // 06 (both)

            var jwt = token(a.upload(LOGIN, null, owner.name(), issue(a, owner.name())));
            assertTrue(owner.name().equals(expect(b.get(ME, jwt), 200).path("username").asText())); // 07
            expect(b.postJson(AUTH + "/logout", jwt, null), 200);
            assertEquals(b.id(), db.queryForObject("""
                    SELECT instance_id FROM jwt_revocation WHERE user_id=? AND revocation_reason='LOGOUT'
                    """, String.class, owner.id()));
            expect(a.get(ME, jwt), 401);
            expect(b.get(ME, jwt), 401); // 08

            disableAccountAndRole(a, b, data); // 09: frozen password code is 403 for known disabled credentials
            sampleBoundedReads(a, b, ownerJwt, observe);
            describeNegativeTiming(a, b, data);
            sharedLimits(a, b, data, inference); // 10

            assertHealthy(a);
            assertHealthy(b); // 11; startup additionally requires no replica datasource
            for (var node : List.of(a, b)) {
                String credentials = password(node, owner);
                expect(node.get("/api/persons?page=0&size=1", credentials), 200);
                expect(node.get("/api/approvals/pending", credentials), 403);
                expect(node.get("/api/persons?page=0&size=1", null), 401);
            } // 12
            samplePools(a, b, "after");
            observe.snapshot("after");
            assertEquals(0, inference.errors(), "invalid synthetic provider calls");
        }
    }

    private static void race(Node a, Node b, Fixture data, InferenceFixture inference, User user,
                             String jwt, boolean enroll) throws Exception {
        String id = enroll ? reauth(a, user, jwt, "ENROLL") : issue(a, user.name());
        String path = enroll ? FACE + "/enroll" : LOGIN;
        String username = enroll ? null : user.name();
        String event = enroll ? "FACE_ENROLL_SUCCESS" : "FACE_LOGIN_SUCCESS";
        int auditCount = data.auditCount(user, event);
        int calls = inference.calls();
        var executor = Executors.newFixedThreadPool(2);
        try (var gate = inference.pauseNext()) {
            var ready = new CountDownLatch(2);
            var start = new CountDownLatch(1);
            var onA = submit(executor, ready, start, () -> a.upload(path, jwt, username, id));
            var onB = submit(executor, ready, start, () -> b.upload(path, jwt, username, id));
            assertTrue(ready.await(5, TimeUnit.SECONDS));
            start.countDown();
            gate.awaitEntry();
            assertEquals("CONSUMED", challengeState(data.db, id));
            assertEquals(auditCount, data.auditCount(user, event), "T2 has not committed while inference is held");
            var loser = (Reply) CompletableFuture.anyOf(onA, onB).get(5, TimeUnit.SECONDS);
            expectError(loser, 409, "CHALLENGE_INVALID");
            assertEquals(calls + 1, inference.calls());
            gate.resume();
            var resultA = onA.get(6, TimeUnit.SECONDS);
            var resultB = onB.get(6, TimeUnit.SECONDS);
            assertThat(List.of(resultA.status(), resultB.status())).containsExactlyInAnyOrder(200, 409);
            assertEquals(auditCount + 1, data.auditCount(user, event));
        } finally {
            stop(executor);
        }
    }

    private static void changeWhileLoginIsPaused(Node a, Node b, Fixture data, InferenceFixture inference,
                                                 User user, String jwt, boolean revoke) throws Exception {
        String id = issue(a, user.name());
        int auditCount = data.auditCount(user, "FACE_LOGIN_SUCCESS");
        var executor = Executors.newSingleThreadExecutor();
        try (var gate = inference.pauseNext()) {
            var pending = submit(executor, new CountDownLatch(0), new CountDownLatch(0),
                    () -> a.upload(LOGIN, null, user.name(), id));
            gate.awaitEntry();
            assertEquals("CONSUMED", challengeState(data.db, id));
            assertFalse(pending.isDone());
            if (revoke) {
                assertEquals("REVOKED", expect(b.postJson(FACE + "/revoke", jwt,
                        Map.of("currentPassword", user.password())), 200).path("status").asText());
                assertEquals(1, data.db.queryForObject("""
                        SELECT COUNT(*) FROM face_template WHERE user_id=? AND status='REVOKED'
                            AND embedding_ciphertext IS NULL AND aes_nonce IS NULL AND aes_tag IS NULL
                        """, Integer.class, user.id()));
            } else {
                String before = expect(b.get(STATUS, jwt), 200).path("templateVersion").asText();
                var after = expect(b.upload(FACE + "/template/update", jwt, null,
                        reauth(b, user, jwt, "UPDATE")), 200).path("templateVersion").asText();
                assertNotEquals(before, after);
            }
            assertFalse(pending.isDone(), "the other node committed before A resumed inference");
            gate.resume();
            expectError(pending.get(6, TimeUnit.SECONDS), 401, "FACE_AUTH_FAILED");
            assertEquals(auditCount, data.auditCount(user, "FACE_LOGIN_SUCCESS"));
        } finally {
            stop(executor);
        }
    }

    private static void disableAccountAndRole(Node a, Node b, Fixture data) throws Exception {
        User user = data.blocked;
        var jwt = password(a, user);
        expect(a.upload(FACE + "/enroll", jwt, null, reauth(a, user, jwt, "ENROLL")), 200);
        for (boolean role : List.of(false, true)) {
            data.setEnabled(user, role, false);
            try {
                for (var node : List.of(a, b)) {
                    expect(node.postJson(AUTH + "/login", null, user.credentials()), 403);
                    expect(node.get(ME, jwt), 403);
                    expect(node.get(STATUS, jwt), 403);
                    expectError(node.upload(LOGIN, null, user.name(), issue(node, user.name())),
                            401, "FACE_AUTH_FAILED");
                }
            } finally {
                data.setEnabled(user, role, true);
            }
        }
    }

    private static void describeNegativeTiming(Node a, Node b, Fixture data) throws Exception {
        for (var username : List.of(data.unenrolled.name(), data.missing)) {
            var durations = new ArrayList<Long>();
            for (var node : List.of(a, b)) {
                var id = issue(node, username);
                long start = System.nanoTime();
                expectError(node.upload(LOGIN, null, username, id), 401, "FACE_AUTH_FAILED");
                durations.add(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start));
            }
            durations.sort(Long::compareTo);
            System.out.printf("R08 descriptive login timing (%s): n=%d p50=%dms max=%dms%n",
                    username.equals(data.missing) ? "absent" : "precreated-unenrolled",
                    durations.size(), durations.get(0), durations.get(1));
        }
    }

    private static void sharedLimits(Node a, Node b, Fixture data, InferenceFixture inference) throws Exception {
        String account = data.limited;
        for (int i = 0; i < 5; i++) {
            var node = i % 2 == 0 ? a : b;
            expectError(node.upload(LOGIN, null, account, issue(node, account)), 401, "FACE_AUTH_FAILED");
        }
        var id = issue(a, account);
        int calls = inference.calls();
        assertLimited(b.upload(LOGIN, null, account, id), data, Scope.LOGIN_ATTEMPT_USER, account, id, 5);
        assertEquals(calls, inference.calls());

        int used = data.attemptCount(Scope.LOGIN_ATTEMPT_IP, "127.0.0.1");
        assertTrue(used >= 5 && used < IP_MAX);
        for (int i = used; i < IP_MAX; i++) {
            var node = i % 2 == 0 ? a : b;
            var other = data.padding + i;
            expectError(node.upload(LOGIN, null, other, issue(node, other)), 401, "FACE_AUTH_FAILED");
        }
        String ipScreen = data.padding + "ip";
        var ipChallenge = issue(b, ipScreen);
        calls = inference.calls();
        assertLimited(a.upload(LOGIN, null, ipScreen, ipChallenge), data, Scope.LOGIN_ATTEMPT_IP,
                "127.0.0.1", ipChallenge, IP_MAX);
        assertEquals(calls, inference.calls());
    }

    private static void assertLimited(Reply denied, Fixture data, Scope scope, String subject, String id, int limit)
            throws Exception {
        var error = expectError(denied, 429, "RATE_LIMITED");
        int retry = error.path("retryAfterSeconds").asInt();
        assertTrue(retry > 0);
        assertEquals(Integer.toString(retry), denied.retryAfter());
        assertEquals("ISSUED", challengeState(data.db, id));
        assertEquals(limit, data.attemptCount(scope, subject));
        long millis = data.db.queryForObject("""
                SELECT locked_until, CURRENT_TIMESTAMP(3) FROM face_rate_limit WHERE scope_key=?
                """, (rs, row) -> rs.getTimestamp(1).getTime() - rs.getTimestamp(2).getTime(),
                data.rateDigest(scope, subject));
        long observed = (millis + 999) / 1000;
        assertTrue(millis > 0 && retry >= observed && retry - observed <= 2,
                "Retry-After matches durable cooldown, allowing for query delay");
    }

    private static void sampleBoundedReads(R08Node a, R08Node b, String jwt, Observation observe) throws Exception {
        var executor = Executors.newFixedThreadPool(2 * MAX_CONCURRENT_T2);
        try {
            var ready = new CountDownLatch(2 * MAX_CONCURRENT_T2);
            var start = new CountDownLatch(1);
            var reads = new ArrayList<CompletableFuture<Reply>>();
            for (int i = 0; i < 2 * MAX_CONCURRENT_T2; i++) {
                var node = i % 2 == 0 ? a : b;
                reads.add(submit(executor, ready, start, () -> node.get(ME, jwt)));
            }
            assertTrue(ready.await(5, TimeUnit.SECONDS));
            start.countDown();
            samplePools(a, b, "bounded-requests");
            observe.snapshot("bounded-requests");
            for (var read : reads) expect(read.get(8, TimeUnit.SECONDS), 200);
        } finally {
            stop(executor);
        }
    }

    private static void samplePools(R08Node a, R08Node b, String phase) throws Exception {
        for (var node : List.of(a, b)) {
            var sample = node.pool();
            assertEquals(POOL_SIZE, sample.path("max").asInt());
            for (var metric : List.of("active", "idle", "pending", "total")) {
                assertTrue(sample.path(metric).isIntegralNumber() && sample.path(metric).asInt() >= 0);
            }
            assertTrue(sample.path("total").asInt() <= POOL_SIZE);
            System.out.printf("R08 Hikari %s %s active=%d idle=%d pending=%d total=%d max=%d%n",
                    phase, node.id(), sample.path("active").asInt(), sample.path("idle").asInt(),
                    sample.path("pending").asInt(), sample.path("total").asInt(), sample.path("max").asInt());
        }
    }

    private static CompletableFuture<Reply> submit(ExecutorService executor, CountDownLatch ready, CountDownLatch start,
                                                    Callable<Reply> request) {
        return CompletableFuture.supplyAsync(() -> {
            ready.countDown();
            try {
                if (!start.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("request barrier timeout");
                return request.call();
            } catch (Exception failure) {
                if (failure instanceof InterruptedException) Thread.currentThread().interrupt();
                throw new IllegalStateException("R08 request failed: " + failure.getClass().getSimpleName());
            }
        }, executor);
    }

    private static void stop(ExecutorService executor) throws InterruptedException {
        executor.shutdownNow();
        assertTrue(executor.awaitTermination(8, TimeUnit.SECONDS));
    }

    private static String reauth(Node node, User user, String jwt, String purpose) throws Exception {
        return challengeId(expect(node.postJson(FACE + "/reauth", jwt, Map.of("purpose", purpose,
                "currentPassword", user.password(), "consentAccepted", true, "consentVersion", CONSENT)), 200));
    }

    private static String password(Node node, User user) throws Exception {
        return token(node.postJson(AUTH + "/login", null, user.credentials()));
    }

    private record User(long id, String name, String password) {
        Map<String, ?> credentials() { return Map.of("username", name, "password", password); }
        @Override public String toString() { return "R08 synthetic user"; }
    }

    private static final class Fixture implements AutoCloseable {
        private final JdbcTemplate db;
        private final TransactionTemplate cleanup;
        private final String prefix;
        private final SecretKeySpec rateKey;
        private final String missing;
        private final String limited;
        private final String padding;
        private final List<User> users = new ArrayList<>();
        private final long keyBase = 100_000_000L + new SecureRandom().nextInt(50_000_000) * 10L;
        private final String roleCode;
        private User owner, race, rotate, blocked, unenrolled;
        private boolean roleCreated;

        Fixture(String run, JdbcTemplate db, TransactionTemplate cleanup, String key) {
            this.db = db;
            this.cleanup = cleanup;
            prefix = "r08-" + run;
            roleCode = "R08_" + run;
            missing = prefix + "-none";
            limited = prefix + "-limit";
            padding = prefix + "-ip";
            rateKey = new SecretKeySpec(Base64.getDecoder().decode(key), "HmacSHA256");
        }

        void seed() {
            assertEquals(1, db.update("""
                    INSERT INTO sys_role (role_id, role_code, role_name, role_level, data_scope, status)
                    VALUES (?, ?, 'R08 synthetic test role', 'L1', 'ALL', 'ENABLED')
                    """, keyBase, roleCode));
            roleCreated = true;
            assertEquals(1, db.update("""
                    INSERT INTO sys_role_permission (role_id, permission_id)
                    SELECT ?, permission_id FROM sys_permission WHERE permission_code='population:view' AND status='ENABLED'
                    """, keyBase));
            owner = create("main");
            race = create("race");
            rotate = create("rotate");
            blocked = create("block");
            unenrolled = create("blank");
        }

        private User create(String suffix) {
            var user = new User(keyBase + users.size() + 1, prefix + "-" + suffix, UUID.randomUUID().toString());
            var bcrypt = new BCryptPasswordEncoder().encode(user.password());
            assertEquals(1, db.update("""
                    INSERT INTO sys_user (user_id, username, password_hash, role_id, department_id, real_name, status)
                    SELECT ?, ?, ?, ?, department_id, 'R08 synthetic test account', 'ENABLED'
                    FROM sys_department WHERE department_code='QUERY' AND status='ENABLED'
                    """, user.id(), user.name(), bcrypt, keyBase));
            users.add(user);
            return user;
        }

        void setEnabled(User user, boolean role, boolean enabled) {
            String status = enabled ? "ENABLED" : "DISABLED";
            int affected = role ? db.update("UPDATE sys_role SET status=? WHERE role_id=? AND role_code=?",
                    status, keyBase, roleCode) : db.update("UPDATE sys_user SET status=? WHERE user_id=? AND username=?",
                    status, user.id(), user.name());
            assertEquals(1, affected);
        }

        int auditCount(User user, String event) {
            return db.queryForObject("""
                    SELECT COUNT(*) FROM operation_log WHERE user_id=? AND operation_type=?
                    """, Integer.class, user.id(), event);
        }

        int attemptCount(Scope scope, String subject) throws Exception {
            return db.queryForObject("SELECT attempt_count FROM face_rate_limit WHERE scope_key=?",
                    Integer.class, rateDigest(scope, subject));
        }

        byte[] rateDigest(Scope scope, String subject) throws Exception {
            var hmac = Mac.getInstance("HmacSHA256");
            hmac.init(rateKey);
            hmac.update("face-auth/rate-limit/v1\0".getBytes(StandardCharsets.US_ASCII));
            hmac.update(scope.name().getBytes(StandardCharsets.US_ASCII));
            hmac.update((byte) 0);
            return hmac.doFinal(subject.getBytes(StandardCharsets.UTF_8));
        }

        @Override
        public void close() {
            if (cleanup == null || !roleCreated) return; // H2 is discarded when its final connection closes.
            cleanup.executeWithoutResult(status -> {
                try {
                    var subjects = new ArrayList<>(List.of(missing, limited, padding + "ip"));
                    for (int i = 0; i < IP_MAX; i++) subjects.add(padding + i);
                    for (var user : users) {
                        subjects.add(user.name());
                        deleteRate(Scope.REAUTH_USER, Long.toString(user.id()));
                        deleteRate(Scope.REVOKE_USER, Long.toString(user.id()));
                        for (String table : List.of("face_challenge", "face_template", "face_consent_record",
                                "jwt_revocation", "operation_log")) {
                            db.update("DELETE FROM " + table + " WHERE user_id=?", user.id());
                        }
                        db.update("DELETE FROM sys_user WHERE user_id=? AND username=?", user.id(), user.name());
                    }
                    for (var subject : subjects) {
                        db.update("DELETE FROM face_challenge WHERE normalized_username=?", subject);
                        deleteRate(Scope.LOGIN_CHALLENGE_USER, subject);
                        deleteRate(Scope.LOGIN_ATTEMPT_USER, subject);
                    }
                    deleteRate(Scope.LOGIN_CHALLENGE_IP, "127.0.0.1");
                    deleteRate(Scope.LOGIN_ATTEMPT_IP, "127.0.0.1");
                    // Generic public failure audit records are not attributable to one run. Leave them intact.
                    db.update("DELETE FROM sys_role_permission WHERE role_id=?", keyBase);
                    db.update("DELETE FROM sys_role WHERE role_id=? AND role_code=?", keyBase, roleCode);
                } catch (Exception failure) {
                    throw new IllegalStateException("R08 dedicated fixture cleanup failed: "
                            + failure.getClass().getSimpleName());
                }
            });
        }

        private void deleteRate(Scope scope, String subject) throws Exception {
            db.update("DELETE FROM face_rate_limit WHERE scope_key=?", rateDigest(scope, subject));
        }
    }
    private static final class R08Node extends Node {
        private final ArrayBlockingQueue<JsonNode> controls = new ArrayBlockingQueue<>(1);
        private final String proof = Base64.getUrlEncoder().withoutPadding()
                .encodeToString(Base64.getDecoder().decode(secret()));
        private volatile JsonNode readyFields;
        private boolean mysqlR08;

        R08Node(String id) { super(id); }

        @Override String additionalStdin() { return proof + "\n"; }

        @Override HttpRequest.Builder instrument(HttpRequest.Builder request, boolean writes) {
            if (writes) request.header("X-D1-Operation-Id", UUID.randomUUID().toString());
            return request;
        }

        byte[] r08MysqlInput(FaceP1MySql84TestDb.D2Settings db, int inferencePort, FixtureKeys keys) throws IOException {
            var fields = new LinkedHashMap<String, Object>();
            fields.put("dbUrl", db.url());
            fields.put("dbUsername", db.username());
            fields.put("dbPassword", db.password());
            fields.put("expectedSchema", db.expectedSchema());
            fields.put("expectedServerUuid", db.expectedServerUuid());
            fields.put("expectedDatadir", db.expectedDatadir());
            fields.put("inferenceBaseUrl", "http://" + LOOPBACK + ":" + inferencePort);
            fields.put("inferenceToken", keys.inference());
            fields.put("jwtSecret", keys.jwt());
            fields.put("templateKeyVersion", "r08-test-key");
            fields.put("templateMasterKey", keys.template());
            fields.put("templatePreviousKeys", "");
            fields.put("rateLimitKey", keys.rateLimit());
            fields.put("consentVersion", FaceR08DualInstanceConsistencyTest.CONSENT);
            fields.put("modelBundleVersion", IsolatedBusinessHarnessMain.MODEL);
            fields.put("preprocessVersion", IsolatedBusinessHarnessMain.PREPROCESS);
            fields.put("policyVersion", IsolatedBusinessHarnessMain.POLICY);
            fields.put("nodeId", id());
            fields.put("proofKey", proof);
            fields.put("hikariMaxPoolSize", FaceR08DualInstanceConsistencyTest.POOL_SIZE);
            return (JSON.writeValueAsString(fields) + "\n").getBytes(StandardCharsets.UTF_8);
        }

        void startR08MySql(byte[] input) throws IOException {
            mysqlR08 = true;
            launch(child(IsolatedMySqlBusinessHarnessMain.class, true), input);
        }

        String instanceId() { return readyFields.path("instanceId").asText(); }

        String configDigest() { return readyFields.path("configDigest").asText(); }

        void assertIndependentProof(R08Node other) throws Exception {
            assertFalse(proof.equals(other.proof), "each node must have a different proof key");
            String nonce = Base64.getUrlEncoder().withoutPadding().encodeToString(Base64.getDecoder().decode(secret()));
            var request = HttpRequest.newBuilder(URI.create("http://" + LOOPBACK + ":" + port() + "/_d1/instance"))
                    .timeout(Duration.ofSeconds(4)).header("X-D1-Nonce", nonce).GET().build();
            var response = HTTP.send(request, HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(200, response.statusCode());
            var json = JSON.readTree(response.body());
            String profile = mysqlR08 ? "ISOLATED_MYSQL" : "ISOLATED_H2";
            assertEquals(instanceId(), json.path("instanceId").asText());
            assertEquals(pid(), json.path("pid").asLong());
            assertEquals(LOOPBACK, json.path("address").asText());
            assertEquals(port(), json.path("port").asInt());
            assertEquals(profile, json.path("profile").asText());
            assertEquals("NONE", json.path("operationState").asText());
            if (mysqlR08) {
                assertTrue(configDigest().matches("[a-f0-9]{64}"), "READY config digest is present");
                assertEquals(configDigest(), json.path("configDigest").asText());
            }
            var common = List.of(nonce, instanceId(), Long.toString(pid()), LOOPBACK, Integer.toString(port()), profile);
            String signed = (mysqlR08 ? "D2-HARNESS-V1" : "D1-HARNESS-V1") + "\n" + String.join("\n", common)
                    + (mysqlR08 ? "\n" + configDigest() : "") + "\n-\nNONE";
            var mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(Base64.getUrlDecoder().decode(proof), "HmacSHA256"));
            var expected = HexFormat.of().formatHex(mac.doFinal(signed.getBytes(StandardCharsets.UTF_8)));
            assertTrue(expected.equals(json.path("proof").asText()), "private node proof signature");
        }

        JsonNode pool() throws Exception {
            assertTrue(alive());
            sendLine("{\"op\":\"pool\"}");
            var observed = controls.poll(4, TimeUnit.SECONDS);
            assertTrue(observed != null && observed.path("ok").asBoolean(), "stdin pool observation acknowledged");
            return observed;
        }

        @Override void additionalMarker(String line) {
            if (mysqlR08 && line.matches("P2_D2_HARNESS_[A-Z_]+_FAILED")) startupFailed(line);
            if (!line.startsWith("{")) return;
            try {
                var marker = JSON.readTree(line);
                if ("R07A_CONTROL".equals(marker.path("status").asText())) {
                    controls.offer(marker);
                } else if ("READY".equals(marker.path("status").asText()) && id().equals(marker.path("nodeId").asText())
                        && pid() == marker.path("pid").asLong()) {
                    int published = FaceR06DualJvmTest.tcpPort(marker.path("port").asText());
                    if (published != 0 && readyFields == null) {
                        readyFields = marker;
                        publishPort(published);
                    }
                }
            } catch (IOException | IllegalArgumentException ignored) {
                // Only exact, sanitized control and READY records are consumed.
            }
        }

    }

        static void runH2(BufferedReader input, String id, NodeDatabase database, FixtureKeys keys,
                                     String inferenceOrigin, String storage) throws Exception {
            String proof = input.readLine();
            if (proof == null || !proof.matches("[A-Za-z0-9_-]{43}")) {
                throw new IllegalStateException("invalid private proof input");
            }
            IsolatedMySqlBusinessHarnessMain.configureNodeId(id);
            try (var instance = new IsolatedBusinessHarnessMain.HarnessInstance(Base64.getUrlDecoder().decode(proof))) {
                var app = new SpringApplication(PopulationMinitermApplication.class);
                app.addInitializers(ctx -> {
                    var env = ctx.getEnvironment();
                    FaceR06DualJvmTest.NodeMain.addSecrets(env, database, keys);
                    FaceR06DualJvmTest.NodeMain.verifyEnvironment(env, database, "org.h2.Driver", inferenceOrigin);
                    ctx.getBeanFactory().registerSingleton("r08H2Ready", instance.readinessRegistration());
                    ctx.getBeanFactory().registerSingleton("r08H2Proof", instance.registration());
                });
                try (var ctx = (ServletWebServerApplicationContext) app.run(
                        FaceR06DualJvmTest.NodeMain.appArgs(database, "org.h2.Driver", id, inferenceOrigin,
                                storage, true))) {
                    FaceR06DualJvmTest.NodeMain.verifyNode(ctx, id);
                    var pool = ctx.getBean("primaryDataSource", HikariDataSource.class);
                    if (ctx.containsBean("replicaDataSource")
                            || pool.getMaximumPoolSize() != FaceR08DualInstanceConsistencyTest.POOL_SIZE) {
                        throw new IllegalStateException("unexpected R08 H2 pool");
                    }
                    int port = ctx.getWebServer().getPort();
                    instance.ready(port);
                    System.out.println(JSON.writeValueAsString(Map.of("status", "READY", "nodeId", id,
                            "instanceId", instance.instanceId, "pid", instance.pid, "port", port)));
                    System.out.flush();
                    R07aBusinessHarnessControl.servePoolOnly(input, System.out, pool);
                }
            }
        }

}
