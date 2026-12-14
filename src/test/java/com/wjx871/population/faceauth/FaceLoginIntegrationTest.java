package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.error;
import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.upload;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.inOrder;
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
import com.wjx871.population.faceauth.challenge.FaceChallengeTxService;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import com.wjx871.population.security.JwtService;
import com.wjx871.population.security.RevocationStoreUnavailableException;
import com.wjx871.population.security.TokenRevocationService;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.time.LocalDateTime;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.transaction.support.TransactionSynchronizationManager;

@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@ExtendWith(OutputCaptureExtension.class)
@SpringBootTest(properties = {
    "spring.datasource.url=jdbc:h2:mem:r05-face-login-${random.uuid};MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
    "face.auth.template-key.version=r05-test-key",
    "face.auth.template-key.material=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "face.auth.rate-limit.key=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="
})
class FaceLoginIntegrationTest {
    private static final String CHALLENGE = "/api/auth/face/challenge";
    private static final String LOGIN = "/api/auth/face/login";
    private static final String MODEL = "r05-test-model";
    private static final String PREPROCESS = "r05-test-preprocess";
    private static final String POLICY = "r05-test-policy";
    private static final LocalDateTime LAST_LOGIN_BEFORE = LocalDateTime.parse("2000-01-01T00:00:00");
    private static final String IP_BEFORE = "192.0.2.1";
    private static final String TEST_SECRET = "r05-private-inference-failure-marker";
    private static final String UNKNOWN = "fixture-unknown";

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired JdbcTemplate db;
    @Autowired FaceAuthProperties properties;
    @Autowired FaceTemplateCryptoService crypto;
    @Autowired FaceChallengeTxService challenges;
    @MockitoBean FaceInferenceClient inference;
    @MockitoSpyBean JwtService jwt;
    @MockitoSpyBean TokenRevocationService revocations;

    @BeforeEach
    void reset() {
        db.update("DELETE FROM face_challenge");
        db.update("DELETE FROM face_template");
        db.update("DELETE FROM face_rate_limit");
        db.update("DELETE FROM operation_log WHERE module_name='FACE_AUTH'");
        db.update("UPDATE sys_user SET last_login_time=?, last_login_ip=?", LAST_LOGIN_BEFORE, IP_BEFORE);
        properties.setEnabled(true);
        properties.setServiceAvailable(true);
        when(inference.isConfigured()).thenReturn(true);
        when(inference.isReady()).thenReturn(true);
        doAnswer(call -> {
            assertNoTransaction();
            return result(0);
        }).when(inference).analyze(anyString(), anyString(), anyList());
    }

    @AfterEach
    void restoreSettings() {
        properties.setEnabled(false);
        properties.setServiceAvailable(false);
    }

    @Test
    void faceAndPasswordIssueTheSameUserContractAndShareProtectedRoutesAndLogout() throws Exception {
        seedActive(7L, MODEL, PREPROCESS, POLICY);
        var password = data(mvc.perform(post("/api/auth/login").contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("username", "approver", "password", "123456"))))
                .andExpect(status().isOk()));
        db.update("UPDATE sys_user SET last_login_time=?, last_login_ip=? WHERE user_id=7",
                LAST_LOGIN_BEFORE, IP_BEFORE);
        var challenge = challenge(" approver ");
        AtomicReference<float[]> observed = new AtomicReference<>();
        doAnswer(call -> {
            assertNoTransaction();
            assertThat(call.<String>getArgument(0)).isEqualTo("LOGIN");
            assertThat(call.<String>getArgument(1)).isEqualTo(challenge.action());
            assertThat(call.<java.util.List<byte[]>>getArgument(2)).hasSize(3);
            assertThat(challengeStatus(challenge.id())).isEqualTo("CONSUMED");
            var pass = result(0);
            observed.set(pass.embedding());
            return pass;
        }).when(inference).analyze(anyString(), anyString(), anyList());
        var face = data(submit("approver", challenge.id()).andExpect(status().isOk()));
        assertThat(face.propertyStream().map(Map.Entry::getKey).toList())
                .containsExactlyInAnyOrder("token", "tokenType", "expiresIn", "user");
        assertThat(face.path("tokenType").asText()).isEqualTo("Bearer");
        assertThat(face.path("expiresIn")).isEqualTo(password.path("expiresIn"));
        assertThat(face.path("user")).isEqualTo(password.path("user"));
        assertThat(face.path("user").path("roleCode").asText()).isEqualTo("APPROVER");
        assertThat(face.path("user").path("dataScope").asText()).isEqualTo("REGION");
        assertThat(face.path("user").path("permissions").isEmpty()).isFalse();
        var passwordToken = password.path("token").asText();
        var faceToken = face.path("token").asText();
        assertThat(jwt.parseClaims(faceToken).getSubject()).isEqualTo("approver");
        assertThat(jwt.parseClaims(faceToken).getId()).isNotEqualTo(jwt.parseClaims(passwordToken).getId());
        assertThat(observed.get()).containsOnly(0.0f);
        assertThat(lastLogin(7)).isAfter(LAST_LOGIN_BEFORE);
        assertThat(db.queryForObject("SELECT last_login_ip FROM sys_user WHERE user_id=7", String.class)).isNull();
        assertThat(data(mvc.perform(get("/api/auth/me").header("Authorization", bearer(faceToken)))
                .andExpect(status().isOk()))).isEqualTo(face.path("user"));
        assertThat(data(mvc.perform(get("/api/persons").header("Authorization", bearer(faceToken)))
                .andExpect(status().isOk()))).isEqualTo(data(mvc.perform(get("/api/persons")
                        .header("Authorization", bearer(passwordToken))).andExpect(status().isOk())));
        var tokens = inOrder(revocations, jwt);
        tokens.verify(revocations).requireLoginStore();
        tokens.verify(jwt).createIssuedToken(any());
        tokens.verify(revocations).verifyIssuedTokenNotSuperseded(any(Instant.class));
        tokens.verify(revocations).requireLoginStore();
        tokens.verify(jwt).createIssuedToken(any());
        tokens.verify(revocations).verifyIssuedTokenNotSuperseded(any(Instant.class));
        mvc.perform(post("/api/auth/logout").header("Authorization", bearer(faceToken))).andExpect(status().isOk());
        mvc.perform(get("/api/auth/me").header("Authorization", bearer(faceToken))).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/auth/me").header("Authorization", bearer(passwordToken))).andExpect(status().isOk());
        assertThat(db.queryForList("SELECT user_id FROM operation_log WHERE operation_type='FACE_LOGIN_SUCCESS'",
                Long.class)).containsExactly(7L);
        assertRedactedAudit();
    }

    @ParameterizedTest
    @ValueSource(strings = {"unknown", "unenrolled", "revoked", "disabled", "disabled-role", "admin"})
    void previouslyIssuedUnboundChallengesStillFailAfterInference(String state) throws Exception {
        String username = switch (state) {
            case "unknown" -> UNKNOWN;
            case "disabled", "disabled-role", "admin" -> state;
            default -> "viewer";
        };
        switch (state) {
            case "revoked" -> {
                seedActive(1, MODEL, PREPROCESS, POLICY);
                revokeTemplate(1);
            }
            case "disabled" -> seedActive(4, MODEL, PREPROCESS, POLICY);
            case "disabled-role" -> seedActive(5, MODEL, PREPROCESS, POLICY);
            case "admin" -> seedActive(3, MODEL, PREPROCESS, POLICY);
            default -> { }
        }
        var challenge = challenges.issueLoginChallenge(username, null, null);
        assertNoToken(submit(username, challenge.challengeId()), 401, "FACE_AUTH_FAILED");
        assertThat(challengeStatus(challenge.challengeId())).isEqualTo("CONSUMED");
        verify(inference, times(1)).analyze(anyString(), anyString(), anyList());
        assertSingleFailedAudit();
    }

    @Test
    void differentEmbeddingDoesNotSignAndConsumesChallenge() throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        var challenge = challenge("viewer");
        FaceInferenceResult different = result(1);
        when(inference.analyze(anyString(), anyString(), anyList())).thenReturn(different);
        assertNoToken(submit("viewer", challenge.id()), 401, "FACE_AUTH_FAILED");
        assertThat(different.embedding()).containsOnly(0.0f);
        assertNoToken(submit("viewer", challenge.id()), 409, "CHALLENGE_INVALID");
        assertThat(lastLogin(1)).isEqualTo(LAST_LOGIN_BEFORE);
        assertThat(challengeStatus(challenge.id())).isEqualTo("CONSUMED");
        verify(inference, times(1)).analyze(anyString(), anyString(), anyList());
    }

    @ParameterizedTest
    @ValueSource(strings = {"model", "preprocess", "policy"})
    void incompatibleModelVersionsDoNotSign(String version) throws Exception {
        seedActive(1, "model".equals(version) ? "older" : MODEL,
                "preprocess".equals(version) ? "older" : PREPROCESS,
                "policy".equals(version) ? "older" : POLICY);
        var challenge = challenge("viewer");
        assertNoToken(submit("viewer", challenge.id()), 401, "FACE_AUTH_FAILED");
        assertThat(challengeStatus(challenge.id())).isEqualTo("CONSUMED");
        assertSingleFailedAudit();
    }

    @ParameterizedTest
    @ValueSource(strings = {"replace", "revoke", "disable-account", "disable-role", "promote"})
    void templateOrIdentityChangesWhileInferenceRunsPreventSignIn(String change) throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        var challenge = challenge("viewer");
        doAnswer(call -> {
            assertNoTransaction();
            assertThat(challengeStatus(challenge.id())).isEqualTo("CONSUMED");
            switch (change) {
                case "replace" -> {
                    revokeTemplate(1);
                    seedActive(1, MODEL, PREPROCESS, POLICY);
                }
                case "revoke" -> revokeTemplate(1);
                case "disable-account" -> db.update("UPDATE sys_user SET status='DISABLED' WHERE user_id=1");
                case "disable-role" -> db.update("UPDATE sys_role SET status='DISABLED' WHERE role_id=1");
                case "promote" -> db.update("UPDATE sys_user SET role_id=3 WHERE user_id=1");
                default -> throw new AssertionError();
            }
            return result(0);
        }).when(inference).analyze(anyString(), anyString(), anyList());
        try {
            assertNoToken(submit("viewer", challenge.id()), 401, "FACE_AUTH_FAILED");
            assertThat(lastLogin(1)).isEqualTo(LAST_LOGIN_BEFORE);
            assertSingleFailedAudit();
        } finally {
            db.update("UPDATE sys_user SET role_id=1,status='ENABLED' WHERE user_id=1");
            db.update("UPDATE sys_role SET status='ENABLED' WHERE role_id=1");
        }
    }

    @ParameterizedTest
    @EnumSource(value = FaceErrorCode.class, names = {"NO_FACE", "MULTI_FACE", "LOW_QUALITY", "LIVENESS_FAILED"})
    void visualRejectionIsIndependentOfIdentityAndConsumesEachChallenge(FaceErrorCode code) throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        when(inference.analyze(anyString(), anyString(), anyList())).thenThrow(new FaceAuthException(code));
        for (String username : new String[]{UNKNOWN, "population", "viewer"}) {
            var challenge = challenges.issueLoginChallenge(username, null, null);
            assertNoToken(submit(username, challenge.challengeId()), 422, code.name());
            assertNoToken(submit(username, challenge.challengeId()), 409, "CHALLENGE_INVALID");
            assertThat(challengeStatus(challenge.challengeId())).isEqualTo("CONSUMED");
        }
        verify(inference, times(3)).analyze(anyString(), anyString(), anyList());
        assertRedactedAudit();
    }

    @Test
    void consumedChallengesRemainUsedWhenInferenceCannotBeValidated(CapturedOutput output) throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        var challenge = challenge("viewer");
        when(inference.analyze(anyString(), anyString(), anyList()))
                .thenThrow(new IllegalArgumentException(TEST_SECRET));
        assertNoToken(submit("viewer", challenge.id()), 503, "FACE_SERVICE_UNAVAILABLE")
                .andExpect(r -> assertThat(r.getResponse().getContentAsString()).doesNotContain(TEST_SECRET));
        assertNoToken(submit("viewer", challenge.id()), 409, "CHALLENGE_INVALID");
        assertThat(challengeStatus(challenge.id())).isEqualTo("CONSUMED");
        verify(inference, times(1)).analyze(anyString(), anyString(), anyList());
        assertThat(output.getAll()).doesNotContain(TEST_SECRET, challenge.id());
        assertRedactedAudit();
    }

    @Test
    void mismatchExpiryAndNonLoginChallengeNeverReachInference() throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        var challenge = challenge("viewer");
        assertNoToken(submit("population", challenge.id()), 409, "CHALLENGE_INVALID");
        assertThat(challengeStatus(challenge.id())).isEqualTo("ISSUED");
        db.update("""
                UPDATE face_challenge SET issued_at=?, expires_at=? WHERE challenge_id_hash=?
                """, LAST_LOGIN_BEFORE, LAST_LOGIN_BEFORE.plusSeconds(1), hash(challenge.id()));
        assertNoToken(submit("viewer", challenge.id()), 410, "CHALLENGE_EXPIRED");
        var self = challenges.issueSelfChallenge("ENROLL", 1L, new byte[32], "face-consent-v0.2", null);
        assertNoToken(submit("viewer", self.challengeId()), 409, "CHALLENGE_INVALID");
        assertThat(challengeStatus(self.challengeId())).isEqualTo("ISSUED");
        verify(inference, never()).analyze(anyString(), anyString(), anyList());
    }

    @Test
    void disabledServiceAndUnsupportedPartsDoNotConsumeChallenge() throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        var challenge = challenge("viewer");
        assertNoToken(mvc.perform(upload(LOGIN, "viewer", "embedding", challenge.id())), 400, "INVALID_REQUEST");
        assertNoToken(mvc.perform(upload(LOGIN, "viewer", "frames[]", challenge.id())), 400, "INVALID_REQUEST");
        assertThat(challengeStatus(challenge.id())).isEqualTo("ISSUED");
        properties.setEnabled(false);
        assertNoToken(submit("viewer", challenge.id()), 503, "FACE_SERVICE_UNAVAILABLE");
        assertThat(challengeStatus(challenge.id())).isEqualTo("ISSUED");
        verify(inference, never()).analyze(anyString(), anyString(), anyList());
    }

    @Test
    void postConsumptionCapturePolicyRemainsEnforced() throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        var oldMax = properties.getMaxFrames();
        var oldTarget = properties.getTargetFrames();
        var oldBytes = properties.getMaxFrameBytes();
        try {
            properties.setTargetFrames(3);
            properties.setMaxFrames(3);
            var frameLimited = challenge("viewer");
            properties.setMaxFrames(oldMax);
            assertNoToken(mvc.perform(upload(LOGIN, "viewer", "frames", frameLimited.id(), 4)),
                    413, "PAYLOAD_TOO_LARGE");
            assertThat(challengeStatus(frameLimited.id())).isEqualTo("CONSUMED");

            properties.setMaxFrameBytes(3);
            var bytesLimited = challenge("viewer");
            properties.setMaxFrameBytes(oldBytes);
            assertNoToken(submit("viewer", bytesLimited.id()), 413, "PAYLOAD_TOO_LARGE");
            assertThat(challengeStatus(bytesLimited.id())).isEqualTo("CONSUMED");
            verify(inference, never()).analyze(anyString(), anyString(), anyList());
        } finally {
            properties.setTargetFrames(oldTarget);
            properties.setMaxFrames(oldMax);
            properties.setMaxFrameBytes(oldBytes);
        }
    }

    @Test
    void userLimitAppliesAcrossSocketAddresses() throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        for (int i = 0; i < 5; i++) {
            String socket = "192.0.2." + (10 + i);
            assertNoToken(submitFrom("viewer", "opaque", socket, null), 409, "CHALLENGE_INVALID");
        }
        var challenge = challenge("viewer");
        assertRateLimited(submitFrom("viewer", challenge.id(), "192.0.2.16", null));
        assertThat(challengeStatus(challenge.id())).isEqualTo("ISSUED");
        verify(inference, never()).analyze(anyString(), anyString(), anyList());
    }

    @Test
    void ipLimitUsesSocketRatherThanClientForwardedHeaders() throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        String socket = "192.0.2.42";
        for (int i = 0; i < 20; i++) {
            assertNoToken(submitFrom("fixture-user-" + i, "opaque", socket, "198.51.100." + (i + 1)),
                    409, "CHALLENGE_INVALID");
        }
        var challenge = challenge("viewer");
        assertRateLimited(submitFrom("viewer", challenge.id(), socket, "198.51.100.25"));
        assertThat(challengeStatus(challenge.id())).isEqualTo("ISSUED");
        verify(inference, never()).analyze(anyString(), anyString(), anyList());
    }

    @ParameterizedTest
    @ValueSource(strings = {"preflight", "superseded"})
    void revokedStoreGateOrWatermarkFailureDiscardsTheT2Result(String stage) throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        var challenge = challenge("viewer");
        var unavailable = new RevocationStoreUnavailableException(new IllegalStateException(TEST_SECRET));
        if ("preflight".equals(stage)) {
            doThrow(unavailable).when(revocations).requireLoginStore();
        } else {
            doThrow(unavailable).when(revocations).verifyIssuedTokenNotSuperseded(any(Instant.class));
        }
        assertRejectedT2(challenge);
        verify(jwt, "preflight".equals(stage) ? never() : times(1)).createIssuedToken(any());
    }

    @Test
    void successfulAuditFailureRollsBackLastLoginWithoutReturningJwt() throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        var challenge = challenge("viewer");
        db.execute("ALTER TABLE operation_log ADD CONSTRAINT ck_r05_face_login_test_audit CHECK "
                + "(operation_type <> 'FACE_LOGIN_SUCCESS')");
        try {
            assertRejectedT2(challenge);
        } finally {
            db.execute("ALTER TABLE operation_log DROP CONSTRAINT ck_r05_face_login_test_audit");
        }
    }

    @Test
    void unavailableTemplateKeyFailsClosedEvenAfterVisualPass() throws Exception {
        seedActive(1, MODEL, PREPROCESS, POLICY);
        db.update("UPDATE face_template SET key_version='unconfigured-version' WHERE user_id=1");
        var challenge = challenge("viewer");
        assertRejectedT2(challenge);
        verify(jwt, never()).createIssuedToken(any());
    }

    private void assertRejectedT2(LoginChallenge challenge) throws Exception {
        error(submit("viewer", challenge.id()), 503, "FACE_SERVICE_UNAVAILABLE")
                .andExpect(jsonPath("$.data.token").doesNotExist())
                .andExpect(r -> assertThat(r.getResponse().getContentAsString()).doesNotContain(TEST_SECRET));
        assertThat(challengeStatus(challenge.id())).isEqualTo("CONSUMED");
        assertThat(lastLogin(1)).isEqualTo(LAST_LOGIN_BEFORE);
        assertThat(db.queryForObject("SELECT last_login_ip FROM sys_user WHERE user_id=1", String.class))
                .isEqualTo(IP_BEFORE);
        assertSingleFailedAudit();
    }

    private ResultActions assertNoToken(ResultActions actions, int http, String code) throws Exception {
        verify(jwt, never()).createIssuedToken(any());
        return error(actions, http, code)
                .andExpect(jsonPath("$.data.token").doesNotExist())
                .andExpect(jsonPath("$.data.user").doesNotExist());
    }

    private void assertRateLimited(ResultActions actions) throws Exception {
        assertNoToken(actions, 429, "RATE_LIMITED")
                .andExpect(header().exists("Retry-After"))
                .andExpect(r -> assertThat(Integer.parseInt(r.getResponse().getHeader("Retry-After")))
                        .isEqualTo(json.readTree(r.getResponse().getContentAsByteArray())
                                .path("data").path("retryAfterSeconds").asInt()).isPositive());
    }

    private LoginChallenge challenge(String username) throws Exception {
        var body = data(mvc.perform(post(CHALLENGE).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("username", username)))).andExpect(status().isOk()));
        return new LoginChallenge(body.path("challengeId").asText(), body.path("action").asText());
    }

    private ResultActions submit(String username, String challenge) throws Exception {
        return mvc.perform(upload(LOGIN, username, "frames", challenge));
    }

    private ResultActions submitFrom(String username, String challenge, String ip, String forwarded) throws Exception {
        var request = upload(LOGIN, username, "frames", challenge).with(r -> {
            r.setRemoteAddr(ip);
            return r;
        });
        if (forwarded != null) request.header("X-Forwarded-For", forwarded).header("X-Real-IP", forwarded);
        return mvc.perform(request);
    }

    private JsonNode data(ResultActions actions) throws Exception {
        return json.readTree(actions.andReturn().getResponse().getContentAsByteArray()).path("data");
    }

    private LocalDateTime lastLogin(long userId) {
        return db.queryForObject("SELECT last_login_time FROM sys_user WHERE user_id=?", LocalDateTime.class, userId);
    }

    private String challengeStatus(String id) throws Exception {
        return db.queryForObject("SELECT status FROM face_challenge WHERE challenge_id_hash=?", String.class, hash(id));
    }

    private void seedActive(long userId, String model, String preprocess, String policy) {
        var version = UUID.randomUUID().toString();
        var encrypted = crypto.encrypt(new FaceTemplateCryptoService.Binding(userId, version, model, preprocess, policy),
                unit(0));
        db.update("""
                INSERT INTO face_template (user_id, template_version, status, embedding_ciphertext, aes_nonce,
                  aes_tag, key_version, aad_version, model_version, preprocess_version, policy_version,
                  consent_version, enrolled_at, updated_at)
                VALUES (?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))
                """, userId, version, encrypted.ciphertext(), encrypted.nonce(), encrypted.tag(),
                encrypted.keyVersion(), encrypted.aadVersion(), model, preprocess, policy, properties.getConsentVersion());
    }

    private void revokeTemplate(long userId) {
        db.update("""
                UPDATE face_template SET status='REVOKED', embedding_ciphertext=NULL, aes_nonce=NULL, aes_tag=NULL,
                    row_version=row_version+1, revoked_at=CURRENT_TIMESTAMP(3) WHERE active_user_id=?
                """, userId);
    }

    private void assertSingleFailedAudit() {
        assertThat(db.queryForObject("SELECT COUNT(*) FROM operation_log WHERE module_name='FACE_AUTH' "
                + "AND operation_result='FAILED' AND user_id IS NULL", Integer.class)).isEqualTo(1);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM operation_log WHERE operation_type='FACE_LOGIN_SUCCESS'",
                Integer.class)).isZero();
        assertRedactedAudit();
    }

    private void assertRedactedAudit() {
        assertThat(db.queryForObject("""
                SELECT COUNT(*) FROM operation_log WHERE module_name='FACE_AUTH'
                AND (ip_address IS NOT NULL OR user_agent IS NOT NULL OR detail IS NOT NULL
                    OR request_method IS DISTINCT FROM 'POST' OR request_path IS DISTINCT FROM ?
                    OR (operation_result='FAILED' AND user_id IS NOT NULL))
                """, Integer.class, LOGIN)).isZero();
    }

    private static void assertNoTransaction() {
        assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
        assertThat(TransactionSynchronizationManager.getResourceMap()).isEmpty();
    }

    private static byte[] hash(String value) throws Exception {
        return MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.US_ASCII));
    }

    private static String bearer(String token) {
        return "Bearer " + token;
    }

    private static FaceInferenceResult result(int component) {
        return new FaceInferenceResult(MODEL, PREPROCESS, POLICY, unit(component));
    }

    private static float[] unit(int component) {
        float[] values = new float[128];
        values[component] = 1.0f;
        return values;
    }

    private record LoginChallenge(String id, String action) { }
}
