package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.error;
import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.upload;
import static java.util.concurrent.TimeUnit.SECONDS;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import com.wjx871.population.faceauth.inference.HttpFaceInferenceClient;
import com.zaxxer.hikari.HikariDataSource;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/** Isolated H2 synchronization tests; no claim about real InnoDB locks. */
@SpringBootTest(properties = {
    "spring.datasource.url=jdbc:h2:mem:r06-face-race-${random.uuid};MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
    "spring.datasource.hikari.maximum-pool-size=4",
    "spring.datasource.hikari.connection-timeout=3000",
    "population.datasource.replica.enabled=false",
    "population.redis.enabled=false",
    "security.jwt.revocation.mode=DURABLE_DB_REQUIRED",
    "security.jwt.revocation.allow-zero-cutoff-for-test=true",
    "security.jwt.revocation.cleanup-interval=PT1H",
    "face.auth.enabled=true",
    "face.auth.service-available=true",
    "face.auth.template-key.version=r06-race-test",
    "face.auth.template-key.material=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "face.auth.rate-limit.key=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="
})
@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@Import(FaceR06ConnectionProbe.Config.class)
class FaceR06TransactionRaceTest extends FaceTransactionRaceContract {
    @Override
    Actors prepareFixture() {
        db.update("UPDATE jwt_revocation_checkpoint SET min_valid_iat_epoch_ms=0");
        db.update("UPDATE sys_user SET role_id=1, status='ENABLED' WHERE user_id=1");
        db.update("UPDATE sys_role SET status='ENABLED' WHERE role_id=1");
        for (String table : List.of("jwt_revocation", "face_challenge", "face_template", "face_rate_limit", "face_consent_record")) {
            db.update("DELETE FROM " + table);
        }
        db.update("DELETE FROM operation_log WHERE module_name='FACE_AUTH'");
        return new Actors("viewer", "approver", "123456", 1, 1, 3);
    }
}

/** Identical synchronization and outcome assertions for the two database lanes. */
abstract class FaceTransactionRaceContract {
    private static final String CHALLENGE = "/api/auth/face/challenge";
    private static final String LOGIN = "/api/auth/face/login";
    private static final String ENROLL = "/api/me/face/enroll";
    private static final String UPDATE = "/api/me/face/template/update";
    private static final String REAUTH = "/api/me/face/reauth";
    private static final String REVOKE = "/api/me/face/revoke";
    private static final String ME = "/api/auth/me";
    private static final String LOGOUT = "/api/auth/logout";
    static final int WAIT = 15;

    record Actors(String viewer, String approver, String password, long viewerId, long viewerRoleId, long adminRoleId) {}

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired JdbcTemplate db;
    @Autowired FaceAuthProperties properties;
    @Autowired @Qualifier("primaryDataSource") HikariDataSource primary;
    @Autowired FaceR06ConnectionProbe checkpoint;
    @MockitoBean FaceInferenceClient inference;
    private ExecutorService workers;
    private String baseConsent;
    private Actors actors;

    abstract Actors prepareFixture();

    void restoreFixture() {}

    JdbcTemplate challengeObserver() { return db; }

    long auditStart() { return 0; }

    @BeforeEach
    void reset() throws Exception {
        workers = Executors.newFixedThreadPool(3);
        baseConsent = properties.getConsentVersion();
        actors = prepareFixture();
        when(inference.isConfigured()).thenReturn(true);
        when(inference.isReady()).thenReturn(true);
        doAnswer(call -> pass()).when(inference).analyze(anyString(), anyString(), anyList());
    }

    @AfterEach
    void stopWorkers() throws InterruptedException {
        workers.shutdownNow();
        assertThat(workers.awaitTermination(WAIT, SECONDS)).as("race workers terminated").isTrue();
        properties.setConsentVersion(baseConsent);
        try {
            assertThat(activeConnections()).isZero();
        } finally {
            restoreFixture();
        }
    }

    @Test
    void concurrentChallengeHasExactlyOneInferenceAndOneLogin() throws Exception {
        enroll(actors.viewer());
        String id = loginChallenge(actors.viewer());
        var start = new CyclicBarrier(3);
        var completions = new ExecutorCompletionService<ResultActions>(workers);
        try (Gate gate = pauseNext("LOGIN")) {
            for (int i = 0; i < 2; i++) completions.submit(() -> {
                start.await(WAIT, SECONDS);
                return faceLogin(actors.viewer(), id);
            });
            start.await(WAIT, SECONDS);
            gate.awaitReached();
            var loser = completions.poll(WAIT, SECONDS);
            assertThat(loser).as("second consumer returned while winner is in inference").isNotNull();
            error(loser.get(), 409, "CHALLENGE_INVALID");
            assertThat(challengeState(id)).isEqualTo("CONSUMED");
            gate.release();
            var winner = completions.poll(WAIT, SECONDS);
            assertThat(winner).isNotNull();
            winner.get().andExpect(status().isOk()).andExpect(jsonPath("$.data.token").isNotEmpty());
            assertThat(gate.calls.get()).isEqualTo(1);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"REVOKE", "UPDATE", "ADMIN", "DISABLE_USER", "DISABLE_ROLE", "WATERMARK"})
    void committedChangeDuringLoginInferenceWins(String change) throws Exception {
        String actor = enroll(actors.viewer());
        String id = loginChallenge(actors.viewer());
        try (Gate gate = pauseNext("LOGIN")) {
            var pending = workers.submit(() -> faceLogin(actors.viewer(), id));
            gate.awaitReached();
            assertThat(activeConnections()).as("T1 connection returned while LOGIN waits for inference").isZero();
            assertThat(challengeState(id)).isEqualTo("CONSUMED");
            switch (change) {
                case "REVOKE" -> revoke(actor).andExpect(status().isOk());
                case "UPDATE" -> self(UPDATE, actor, reauth(actor, "UPDATE")).andExpect(status().isOk());
                case "ADMIN" -> assertThat(db.update("UPDATE sys_user SET role_id=? WHERE user_id=?", actors.adminRoleId(), actors.viewerId())).isEqualTo(1);
                case "DISABLE_USER" -> assertThat(db.update("UPDATE sys_user SET status='DISABLED' WHERE user_id=?", actors.viewerId()))
                        .isEqualTo(1);
                case "DISABLE_ROLE" -> assertThat(db.update("UPDATE sys_role SET status='DISABLED' WHERE role_id=?", actors.viewerRoleId()))
                        .isEqualTo(1);
                // Advance into the future so the current signing attempt cannot meet the durable preflight.
                case "WATERMARK" -> assertThat(db.update("UPDATE jwt_revocation_checkpoint SET min_valid_iat_epoch_ms=? "
                        + "WHERE checkpoint_key='GLOBAL_JWT_CUTOFF'",
                        Instant.now().plusSeconds(60).toEpochMilli())).isEqualTo(1);
                default -> throw new AssertionError(change);
            }
            gate.release();
            var response = pending.get(WAIT, SECONDS);
            if ("WATERMARK".equals(change)) error(response, 503, "FACE_SERVICE_UNAVAILABLE");
            else error(response, 401, "FACE_AUTH_FAILED");
            response.andExpect(jsonPath("$.data.token").doesNotExist());
            error(faceLogin(actors.viewer(), id), 409, "CHALLENGE_INVALID");
        }
        assertThat(successAudit()).doesNotContain("FACE_LOGIN_SUCCESS");
    }

    @Test
    void faceLoginCommittedFirstSurvivesRevokeButLogoutAndUserDisableStillApply() throws Exception {
        String actor = enroll(actors.viewer());
        String first = loginToken(actors.viewer());
        String second = loginToken(actors.viewer());
        revoke(actor).andExpect(status().isOk());
        mvc.perform(get(ME).header("Authorization", first)).andExpect(status().isOk());
        mvc.perform(get(ME).header("Authorization", second)).andExpect(status().isOk());
        mvc.perform(post(LOGOUT).header("Authorization", first)).andExpect(status().isOk());
        mvc.perform(get(ME).header("Authorization", first)).andExpect(status().isUnauthorized());
        mvc.perform(get(ME).header("Authorization", second)).andExpect(status().isOk());
        db.update("UPDATE sys_user SET status='DISABLED' WHERE user_id=?", actors.viewerId());
        assertThat(mvc.perform(get(ME).header("Authorization", second)).andReturn().getResponse().getStatus())
                .isIn(401, 403);
    }

    @Test
    void physicalInferenceHttpWaitHoldsNoPrimaryConnection() throws Exception {
        enroll(actors.viewer());
        String id = loginChallenge(actors.viewer());
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        try (var gate = new Gate()) {
            server.createContext("/internal/v1/face/analyze", exchange -> {
                try (exchange) {
                    exchange.getRequestBody().readNBytes(8192);
                    gate.reached.countDown();
                    if (gate.resume.await(WAIT, SECONDS)) exchange.sendResponseHeaders(503, -1);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            });
            server.start();
            var client = new HttpFaceInferenceClient("http://127.0.0.1:" + server.getAddress().getPort(),
                    "r06-test-internal", "1500", "10000", "r06-test-model", "r06-test-preprocess", "r06-test-policy");
            assertThat(client.isConfigured()).isTrue();
            doAnswer(call -> {
                assertThat(TransactionSynchronizationManager.getResourceMap()).isEmpty();
                return client.analyze(call.getArgument(0), call.getArgument(1), call.getArgument(2));
            }).when(inference).analyze(anyString(), anyString(), anyList());
            var pending = workers.submit(() -> faceLogin(actors.viewer(), id));
            gate.awaitReached();
            assertThat(pending.isDone()).isFalse();
            assertThat(activeConnections()).isZero();
            assertThat(challengeState(id)).isEqualTo("CONSUMED");
            gate.release();
            error(pending.get(WAIT, SECONDS), 503, "FACE_SERVICE_UNAVAILABLE");
            error(faceLogin(actors.viewer(), id), 409, "CHALLENGE_INVALID");
            System.out.println("R06_HTTP_POOL loopback provider blocked, primary-active=0, T1=CONSUMED");
        } finally {
            server.stop(0);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"ENROLL:LOGOUT", "ENROLL:ADMIN", "ENROLL:CONSENT", "ENROLL:OTHER_ENROLL",
            "UPDATE:REVOKE", "UPDATE:OTHER_UPDATE", "UPDATE:LOGOUT", "UPDATE:ADMIN", "UPDATE:CONSENT"})
    void committedChangeDuringSelfInferenceWinsAndCannotUndoT1(String scenario) throws Exception {
        String[] parts = scenario.split(":");
        String purpose = parts[0];
        String change = parts[1];
        boolean enrollment = "ENROLL".equals(purpose);
        String path = enrollment ? ENROLL : UPDATE;
        String actor = enrollment ? passwordLogin(actors.viewer()) : enroll(actors.viewer());
        String id = reauth(actor, purpose);
        try (Gate gate = pauseNext(purpose)) {
            var pending = workers.submit(() -> self(path, actor, id));
            gate.awaitReached();
            assertThat(activeConnections()).as("T1 connection returned while self inference waits").isZero();
            assertThat(challengeState(id)).isEqualTo("CONSUMED");
            switch (change) {
                case "REVOKE" -> revoke(actor).andExpect(status().isOk());
                case "OTHER_UPDATE", "OTHER_ENROLL" -> self(path, actor, reauth(actor, purpose)).andExpect(status().isOk());
                case "LOGOUT" -> mvc.perform(post(LOGOUT).header("Authorization", actor)).andExpect(status().isOk());
                case "ADMIN" -> assertThat(db.update("UPDATE sys_user SET role_id=? WHERE user_id=?", actors.adminRoleId(), actors.viewerId())).isEqualTo(1);
                case "CONSENT" -> properties.setConsentVersion("r06-new-consent-fixture");
                default -> throw new AssertionError(change);
            }
            String versionAtRelease = activeVersion();
            gate.release();
            var result = pending.get(WAIT, SECONDS);
            switch (change) {
                case "LOGOUT" -> error(result, 401, "AUTH_REQUIRED");
                case "ADMIN" -> error(result, 403, "FACE_FORBIDDEN");
                case "CONSENT" -> error(result, 409, "CONSENT_CHANGED");
                default -> error(result, 409, "TEMPLATE_CONFLICT");
            }
            assertThat(activeVersion()).isEqualTo(versionAtRelease);
            assertThat(challengeState(id)).isEqualTo("CONSUMED");
            if ("LOGOUT".equals(change)) {
                self(path, actor, id).andExpect(status().isUnauthorized());
            } else {
                if ("ADMIN".equals(change)) db.update("UPDATE sys_user SET role_id=? WHERE user_id=?", actors.viewerRoleId(), actors.viewerId());
                error(self(path, actor, id), 409, "CHALLENGE_INVALID");
            }
        }
    }

    @Test
    void simultaneousUpdateRevokeAndLoginHaveAnExplainableCommitOrder() throws Exception {
        String actor = enroll(actors.viewer());
        String loginId = loginChallenge(actors.viewer());
        String updateId = reauth(actor, "UPDATE");
        var release = new CyclicBarrier(3);
        var arrived = new CountDownLatch(2);
        doAnswer(call -> {
            var result = pass();
            arrived.countDown();
            release.await(WAIT, SECONDS);
            return result;
        }).when(inference).analyze(anyString(), anyString(), anyList());
        var login = workers.submit(() -> faceLogin(actors.viewer(), loginId));
        var update = workers.submit(() -> self(UPDATE, actor, updateId));
        assertThat(arrived.await(WAIT, SECONDS)).isTrue();
        assertThat(activeConnections()).isZero();
        var revoke = workers.submit(() -> {
            release.await(WAIT, SECONDS);
            return revoke(actor);
        });
        revoke.get(WAIT, SECONDS).andExpect(status().isOk()).andExpect(jsonPath("$.data.status").value("REVOKED"));
        var loginResponse = login.get(WAIT, SECONDS);
        var updateResponse = update.get(WAIT, SECONDS);
        boolean signed = loginResponse.andReturn().getResponse().getStatus() == 200;
        boolean updated = updateResponse.andReturn().getResponse().getStatus() == 200;
        if (!signed) error(loginResponse, 401, "FACE_AUTH_FAILED");
        if (!updated) error(updateResponse, 409, "TEMPLATE_CONFLICT");
        var ordered = new ArrayList<String>();
        ordered.add("FACE_ENROLL_SUCCESS");
        if (signed) ordered.add("FACE_LOGIN_SUCCESS");
        if (updated) ordered.add("FACE_UPDATE_SUCCESS");
        ordered.add("FACE_REVOKE_SUCCESS");
        assertThat(successAudit()).containsExactlyElementsOf(ordered);
        assertThat(activeVersion()).isNull();
        assertThat(challengeState(loginId)).isEqualTo("CONSUMED");
        assertThat(challengeState(updateId)).isEqualTo("CONSUMED");
        if (signed) mvc.perform(get(ME).header("Authorization", bearer(data(loginResponse)))).andExpect(status().isOk());
    }

    @Test
    void fourPoolSlotsCoverTwoConcurrentT2AndTheirSuspendedRevocationReads() throws Exception {
        enroll(actors.viewer());
        enroll(actors.approver()); // Different accounts and roles let both T2s reach the read barrier.
        String first = loginChallenge(actors.viewer());
        String second = loginChallenge(actors.approver());
        var a = workers.submit(() -> checkpoint.observe(() -> faceLogin(actors.viewer(), first)));
        var b = workers.submit(() -> checkpoint.observe(() -> faceLogin(actors.approver(), second)));
        a.get(WAIT, SECONDS).andExpect(status().isOk());
        b.get(WAIT, SECONDS).andExpect(status().isOk());
        assertThat(checkpoint.maximum.get()).isEqualTo(4);
        assertThat(checkpoint.reads.get()).isEqualTo(2);
        assertThat(activeConnections()).isZero();
        System.out.println("R06_POOL t2=2 suspended-authoritative-reads=2 active-at-barrier=4 active-after=0");
    }

    private Gate pauseNext(String purpose) throws Exception {
        var gate = new Gate();
        doAnswer(call -> {
            if (purpose.equals(call.getArgument(0)) && gate.calls.incrementAndGet() == 1) {
                gate.reached.countDown();
                assertThat(gate.resume.await(WAIT, SECONDS)).as("inference barrier released").isTrue();
            }
            return pass();
        }).when(inference).analyze(anyString(), anyString(), anyList());
        return gate;
    }

    private static final class Gate implements AutoCloseable {
        final AtomicInteger calls = new AtomicInteger();
        final CountDownLatch reached = new CountDownLatch(1);
        final CountDownLatch resume = new CountDownLatch(1);
        void awaitReached() throws InterruptedException {
            assertThat(reached.await(WAIT, SECONDS)).as("inference barrier reached").isTrue();
        }
        void release() { resume.countDown(); }
        @Override public void close() { release(); }
    }

    private int activeConnections() { return primary.getHikariPoolMXBean().getActiveConnections(); }

    private static FaceInferenceResult pass() {
        assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
        assertThat(TransactionSynchronizationManager.getResourceMap()).isEmpty();
        var vector = new float[128];
        vector[0] = 1f;
        return new FaceInferenceResult("r06-test-model", "r06-test-preprocess", "r06-test-policy", vector);
    }

    private String challengeState(String id) throws Exception {
        var hash = MessageDigest.getInstance("SHA-256").digest(id.getBytes(StandardCharsets.UTF_8));
        return challengeObserver().queryForObject("SELECT status FROM face_challenge WHERE challenge_id_hash=?", String.class, hash);
    }

    private String activeVersion() {
        return db.queryForList("SELECT template_version FROM face_template WHERE active_user_id=?", String.class, actors.viewerId())
                .stream().findFirst().orElse(null);
    }

    private List<String> successAudit() {
        return db.queryForList("SELECT operation_type FROM operation_log WHERE module_name='FACE_AUTH' AND "
                + "operation_type IN ('FACE_ENROLL_SUCCESS','FACE_LOGIN_SUCCESS','FACE_UPDATE_SUCCESS',"
                + "'FACE_REVOKE_SUCCESS') AND log_id>? ORDER BY log_id", String.class, auditStart());
    }

    private String enroll(String username) throws Exception {
        String token = passwordLogin(username);
        self(ENROLL, token, reauth(token, "ENROLL")).andExpect(status().isOk());
        return token;
    }

    private String passwordLogin(String username) throws Exception {
        return bearer(data(mvc.perform(post("/api/auth/login").contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("username", username, "password", actors.password()))))
                .andExpect(status().isOk())));
    }

    private String loginChallenge(String username) throws Exception {
        return data(mvc.perform(post(CHALLENGE).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("username", username)))).andExpect(status().isOk()))
                .path("challengeId").asText();
    }

    private String loginToken(String username) throws Exception {
        return bearer(data(faceLogin(username, loginChallenge(username)).andExpect(status().isOk())));
    }

    private ResultActions faceLogin(String username, String id) throws Exception {
        return mvc.perform(upload(LOGIN, username, "frames", id));
    }

    private String reauth(String token, String purpose) throws Exception {
        return data(mvc.perform(post(REAUTH).header("Authorization", token).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("purpose", purpose, "currentPassword", actors.password(),
                        "consentAccepted", true, "consentVersion", properties.getConsentVersion()))))
                .andExpect(status().isOk())).path("challengeId").asText();
    }

    private ResultActions self(String path, String token, String id) throws Exception {
        return mvc.perform(upload(path, null, "frames", id).header("Authorization", token));
    }

    private ResultActions revoke(String token) throws Exception {
        return mvc.perform(post(REVOKE).header("Authorization", token).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("currentPassword", actors.password()))));
    }

    private JsonNode data(ResultActions response) throws Exception {
        return json.readTree(response.andReturn().getResponse().getContentAsByteArray()).path("data");
    }

    private static String bearer(JsonNode login) { return "Bearer " + login.path("token").asText(); }
}
