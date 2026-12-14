package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.error;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitMapper;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService;
import com.wjx871.population.security.RevocationEvents;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.core.LogEvent;
import org.apache.logging.log4j.core.Logger;
import org.apache.logging.log4j.core.appender.AbstractAppender;
import org.apache.logging.log4j.core.config.Property;
import org.apache.logging.log4j.core.layout.PatternLayout;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.transaction.PlatformTransactionManager;

@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@ExtendWith(OutputCaptureExtension.class)
@SpringBootTest(properties = {
    "spring.datasource.url=jdbc:h2:mem:r06-face-faults-${random.uuid};MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
    "population.scheduling.enabled=false",
    "population.redis.enabled=false",
    "security.jwt.revocation.mode=DURABLE_DB_REQUIRED",
    "security.jwt.revocation.allow-zero-cutoff-for-test=true",
    "face.auth.template-key.version=r06-fixture-key",
    "face.auth.template-key.material=" + FaceR06FailureIsolationTest.TEMPLATE_KEY,
    "face.auth.template-key.previous=",
    "face.auth.rate-limit.key=" + FaceR06FailureIsolationTest.RATE_KEY
})
class FaceR06FailureIsolationTest {
    static final String TEMPLATE_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    static final String RATE_KEY = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
    private static final String BROKEN_KEY = "!".repeat(44);
    private static final String PASSWORD = "r06-synthetic-correct-password-fixture";
    private static final String WRONG_PASSWORD = "r06-synthetic-incorrect-password-fixture";
    private static final String PRIVATE_FAILURE = "r06-synthetic-private-exception-marker";
    private static final String FRAME_MARKER = "r06-synthetic-raw-frame-marker";
    private static final String AGENT = "r06-privacy-test-user-agent-marker";
    private static final String REMOTE = "198.51.100.184";
    private static final String FORWARDED = "203.0.113.199";
    private static final String CHALLENGE = "/api/auth/face/challenge";
    private static final String FACE_LOGIN = "/api/auth/face/login";
    private static final String ME = "/api/auth/me";
    private static final String FACE_STATUS = "/api/me/face/status";
    private static final String REAUTH = "/api/me/face/reauth";
    private static final String REVOKE = "/api/me/face/revoke";
    private static final String MODEL = "r06-fixture-model";
    private static final String PREPROCESS = "r06-fixture-preprocess";
    private static final String POLICY = "r06-fixture-policy";
    private static final LocalDateTime LAST_LOGIN_BEFORE = LocalDateTime.of(2000, 1, 1, 0, 0);
    private static final float EMBEDDING_MARKER = 0.27182817f;
    private static final String VIEWER = "viewer";

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired JdbcTemplate db;
    @MockitoSpyBean PasswordEncoder passwords;
    @Autowired FaceAuthProperties properties;
    @Autowired FaceRateLimitMapper rateMapper;
    @Autowired PlatformTransactionManager transactions;
    @MockitoSpyBean FaceTemplateCryptoService crypto;
    @MockitoSpyBean FaceRateLimitService rateLimits;
    @MockitoBean FaceInferenceClient inference;
    private final StringBuffer logEvents = new StringBuffer();
    private final Logger applicationLogger = (Logger) LogManager.getLogger("com.wjx871.population");
    private final AbstractAppender appender = new AbstractAppender("r06-capture-" + UUID.randomUUID(), null,
            PatternLayout.newBuilder().withPattern("%m%n%throwable").build(), false, Property.EMPTY_ARRAY) {
        @Override
        public void append(LogEvent event) {
            logEvents.append(getLayout().toSerializable(event));
        }
    };

    @BeforeEach
    void reset() {
        appender.start();
        applicationLogger.addAppender(appender);
        db.update("DELETE FROM face_challenge");
        db.update("DELETE FROM face_template");
        db.update("DELETE FROM face_rate_limit");
        db.update("DELETE FROM operation_log");
        db.update("DELETE FROM jwt_revocation");
        db.update("UPDATE sys_user SET password_hash=?,last_login_time=?,last_login_ip=NULL WHERE user_id=1",
                passwords.encode(PASSWORD), LAST_LOGIN_BEFORE);
        properties.setEnabled(true);
        properties.setServiceAvailable(true);
        when(inference.isConfigured()).thenReturn(true);
        when(inference.isReady()).thenReturn(true);
    }

    @AfterEach
    void restore() {
        applicationLogger.removeAppender(appender);
        appender.stop();
        properties.setEnabled(false);
        properties.setServiceAvailable(false);
    }

    enum FaceFault {
        FEATURE_DISABLED, SERVICE_MARKED_UNAVAILABLE, INFERENCE_UNCONFIGURED,
        TEMPLATE_KEY_MISSING, TEMPLATE_KEY_MALFORMED, RATE_KEY_MISSING, RATE_KEY_MALFORMED;

        boolean rateFault() {
            return this == RATE_KEY_MISSING || this == RATE_KEY_MALFORMED;
        }
    }

    @ParameterizedTest
    @EnumSource(FaceFault.class)
    void faceOnlyFaultKeepsThePasswordSessionAndCoreRbacUsable(FaceFault fault, CapturedOutput output)
            throws Exception {
        seedActiveTemplate();
        var templateBefore = template();
        String issued = issueChallenge(VIEWER);
        inject(fault);

        faceFailure(challengeRequest(VIEWER), 503, "FACE_SERVICE_UNAVAILABLE");
        faceFailure(upload(VIEWER, issued), 503, "FACE_SERVICE_UNAVAILABLE");
        assertChallengeState(issued, "ISSUED");
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_challenge", Integer.class)).isEqualTo(1);
        assertThat(lastLogin()).isEqualTo(LAST_LOGIN_BEFORE);
        verify(inference, never()).analyze(anyString(), anyString(), anyList());

        String bearer = passwordSession();
        assertCoreSession(bearer);
        faceFailure(reauth(bearer, PASSWORD), 503, "FACE_SERVICE_UNAVAILABLE");
        var faceStatus = mvc.perform(get(FACE_STATUS).header("Authorization", bearer))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("ACTIVE"));
        assertHealthyDatabase();
        assertThat(template()).usingRecursiveComparison().isEqualTo(templateBefore);

        if (fault.rateFault()) {
            // FAPI-05 uses its own limiter bucket, but requires the shared rate key.
            faceFailure(revoke(bearer), 503, "FACE_SERVICE_UNAVAILABLE");
            assertThat(template()).usingRecursiveComparison().isEqualTo(templateBefore);
        } else {
            faceStatus.andExpect(jsonPath("$.data.faceServiceAvailable").value(false))
                    .andExpect(jsonPath("$.data.canRevoke").value(true));
            mvc.perform(revoke(bearer)).andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.status").value("REVOKED"));
            assertThat(db.queryForObject("""
                    SELECT COUNT(*) FROM face_template WHERE user_id=1 AND status='REVOKED'
                    AND embedding_ciphertext IS NULL AND aes_nonce IS NULL AND aes_tag IS NULL
                    """, Integer.class)).isEqualTo(1);
        }
        mvc.perform(get(ME).header("Authorization", bearer)).andExpect(status().isOk());
        logoutAndAssertJwtRejection(bearer);
        assertThat(auditEvents()).contains(fault.rateFault()
                ? new AuditEvent("FACE_REVOKE_FAILED", "FAILED", REVOKE, 1L)
                : new AuditEvent("FACE_REVOKE_SUCCESS", "SUCCESS", REVOKE, 1L));
        assertFaceAuditsAreRedacted();
        assertThat(loggedText(output)).doesNotContain(PASSWORD, TEMPLATE_KEY, RATE_KEY, BROKEN_KEY, issued,
                token(bearer), FRAME_MARKER);
    }

    @Test
    void durableRevocationReadFailureClosesBothSignInPathsAndRecovers(CapturedOutput output) throws Exception {
        seedActiveTemplate();
        var templateBefore = template();
        String bearer = passwordSession();
        String issued = issueChallenge(VIEWER);
        LocalDateTime loginBeforeFault = lastLogin();
        when(inference.analyze(anyString(), anyString(), anyList())).thenAnswer(call -> match());
        assertHealthyDatabase();

        // Real SQL reads fail in this isolated H2 database; neither revocation nor the JWT filter is mocked.
        db.execute("ALTER TABLE jwt_revocation_checkpoint RENAME TO r06_hidden_jwt_checkpoint");
        try {
            faceFailure(upload(VIEWER, issued), 503, "FACE_SERVICE_UNAVAILABLE");
            assertChallengeState(issued, "CONSUMED");
            assertThat(lastLogin()).isEqualTo(loginBeforeFault);
            assertThat(template()).usingRecursiveComparison().isEqualTo(templateBefore);
            assertThat(auditEvents()).containsExactly(new AuditEvent("FACE_SERVICE_ERROR", "FAILED", FACE_LOGIN, null));
            for (var request : new MockHttpServletRequestBuilder[]{
                    passwordLogin(), get(ME).header("Authorization", bearer),
                    get(FACE_STATUS).header("Authorization", bearer), revoke(bearer),
                    post("/api/auth/logout").header("Authorization", bearer)}) {
                mvc.perform(request).andExpect(status().isServiceUnavailable())
                        .andExpect(jsonPath("$.code").value(503))
                        .andExpect(jsonPath("$.data.errorCode").doesNotExist())
                        .andExpect(jsonPath("$.data.token").doesNotExist())
                        .andExpect(result -> assertThat(result.getResponse().getContentAsString())
                                .doesNotContain("r06_hidden_jwt_checkpoint", "SELECT", token(bearer)));
            }
            mvc.perform(get("/api/health")).andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.database").value("UP"))
                    .andExpect(jsonPath("$.data.revocationStoreStatus").value("DB_REVOCATION_UNAVAILABLE"))
                    .andExpect(result -> assertThat(result.getResponse().getContentAsString())
                            .doesNotContain("r06_hidden_jwt_checkpoint", "SELECT", PASSWORD, token(bearer)));
        } finally {
            db.execute("ALTER TABLE r06_hidden_jwt_checkpoint RENAME TO jwt_revocation_checkpoint");
        }

        assertHealthyDatabase();
        assertCoreSession(bearer);
        assertCoreSession(passwordSession());
        logoutAndAssertJwtRejection(bearer);
        assertFaceAuditsAreRedacted();
        assertThat(loggedText(output)).contains(RevocationEvents.REVOCATION_DB_UNAVAILABLE)
                .doesNotContain(PASSWORD, token(bearer), issued, FRAME_MARKER, "r06_hidden_jwt_checkpoint");
    }

    @Test
    void reauthRevocationReadFailureAfterJwtFilterReturnsLocal503WithoutIssuingChallenge() throws Exception {
        seedActiveTemplate();
        String bearer = passwordSession();
        var tableRenamed = new AtomicBoolean();
        doAnswer(invocation -> {
            boolean matched = (boolean) invocation.callRealMethod();
            if (matched && !tableRenamed.get()) {
                // Password matching is after JwtAuthenticationFilter but before the second durable DB read.
                db.execute("ALTER TABLE jwt_revocation_checkpoint RENAME TO r06_hidden_jwt_checkpoint");
                tableRenamed.set(true);
            }
            return matched;
        }).when(passwords).matches(eq(PASSWORD), anyString());

        try {
            faceFailure(reauth(bearer, PASSWORD), 503, "FACE_SERVICE_UNAVAILABLE")
                    .andExpect(result -> assertThat(result.getResponse().getContentAsString())
                            .doesNotContain("r06_hidden_jwt_checkpoint", "SELECT", PASSWORD, token(bearer)));
            assertThat(tableRenamed).isTrue();
            assertThat(db.queryForObject("SELECT COUNT(*) FROM face_challenge", Integer.class)).isZero();
            assertThat(auditEvents()).noneMatch(event -> "FACE_REAUTH_SUCCESS".equals(event.type()));
        } finally {
            if (tableRenamed.get()) {
                db.execute("ALTER TABLE r06_hidden_jwt_checkpoint RENAME TO jwt_revocation_checkpoint");
            }
        }

        mvc.perform(get(ME).header("Authorization", bearer)).andExpect(status().isOk());
        mvc.perform(reauth(bearer, PASSWORD)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.challengeId").isNotEmpty());
    }

    @Test
    void faceErrorKindsAndAuditPrivacyRemainDistinctAcrossSuccessFailureAndException(CapturedOutput output)
            throws Exception {
        seedActiveTemplate();
        String passwordBearer = passwordSession();
        assertThat(db.queryForObject("""
                SELECT ip_address FROM operation_log WHERE module_name='AUTH' AND operation_type='LOGIN_SUCCESS'
                """, String.class)).isEqualTo(FORWARDED);
        faceFailure(reauth(passwordBearer, WRONG_PASSWORD), 422, "REAUTH_FAILED");
        mvc.perform(get(ME).header("Authorization", passwordBearer)).andExpect(status().isOk());

        when(inference.analyze(anyString(), anyString(), anyList())).thenAnswer(call -> match());
        String issuedForSuccess = issueChallenge(VIEWER);
        String faceBearer = "Bearer " + data(mvc.perform(upload(VIEWER, issuedForSuccess))
                .andExpect(status().isOk())).path("token").asText();
        mvc.perform(get(ME).header("Authorization", faceBearer)).andExpect(status().isOk());
        faceFailure(challengeRequest("r06-synthetic-unknown-username"), 401, "FACE_LOGIN_INELIGIBLE");
        String issuedForRejection = issueChallenge(VIEWER);
        var different = new float[128];
        different[2] = 1;
        when(inference.analyze(anyString(), anyString(), anyList()))
                .thenReturn(new FaceInferenceResult(MODEL, PREPROCESS, POLICY, different));
        faceFailure(upload(VIEWER, issuedForRejection), 401, "FACE_AUTH_FAILED");
        mvc.perform(get(ME).header("Authorization", passwordBearer)).andExpect(status().isOk());

        String issuedForException = issueChallenge(VIEWER);
        when(inference.analyze(anyString(), anyString(), anyList()))
                .thenThrow(new IllegalStateException(PRIVATE_FAILURE));
        faceFailure(upload(VIEWER, issuedForException), 503, "FACE_SERVICE_UNAVAILABLE")
                .andExpect(result -> assertThat(result.getResponse().getContentAsString())
                        .doesNotContain(PRIVATE_FAILURE, FRAME_MARKER, issuedForException));
        assertChallengeState(issuedForException, "CONSUMED");
        assertThat(auditEvents()).containsExactly(
                new AuditEvent("FACE_REAUTH_FAILED", "FAILED", REAUTH, 1L),
                new AuditEvent("FACE_LOGIN_SUCCESS", "SUCCESS", FACE_LOGIN, 1L),
                new AuditEvent("FACE_LOGIN_FAILED", "FAILED", FACE_LOGIN, null),
                new AuditEvent("FACE_SERVICE_ERROR", "FAILED", FACE_LOGIN, null));
        assertFaceAuditsAreRedacted();
        logoutAndAssertJwtRejection(passwordBearer);
        assertThat(loggedText(output)).contains(RevocationEvents.REVOCATION_DB_CONFIRMED)
                .doesNotContain(PASSWORD, WRONG_PASSWORD, PRIVATE_FAILURE,
                TEMPLATE_KEY, RATE_KEY, token(passwordBearer), token(faceBearer), issuedForSuccess,
                issuedForRejection, issuedForException, FRAME_MARKER, AGENT, REMOTE, FORWARDED,
                Float.toString(EMBEDDING_MARKER), "r06-synthetic-unknown-username");
    }

    private void inject(FaceFault fault) {
        switch (fault) {
            case FEATURE_DISABLED -> properties.setEnabled(false);
            case SERVICE_MARKED_UNAVAILABLE -> properties.setServiceAvailable(false);
            case INFERENCE_UNCONFIGURED -> when(inference.isConfigured()).thenReturn(false);
            case TEMPLATE_KEY_MISSING, TEMPLATE_KEY_MALFORMED -> {
                String material = fault == FaceFault.TEMPLATE_KEY_MISSING ? "" : BROKEN_KEY;
                // Exercise the production key parser; overlay only the resulting capability on the app instance.
                boolean usable = new FaceTemplateCryptoService("r06-fixture-key", material, "").hasActiveKey();
                assertThat(usable).isFalse();
                doReturn(usable).when(crypto).hasActiveKey();
            }
            case RATE_KEY_MISSING, RATE_KEY_MALFORMED -> {
                String material = fault == FaceFault.RATE_KEY_MISSING ? "" : BROKEN_KEY;
                boolean usable = new FaceRateLimitService(rateMapper, transactions, material).hasKey();
                assertThat(usable).isFalse();
                doReturn(usable).when(rateLimits).hasKey();
            }
        }
    }

    private void assertCoreSession(String bearer) throws Exception {
        mvc.perform(get(ME).header("Authorization", bearer)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.username").value(VIEWER));
        mvc.perform(get("/api/persons").header("Authorization", bearer)).andExpect(status().isOk());
        // Use a schema-valid body so authorization, not DTO validation, decides the request.
        mvc.perform(post("/api/persons").header("Authorization", bearer).contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"name":"r06-person-fixture","gender":"M","idCard":"110101199901019998"}
                        """)).andExpect(status().isForbidden());
    }

    private void logoutAndAssertJwtRejection(String bearer) throws Exception {
        mvc.perform(post("/api/auth/logout").header("Authorization", bearer)).andExpect(status().isOk());
        mvc.perform(get(FACE_STATUS).header("Authorization", bearer)).andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value(401))
                .andExpect(jsonPath("$.message").value("身份令牌已撤销"))
                .andExpect(jsonPath("$.data.errorCode").doesNotExist());
    }

    private void assertHealthyDatabase() throws Exception {
        mvc.perform(get("/api/health")).andExpect(status().isOk()).andExpect(jsonPath("$.data.database").value("UP"))
                .andExpect(jsonPath("$.data.redisStatus").value("DISABLED"))
                .andExpect(jsonPath("$.data.revocationStoreStatus").value("DB_PRIMARY_UP"))
                .andExpect(result -> assertThat(result.getResponse().getContentAsString())
                        .doesNotContain(PASSWORD, TEMPLATE_KEY, RATE_KEY, BROKEN_KEY));
    }

    private String passwordSession() throws Exception {
        return "Bearer " + data(mvc.perform(passwordLogin()).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.token").isNotEmpty())).path("token").asText();
    }

    private MockHttpServletRequestBuilder passwordLogin() throws Exception {
        return post("/api/auth/login").contentType(MediaType.APPLICATION_JSON)
                .header("X-Forwarded-For", FORWARDED)
                .content(json.writeValueAsBytes(Map.of("username", VIEWER, "password", PASSWORD)));
    }

    private String issueChallenge(String username) throws Exception {
        return data(mvc.perform(challengeRequest(username)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.challengeId").isNotEmpty())).path("challengeId").asText();
    }

    private MockHttpServletRequestBuilder challengeRequest(String username) throws Exception {
        return post(CHALLENGE).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("username", username)));
    }

    private MockHttpServletRequestBuilder reauth(String bearer, String password) throws Exception {
        return post(REAUTH).header("Authorization", bearer).header("User-Agent", AGENT)
                .header("X-Forwarded-For", FORWARDED).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("purpose", "UPDATE", "currentPassword", password,
                        "consentAccepted", true, "consentVersion", properties.getConsentVersion())));
    }

    private MockHttpServletRequestBuilder revoke(String bearer) throws Exception {
        return post(REVOKE).header("Authorization", bearer).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("currentPassword", PASSWORD)));
    }

    private static MockHttpServletRequestBuilder upload(String username, String challengeId) {
        var body = new ByteArrayOutputStream();
        write(body, "--r06\r\nContent-Disposition: form-data; name=\"challengeId\"\r\n\r\n" + challengeId + "\r\n");
        write(body, "--r06\r\nContent-Disposition: form-data; name=\"username\"\r\n\r\n" + username + "\r\n");
        for (int i = 0; i < 3; i++) {
            write(body, "--r06\r\nContent-Disposition: form-data; name=\"frames\"; filename=\"fixture.jpg\"\r\n"
                    + "Content-Type: image/jpeg\r\n\r\n");
            body.writeBytes(new byte[]{(byte) 0xff, (byte) 0xd8, (byte) 0xff});
            write(body, FRAME_MARKER + "\r\n");
        }
        write(body, "--r06--\r\n");
        return post(FACE_LOGIN).contentType("multipart/form-data; boundary=r06").content(body.toByteArray())
                .header("User-Agent", AGENT).header("X-Forwarded-For", FORWARDED).with(request -> {
                    request.setRemoteAddr(REMOTE);
                    return request;
                });
    }

    private static void write(ByteArrayOutputStream out, String value) {
        out.writeBytes(value.getBytes(StandardCharsets.US_ASCII));
    }

    private ResultActions faceFailure(MockHttpServletRequestBuilder request, int httpCode, String faceCode)
            throws Exception {
        return error(mvc.perform(request), httpCode, faceCode)
                .andExpect(jsonPath("$.data.token").doesNotExist())
                .andExpect(jsonPath("$.data.user").doesNotExist());
    }

    private JsonNode data(ResultActions result) throws Exception {
        return json.readTree(result.andReturn().getResponse().getContentAsByteArray()).path("data");
    }

    private static String token(String bearer) {
        return bearer.substring("Bearer ".length());
    }

    private String loggedText(CapturedOutput output) {
        // Production Log4j2 Console has no follow=true; capture app events even if its stream predates this test.
        return logEvents.toString() + output.getAll();
    }

    private LocalDateTime lastLogin() {
        return db.queryForObject("SELECT last_login_time FROM sys_user WHERE user_id=1", LocalDateTime.class);
    }

    private void assertChallengeState(String id, String expected) throws Exception {
        byte[] hash = MessageDigest.getInstance("SHA-256").digest(id.getBytes(StandardCharsets.US_ASCII));
        assertThat(db.queryForObject("SELECT status FROM face_challenge WHERE challenge_id_hash=?", String.class, hash))
                .isEqualTo(expected);
    }

    private void seedActiveTemplate() {
        String version = UUID.randomUUID().toString();
        var encrypted = crypto.encrypt(new FaceTemplateCryptoService.Binding(1, version, MODEL, PREPROCESS, POLICY),
                match().embedding());
        db.update("""
                INSERT INTO face_template (user_id,template_version,status,embedding_ciphertext,aes_nonce,aes_tag,
                    key_version,aad_version,model_version,preprocess_version,policy_version,consent_version,
                    enrolled_at,updated_at)
                VALUES (1,?,'ACTIVE',?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP(3),CURRENT_TIMESTAMP(3))
                """, version, encrypted.ciphertext(), encrypted.nonce(), encrypted.tag(), encrypted.keyVersion(),
                encrypted.aadVersion(), MODEL, PREPROCESS, POLICY, properties.getConsentVersion());
    }

    private Map<String, Object> template() {
        return db.queryForMap("SELECT * FROM face_template WHERE user_id=1");
    }

    private static FaceInferenceResult match() {
        var vector = new float[128];
        vector[0] = (float) Math.sqrt(1 - EMBEDDING_MARKER * EMBEDDING_MARKER);
        vector[1] = EMBEDDING_MARKER;
        return new FaceInferenceResult(MODEL, PREPROCESS, POLICY, vector);
    }

    private List<AuditEvent> auditEvents() {
        return db.query("""
                SELECT operation_type,operation_result,request_path,user_id FROM operation_log
                WHERE module_name='FACE_AUTH' ORDER BY log_id
                """, (row, index) -> new AuditEvent(row.getString(1), row.getString(2), row.getString(3),
                row.getObject(4, Long.class)));
    }

    private void assertFaceAuditsAreRedacted() {
        assertThat(db.queryForObject("""
                SELECT COUNT(*) FROM operation_log WHERE module_name='FACE_AUTH'
                AND (request_method IS DISTINCT FROM 'POST' OR ip_address IS NOT NULL OR user_agent IS NOT NULL
                    OR target_table IS NOT NULL OR target_id IS NOT NULL OR error_message IS NOT NULL
                    OR detail IS NOT NULL OR operation_time IS NULL)
                """, Integer.class)).isZero();
    }

    private record AuditEvent(String type, String result, String path, Long userId) {}
}
