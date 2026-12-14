package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.error;
import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.upload;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.wjx871.population.auth.AuthService;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import com.wjx871.population.security.JwtAuthenticationFilter.VerifiedSession;
import com.wjx871.population.security.JwtService;
import com.wjx871.population.security.TokenRevocationService;
import java.util.Map;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.transaction.support.TransactionSynchronizationManager;

@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@SpringBootTest(properties = {
    "face.auth.template-key.version=r04-key-fixture",
    "face.auth.template-key.material=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "face.auth.rate-limit.key=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="
})
class FaceLifecycleIntegrationTest {
    private static final String STATUS = "/api/me/face/status";
    private static final String REAUTH = "/api/me/face/reauth";
    private static final String ENROLL = "/api/me/face/enroll";
    private static final String UPDATE = "/api/me/face/template/update";
    private static final String REVOKE = "/api/me/face/revoke";
    private static final String PASSWORD = "123456"; // existing synthetic H2 account
    private static final String CONSENT = "face-consent-v0.2";
    private static final String MODEL = "fixture-model";
    private static final String PREPROCESS = "fixture-preprocess";
    private static final String POLICY = "fixture-policy";

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired JdbcTemplate db;
    @Autowired JwtService jwt;
    @Autowired AuthService auth;
    @Autowired FaceAuthProperties properties;
    @Autowired PasswordEncoder passwords;
    @Autowired FaceTemplateCryptoService crypto;
    @Autowired TokenRevocationService revocations;
    @Autowired FaceLifecycleTxService transactions;
    @MockitoBean FaceInferenceClient inference;

    @BeforeEach
    void reset() {
        for (String table : new String[]{"face_consent_record", "face_challenge", "face_template", "face_rate_limit"}) {
            db.update("DELETE FROM " + table);
        }
        db.update("DELETE FROM operation_log WHERE module_name='FACE_AUTH'");
        properties.setEnabled(true);
        properties.setServiceAvailable(true);
        properties.setConsentVersion(CONSENT);
        when(inference.isConfigured()).thenReturn(true);
        when(inference.isReady()).thenReturn(true);
        doAnswer(ignored -> inferenceSuccess()).when(inference).analyze(anyString(), anyString(), anyList());
    }

    @AfterEach
    void disable() {
        properties.setEnabled(false);
        properties.setServiceAvailable(false);
        properties.setConsentVersion(CONSENT);
    }

    @Test
    void enrollmentUpdateRevocationAndReEnrollmentPreserveExactPublicSemantics() throws Exception {
        String token = token("viewer");
        JsonNode initial = data(submit(ENROLL, token, challenge(token, "ENROLL")).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("ACTIVE")));
        assertThat(statusData(token)).isEqualTo(initial);
        var first = active();
        assertThat(first.version()).isEqualTo(initial.get("templateVersion").asText());
        assertThat(first.rowVersion()).isZero();
        assertThat(first.ciphertext()).hasSize(512);
        assertThat(first.nonce()).hasSize(12);
        assertThat(first.tag()).hasSize(16);
        var plaintext = crypto.decrypt(new FaceTemplateCryptoService.Binding(1L, first.version(), MODEL, PREPROCESS, POLICY),
                new FaceTemplateCryptoService.EncryptedTemplate(first.ciphertext(), first.nonce(), first.tag(),
                        "r04-key-fixture", "v1"));
        assertThat(plaintext).containsExactly(unit());

        var updated = data(submit(UPDATE, token, challenge(token, "UPDATE")).andExpect(status().isOk()));
        assertThat(updated.get("enrolledAt")).isEqualTo(initial.get("enrolledAt"));
        assertThat(updated.get("templateVersion")).isNotEqualTo(initial.get("templateVersion"));
        var second = active();
        assertThat(second.id()).isEqualTo(first.id());
        assertThat(second.rowVersion()).isEqualTo(1);
        assertThat(second.nonce()).isNotEqualTo(first.nonce());

        var revoked = data(revoke(token, PASSWORD).andExpect(status().isOk()));
        assertThat(revoked.get("status").asText()).isEqualTo("REVOKED");
        assertThat(revoked.get("templateVersion").isNull()).isTrue();
        assertThat(revoked.get("enrolledAt").isNull()).isTrue();
        assertThat(revoked.get("updatedAt").isNull()).isTrue();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_template WHERE status='REVOKED' "
                + "AND embedding_ciphertext IS NULL AND aes_nonce IS NULL AND aes_tag IS NULL AND row_version=2",
                Integer.class)).isEqualTo(1);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_consent_record WHERE revoked_at IS NOT NULL",
                Integer.class)).isEqualTo(2);
        var again = data(revoke(token, PASSWORD).andExpect(status().isOk()));
        assertThat(again.get("revokedAt")).isEqualTo(revoked.get("revokedAt"));
        mvc.perform(get("/api/auth/me").header("Authorization", token)).andExpect(status().isOk());

        var reEnrolled = data(submit(ENROLL, token, challenge(token, "ENROLL")).andExpect(status().isOk()));
        assertThat(reEnrolled.get("templateVersion").asText()).isNotIn(first.version(), second.version());
        assertThat(reEnrolled.get("revokedAt").isNull()).isTrue();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_template", Integer.class)).isEqualTo(2);
        assertThat(db.queryForList("SELECT request_path FROM operation_log WHERE module_name='FACE_AUTH' "
                        + "AND operation_result='SUCCESS' ORDER BY log_id", String.class))
                .containsExactly(REAUTH, ENROLL, REAUTH, UPDATE, REVOKE, REVOKE, REAUTH, ENROLL);
        assertNoSensitiveAuditData();
    }

    @ParameterizedTest
    @ValueSource(strings = {"ENROLL", "UPDATE"})
    void concurrentChallengesForOneTemplateHaveExactlyOneWinner(String purpose) throws Exception {
        var token = token("viewer");
        if ("UPDATE".equals(purpose)) submit(ENROLL, token, challenge(token, "ENROLL")).andExpect(status().isOk());
        var first = challenge(token, purpose);
        var second = challenge(token, purpose);
        var barrier = new CyclicBarrier(2);
        doAnswer(ignored -> {
            var pass = inferenceSuccess();
            barrier.await(10, TimeUnit.SECONDS);
            return pass;
        }).when(inference).analyze(anyString(), anyString(), anyList());
        String path = "ENROLL".equals(purpose) ? ENROLL : UPDATE;
        var pool = Executors.newFixedThreadPool(2);
        try {
            var a = pool.submit(() -> submit(path, token, first));
            var b = pool.submit(() -> submit(path, token, second));
            var results = new ResultActions[]{a.get(20, TimeUnit.SECONDS), b.get(20, TimeUnit.SECONDS)};
            int winners = 0;
            for (var item : results) {
                if (item.andReturn().getResponse().getStatus() == 200) winners++;
                else error(item, 409, "TEMPLATE_CONFLICT");
            }
            assertThat(winners).isEqualTo(1);
        } finally {
            pool.shutdownNow();
        }
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_template WHERE status='ACTIVE'", Integer.class))
                .isEqualTo(1);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_challenge WHERE purpose=? AND status='CONSUMED'",
                Integer.class, purpose)).isEqualTo(2);
        assertThat(active().rowVersion()).isEqualTo("UPDATE".equals(purpose) ? 1 : 0);
    }

    @Test
    void inferenceFailureConsumesChallengeButLeavesOldUpdateBytesAndConsent() throws Exception {
        String token = token("viewer");
        submit(ENROLL, token, challenge(token, "ENROLL")).andExpect(status().isOk());
        var before = active();
        var challenger = challenge(token, "UPDATE");
        when(inference.analyze(anyString(), anyString(), anyList()))
                .thenThrow(new FaceAuthException(FaceErrorCode.LIVENESS_FAILED));
        error(submit(UPDATE, token, challenger), 422, "LIVENESS_FAILED");
        error(submit(UPDATE, token, challenger), 409, "CHALLENGE_INVALID");
        verify(inference, times(2)).analyze(anyString(), anyString(), anyList()); // enrollment plus one failing update
        assertThat(active()).usingRecursiveComparison().isEqualTo(before);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_consent_record", Integer.class)).isEqualTo(1);
        assertThat(db.queryForList("SELECT request_path FROM operation_log WHERE operation_type='FACE_UPDATE_FAILED'",
                String.class)).containsOnly(UPDATE);
        assertNoSensitiveAuditData();
    }

    @Test
    void consentChangesAfterInferenceAndVectorIsWiped() throws Exception {
        String token = token("viewer");
        var challenge = challenge(token, "ENROLL");
        var handedOff = new AtomicReference<float[]>();
        doAnswer(ignored -> {
            var result = inferenceSuccess();
            properties.setConsentVersion("face-consent-new-fixture");
            handedOff.set(result.embedding());
            return result;
        }).when(inference).analyze(anyString(), anyString(), anyList());
        error(submit(ENROLL, token, challenge), 409, "CONSENT_CHANGED");
        assertThat(handedOff.get()).containsOnly(0.0f);
        assertConsumedWithoutTemplate();
    }

    @Test
    void logoutDuringInferencePreventsCommit() throws Exception {
        var issued = jwt.createIssuedToken(auth.loadUser("viewer"));
        String token = "Bearer " + issued.token();
        String challenge = challenge(token, "ENROLL");
        doAnswer(ignored -> {
            var result = inferenceSuccess();
            revocations.revoke(issued.jti(), issued.expiresAt(), 1L);
            return result;
        }).when(inference).analyze(anyString(), anyString(), anyList());
        error(submit(ENROLL, token, challenge), 401, "AUTH_REQUIRED");
        mvc.perform(get(STATUS).header("Authorization", token)).andExpect(status().isUnauthorized());
        assertConsumedWithoutTemplate();
    }

    @ParameterizedTest
    @ValueSource(strings = {"ADMIN", "ACCOUNT_DISABLED", "ROLE_DISABLED"})
    void t2ChecksCurrentRoleAndAccountAfterInference(String change) throws Exception {
        String token = token("viewer");
        String challenge = challenge(token, "ENROLL");
        doAnswer(ignored -> {
            var result = inferenceSuccess();
            switch (change) {
                case "ADMIN" -> db.update("UPDATE sys_user SET role_id=3 WHERE user_id=1");
                case "ACCOUNT_DISABLED" -> db.update("UPDATE sys_user SET status='DISABLED' WHERE user_id=1");
                case "ROLE_DISABLED" -> db.update("UPDATE sys_role SET status='DISABLED' WHERE role_id=1");
                default -> throw new AssertionError();
            }
            return result;
        }).when(inference).analyze(anyString(), anyString(), anyList());
        try {
            error(submit(ENROLL, token, challenge), 403, "FACE_FORBIDDEN");
            assertConsumedWithoutTemplate();
        } finally {
            db.update("UPDATE sys_user SET role_id=1,status='ENABLED' WHERE user_id=1");
            db.update("UPDATE sys_role SET status='ENABLED' WHERE role_id=1");
        }
    }

    @Test
    void disabledOrUnconfiguredEnrollmentDoesNotConsume() throws Exception {
        String token = token("viewer");
        String challenge = challenge(token, "ENROLL");
        properties.setEnabled(false);
        error(submit(ENROLL, token, challenge), 503, "FACE_SERVICE_UNAVAILABLE");
        assertThat(db.queryForObject("SELECT status FROM face_challenge", String.class)).isEqualTo("ISSUED");
        properties.setEnabled(true);
        when(inference.isConfigured()).thenReturn(false);
        error(submit(ENROLL, token, challenge), 503, "FACE_SERVICE_UNAVAILABLE");
        assertThat(db.queryForObject("SELECT status FROM face_challenge", String.class)).isEqualTo("ISSUED");
        verify(inference, never()).analyze(anyString(), anyString(), anyList());
    }

    @Test
    void capturedFrameCapAppliesAfterConsumptionEvenIfCurrentPolicyAllowsMore() throws Exception {
        String token = token("viewer");
        String challenge;
        try {
            properties.setTargetFrames(3);
            properties.setMaxFrames(3);
            challenge = challenge(token, "ENROLL");
        } finally {
            properties.setTargetFrames(6);
            properties.setMaxFrames(8);
        }
        error(mvc.perform(upload(ENROLL, null, "frames", challenge, 4).header("Authorization", token)),
                413, "PAYLOAD_TOO_LARGE");
        assertConsumedWithoutTemplate();
        verify(inference, never()).analyze(anyString(), anyString(), anyList());
    }

    @Test
    void failedSuccessAuditRollsBackEachT2WithoutRevivingChallenges() throws Exception {
        String token = token("viewer");
        try {
            rejectSuccessfulAudit();
            error(submit(ENROLL, token, challenge(token, "ENROLL")), 503, "FACE_SERVICE_UNAVAILABLE");
            assertConsumedWithoutTemplate();
        } finally {
            allowSuccessfulAudit();
        }
        submit(ENROLL, token, challenge(token, "ENROLL")).andExpect(status().isOk());
        var before = active();
        try {
            db.update("DELETE FROM operation_log WHERE operation_type='FACE_ENROLL_SUCCESS'");
            rejectSuccessfulAudit();
            error(submit(UPDATE, token, challenge(token, "UPDATE")), 503, "FACE_SERVICE_UNAVAILABLE");
            error(revoke(token, PASSWORD), 503, "FACE_SERVICE_UNAVAILABLE");
            assertThat(active()).usingRecursiveComparison().isEqualTo(before);
            assertThat(db.queryForObject("SELECT COUNT(*) FROM face_consent_record WHERE revoked_at IS NULL",
                    Integer.class)).isEqualTo(1);
            assertThat(db.queryForObject("SELECT COUNT(*) FROM face_challenge WHERE status='CONSUMED'", Integer.class))
                    .isEqualTo(3);
            assertThat(db.queryForList("SELECT operation_type FROM operation_log WHERE module_name='FACE_AUTH' "
                    + "AND operation_result='FAILED' ORDER BY log_id", String.class))
                    .containsExactly("FACE_ENROLL_FAILED", "FACE_UPDATE_FAILED", "FACE_REVOKE_FAILED");
        } finally {
            allowSuccessfulAudit();
        }
    }

    @Test
    void revokePasswordIsNotTrimmedAndNoTemplateIsStillIdempotent() throws Exception {
        var original = db.queryForObject("SELECT password_hash FROM sys_user WHERE user_id=1", String.class);
        db.update("UPDATE sys_user SET password_hash=? WHERE user_id=1", passwords.encode("   "));
        try {
            String token = token("viewer");
            error(revoke(token, "  "), 422, "REAUTH_FAILED");
            mvc.perform(get(STATUS).header("Authorization", token)).andExpect(status().isOk());
            revoke(token, "   ").andExpect(status().isOk()).andExpect(jsonPath("$.data.status").value("NOT_ENROLLED"));
            assertThat(db.queryForObject("SELECT COUNT(*) FROM face_template", Integer.class)).isZero();
            verify(inference, never()).analyze(anyString(), anyString(), anyList());
        } finally {
            db.update("UPDATE sys_user SET password_hash=? WHERE user_id=1", original);
        }
    }

    @Test
    void revokeRechecksPasswordHashUnderLock() throws Exception {
        var user = auth.loadUser("viewer");
        var issued = jwt.createIssuedToken(user);
        var session = new VerifiedSession(issued.jti(), issued.issuedAt(), issued.expiresAt());
        var original = user.passwordHash();
        String token = "Bearer " + issued.token();
        submit(ENROLL, token, challenge(token, "ENROLL")).andExpect(status().isOk());
        var before = active();
        db.update("UPDATE sys_user SET password_hash=? WHERE user_id=1", passwords.encode("rotated-fixture"));
        try {
            assertThatThrownBy(() -> transactions.revoke(user, session, original))
                    .isInstanceOfSatisfying(FaceAuthException.class, e -> assertThat(e.code()).isEqualTo(FaceErrorCode.REAUTH_FAILED));
            assertThat(active()).usingRecursiveComparison().isEqualTo(before);
        } finally {
            db.update("UPDATE sys_user SET password_hash=? WHERE user_id=1", original);
        }
    }

    @Test
    void revokeRateLimitHasRetryHeaderAndLeavesJwtActive() throws Exception {
        String token = token("viewer");
        for (int i = 0; i < 5; i++) error(revoke(token, "wrong-fixture"), 422, "REAUTH_FAILED");
        error(revoke(token, PASSWORD), 429, "RATE_LIMITED").andExpect(header().exists("Retry-After"))
                .andExpect(jsonPath("$.data.retryAfterSeconds").isNumber());
        mvc.perform(get(STATUS).header("Authorization", token)).andExpect(status().isOk());
    }

    @Test
    void administratorCannotSubmitTemplatesEvenWithAChallengeAndEnabledInference() throws Exception {
        String token = token("admin");
        error(submit(ENROLL, token, "unused"), 403, "FACE_FORBIDDEN");
        error(submit(UPDATE, token, "unused"), 403, "FACE_FORBIDDEN");
        verify(inference, never()).analyze(anyString(), anyString(), anyList());
    }

    private void assertConsumedWithoutTemplate() {
        assertThat(db.queryForObject("SELECT status FROM face_challenge", String.class)).isEqualTo("CONSUMED");
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_template", Integer.class)).isZero();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_consent_record", Integer.class)).isZero();
    }

    private void assertNoSensitiveAuditData() {
        assertThat(db.queryForObject("SELECT COUNT(*) FROM operation_log WHERE module_name='FACE_AUTH' "
                + "AND (ip_address IS NOT NULL OR user_agent IS NOT NULL OR detail IS NOT NULL OR error_message IS NOT NULL "
                + "OR target_table IS NOT NULL OR target_id IS NOT NULL OR request_method <> 'POST')", Integer.class)).isZero();
    }

    private void rejectSuccessfulAudit() {
        db.execute("ALTER TABLE operation_log ADD CONSTRAINT ck_r04_test_audit CHECK "
                + "(operation_type NOT IN ('FACE_ENROLL_SUCCESS','FACE_UPDATE_SUCCESS','FACE_REVOKE_SUCCESS'))");
    }

    private void allowSuccessfulAudit() {
        db.execute("ALTER TABLE operation_log DROP CONSTRAINT IF EXISTS ck_r04_test_audit");
    }

    private String token(String username) {
        return "Bearer " + jwt.createToken(auth.loadUser(username));
    }

    private String challenge(String token, String purpose) throws Exception {
        var body = json.writeValueAsString(Map.of("purpose", purpose, "currentPassword", PASSWORD, "consentAccepted",
                true, "consentVersion", properties.getConsentVersion()));
        return data(mvc.perform(post(REAUTH).header("Authorization", token)
                .contentType(MediaType.APPLICATION_JSON).content(body)).andExpect(status().isOk()))
                .get("challengeId").asText();
    }

    private ResultActions submit(String path, String token, String challenge) throws Exception {
        return mvc.perform(upload(path, null, "frames", challenge).header("Authorization", token));
    }

    private ResultActions revoke(String token, String password) throws Exception {
        return mvc.perform(post(REVOKE).header("Authorization", token).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsString(Map.of("currentPassword", password))));
    }

    private JsonNode statusData(String token) throws Exception {
        return data(mvc.perform(get(STATUS).header("Authorization", token)).andExpect(status().isOk()));
    }

    private JsonNode data(ResultActions response) throws Exception {
        return json.readTree(response.andReturn().getResponse().getContentAsByteArray()).get("data");
    }

    private Stored active() {
        return db.queryForObject("SELECT template_id,template_version,row_version,embedding_ciphertext,aes_nonce,aes_tag "
                + "FROM face_template WHERE active_user_id=1", (rs, i) -> new Stored(rs.getLong(1), rs.getString(2),
                        rs.getLong(3), rs.getBytes(4), rs.getBytes(5), rs.getBytes(6)));
    }

    private record Stored(long id, String version, long rowVersion, byte[] ciphertext, byte[] nonce, byte[] tag) {}

    private static float[] unit() {
        float[] vector = new float[128];
        vector[0] = 1.0f;
        return vector;
    }

    private static FaceInferenceResult inferenceSuccess() {
        assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
        assertThat(TransactionSynchronizationManager.getResourceMap()).isEmpty();
        return new FaceInferenceResult(MODEL, PREPROCESS, POLICY, unit());
    }
}
