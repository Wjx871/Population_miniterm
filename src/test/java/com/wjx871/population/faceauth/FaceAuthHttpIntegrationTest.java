package com.wjx871.population.faceauth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.wjx871.population.auth.AuthService;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.security.JwtService;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.LocalDateTime;
import java.util.Base64;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@SpringBootTest(properties = {
    "face.auth.template-key.version=fixture-v1",
    "face.auth.template-key.material=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "face.auth.rate-limit.key=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="
})
class FaceAuthHttpIntegrationTest {
    private static final String BASE = "/api/me/face/";
    private static final String FIXTURE_PASSWORD = "123456";
    @Autowired MockMvc mvc;
    @Autowired JwtService jwt;
    @Autowired AuthService auth;
    @Autowired JdbcTemplate db;
    @Autowired ObjectMapper json;
    @Autowired FaceAuthProperties settings;
    @Autowired PasswordEncoder passwords;
    @MockitoBean FaceInferenceClient inference;

    @BeforeEach
    void reset() {
        when(inference.isConfigured()).thenReturn(true);
        when(inference.isReady()).thenReturn(true);
        db.update("DELETE FROM face_challenge");
        db.update("DELETE FROM face_template");
        db.update("DELETE FROM face_rate_limit");
        db.update("DELETE FROM operation_log WHERE module_name = 'FACE_AUTH'");
    }

    @AfterEach
    void disable() {
        settings.setEnabled(false);
        settings.setServiceAvailable(false);
    }

    @Test
    void liveOutageBlocksCaptureButPreservesStatusAndRevocationEligibility() throws Exception {
        enable();
        String viewer = token("viewer");
        String version = seed(1, true, null);
        when(inference.isReady()).thenReturn(false);
        mvc.perform(get(BASE + "status").header("Authorization", viewer))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.templateVersion").value(version))
                .andExpect(jsonPath("$.data.faceServiceAvailable").value(false))
                .andExpect(jsonPath("$.data.canUpdate").value(false))
                .andExpect(jsonPath("$.data.canRevoke").value(true));
        error(reauth(viewer, "UPDATE", FIXTURE_PASSWORD, true, settings.getConsentVersion()),
                503, "FACE_SERVICE_UNAVAILABLE");
        error(reauth(token("approver"), "ENROLL", FIXTURE_PASSWORD, true, settings.getConsentVersion()),
                503, "FACE_SERVICE_UNAVAILABLE");
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_challenge", Integer.class)).isZero();
        when(inference.isReady()).thenReturn(true);
        mvc.perform(get(BASE + "status").header("Authorization", viewer))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.canUpdate").value(true));
    }

    @Test
    void statusUnavailableIsHonestAndSelfScoped() throws Exception {
        seed(2, true, null);
        var obtained = mvc.perform(get(BASE + "status").queryParam("userId", "2")
                .header("Authorization", token("viewer")))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.status").value("NOT_ENROLLED"))
                .andExpect(jsonPath("$.data.faceServiceAvailable").value(false))
                .andExpect(jsonPath("$.data.canEnroll").value(false))
                .andExpect(jsonPath("$.data.canUpdate").value(false))
                .andExpect(jsonPath("$.data.canRevoke").value(false))
                .andExpect(jsonPath("$.data.consent.version").value(settings.getConsentVersion())).andReturn();
        JsonNode body = json.readTree(obtained.getResponse().getContentAsByteArray()).path("data");
        for (String key : new String[]{"enrolledAt", "updatedAt", "revokedAt", "templateVersion"}) {
            assertThat(body.has(key) && body.get(key).isNull()).isTrue();
        }
        mvc.perform(get(BASE + "status")).andExpect(status().isUnauthorized());
    }

    @Test
    void statusMatrixKeepsRevocationAvailableAndOnlyRestrictsSystemAdmin() throws Exception {
        String adminVersion = seed(3, true, null);
        String approverVersion = seed(7, true, null);
        seed(7, false, LocalDateTime.parse("2026-11-01T12:30:00"));
        mvc.perform(get(BASE + "status").header("Authorization", token("approver")))
                .andExpect(jsonPath("$.data.status").value("ACTIVE"))
                .andExpect(jsonPath("$.data.canUpdate").value(false))
                .andExpect(jsonPath("$.data.canRevoke").value(true));
        enable();
        mvc.perform(get(BASE + "status").header("Authorization", token("admin")))
                .andExpect(jsonPath("$.data.templateVersion").value(adminVersion))
                .andExpect(jsonPath("$.data.roleRestricted").value(true))
                .andExpect(jsonPath("$.data.canEnroll").value(false))
                .andExpect(jsonPath("$.data.canUpdate").value(false))
                .andExpect(jsonPath("$.data.canRevoke").value(true));
        mvc.perform(get(BASE + "status").header("Authorization", token("approver")))
                .andExpect(jsonPath("$.data.templateVersion").value(approverVersion))
                .andExpect(jsonPath("$.data.enrolledAt").value(1793505600000L))
                .andExpect(jsonPath("$.data.updatedAt").value(1793505600000L))
                .andExpect(jsonPath("$.data.roleRestricted").value(false))
                .andExpect(jsonPath("$.data.canEnroll").value(false))
                .andExpect(jsonPath("$.data.canUpdate").value(true))
                .andExpect(jsonPath("$.data.canRevoke").value(true));
        mvc.perform(get(BASE + "status").header("Authorization", token("viewer")))
                .andExpect(jsonPath("$.data.canEnroll").value(true));
    }

    @Test
    void revokedStatusUsesLatestTimestampAndClearsHistoricalFields() throws Exception {
        LocalDateTime revokedAt = LocalDateTime.parse("2026-11-01T16:00:00.123");
        seed(1, false, revokedAt);
        seed(1, false, revokedAt.minusHours(1));
        enable();
        var response = mvc.perform(get(BASE + "status").header("Authorization", token("viewer")))
                .andExpect(jsonPath("$.data.status").value("REVOKED"))
                .andExpect(jsonPath("$.data.revokedAt").value(revokedAt.toInstant(java.time.ZoneOffset.UTC).toEpochMilli()))
                .andExpect(jsonPath("$.data.canEnroll").value(true))
                .andExpect(jsonPath("$.data.canRevoke").value(false)).andReturn();
        var body = json.readTree(response.getResponse().getContentAsByteArray()).path("data");
        assertThat(body.get("templateVersion").isNull() && body.get("enrolledAt").isNull()
                && body.get("updatedAt").isNull()).isTrue();
    }

    @Test
    void statusStorageFailureDoesNotPretendTemplateIsMissing() {
        var noStorage = mock(FaceAuthTemplateMapper.class);
        when(noStorage.selectStatus(1)).thenThrow(new DataAccessResourceFailureException("private db message"));
        var service = new FaceStatusService(noStorage, settings, mock(FaceAuthAvailability.class));
        assertThatThrownBy(() -> service.status(auth.loadUser("viewer")))
                .isInstanceOfSatisfying(FaceAuthException.class,
                        e -> assertThat(e.code()).isEqualTo(FaceErrorCode.FACE_SERVICE_UNAVAILABLE));
    }

    @Test
    void reauthValidationOrderAndTemplateConflicts() throws Exception {
        var viewer = token("viewer");
        var admin = token("admin");
        error(reauth(admin, "LOGIN", FIXTURE_PASSWORD, true, settings.getConsentVersion()), 400, "INVALID_REQUEST");
        error(reauth(admin, "ENROLL", FIXTURE_PASSWORD, true, settings.getConsentVersion()), 403, "FACE_FORBIDDEN");
        error(reauth(viewer, "ENROLL", FIXTURE_PASSWORD, false, settings.getConsentVersion()), 503, "FACE_SERVICE_UNAVAILABLE");
        enable();
        error(reauth(viewer, "ENROLL", FIXTURE_PASSWORD, false, "old"), 422, "CONSENT_REQUIRED");
        error(reauth(viewer, "ENROLL", FIXTURE_PASSWORD, true, "old"), 409, "CONSENT_CHANGED");
        error(reauth(viewer, "UPDATE", FIXTURE_PASSWORD, true, settings.getConsentVersion()), 409, "TEMPLATE_CONFLICT");
        var expected = seed(1, true, null);
        error(reauth(viewer, "ENROLL", FIXTURE_PASSWORD, true, settings.getConsentVersion()), 409, "TEMPLATE_CONFLICT");
        reauth(viewer, "UPDATE", FIXTURE_PASSWORD, true, settings.getConsentVersion())
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.purpose").value("UPDATE"));
        assertThat(db.queryForObject("SELECT expected_template_version FROM face_challenge", String.class))
                .isEqualTo(expected);
    }

    @Test
    void passwordIsNotTrimmedAnd422DoesNotRevokeVerifiedJwt() throws Exception {
        String oldHash = db.queryForObject("SELECT password_hash FROM sys_user WHERE user_id=1", String.class);
        db.update("UPDATE sys_user SET password_hash = ? WHERE user_id=1", passwords.encode("   "));
        try {
            enable();
            var token = token("viewer");
            error(reauth(token, "ENROLL", "", true, settings.getConsentVersion()), 400, "INVALID_REQUEST");
            error(reauth(token, "ENROLL", "  ", true, settings.getConsentVersion()), 422, "REAUTH_FAILED");
            mvc.perform(get(BASE + "status").header("Authorization", token)).andExpect(status().isOk());
            reauth(token, "ENROLL", "   ", true, settings.getConsentVersion()).andExpect(status().isOk());
            assertThat(db.queryForObject("SELECT COUNT(*) FROM face_rate_limit", Integer.class)).isEqualTo(1);
            assertThat(db.queryForList("SELECT operation_type FROM operation_log WHERE module_name='FACE_AUTH' ORDER BY log_id",
                    String.class)).containsExactly("FACE_REAUTH_FAILED", "FACE_REAUTH_SUCCESS");
            assertThat(db.queryForObject("SELECT COUNT(*) FROM operation_log WHERE module_name='FACE_AUTH' "
                    + "AND (ip_address IS NOT NULL OR user_agent IS NOT NULL OR detail IS NOT NULL)", Integer.class)).isZero();
        } finally {
            db.update("UPDATE sys_user SET password_hash = ? WHERE user_id=1", oldHash);
        }
    }

    @Test
    void successfulReauthPersistsOnlyHashesAndServesCurrentPolicy() throws Exception {
        enable();
        var issued = jwt.createIssuedToken(auth.loadUser("approver"));
        var response = reauth("Bearer " + issued.token(), "ENROLL", FIXTURE_PASSWORD, true, settings.getConsentVersion())
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.purpose").value("ENROLL"))
                .andExpect(jsonPath("$.data.expiresIn").value(120))
                .andExpect(jsonPath("$.data.capturePolicy.targetFrames").value(6))
                .andExpect(jsonPath("$.data.capturePolicy.maxRequestBytes").value(3145728)).andReturn();
        var data = json.readTree(response.getResponse().getContentAsByteArray()).path("data");
        assertThat(Base64.getUrlDecoder().decode(data.get("challengeId").textValue())).hasSize(32);
        assertThat(data.get("action").textValue()).isIn("TURN_LEFT", "TURN_RIGHT");
        assertThat(db.queryForObject("SELECT challenge_id_hash FROM face_challenge", byte[].class))
                .isEqualTo(sha(data.get("challengeId").textValue()));
        assertThat(db.queryForObject("SELECT session_jti_sha256 FROM face_challenge", byte[].class))
                .isEqualTo(sha(issued.jti()));
        assertThat(db.queryForObject("SELECT accepted_consent_version FROM face_challenge", String.class))
                .isEqualTo(settings.getConsentVersion());
    }

    @Test
    void headersCannotForgeSessionAndLogoutStillRejectsTheOldToken() throws Exception {
        enable();
        String request = reauthJson("ENROLL", FIXTURE_PASSWORD, true, settings.getConsentVersion());
        mvc.perform(post(BASE + "reauth").contentType(MediaType.APPLICATION_JSON).content(request)
                .header("X-Session-Jti", "untrusted")).andExpect(status().isUnauthorized());
        String token = token("viewer");
        mvc.perform(post("/api/auth/logout").header("Authorization", token)).andExpect(status().isOk());
        reauth(token, "ENROLL", FIXTURE_PASSWORD, true, settings.getConsentVersion()).andExpect(status().isUnauthorized());
    }

    @Test
    void normalProfileCannotBeEnabledByRequestAndPublicShellsDoNotWriteOrSign() throws Exception {
        String token = token("viewer");
        for (String route : new String[]{"enroll", "template/update"}) {
            error(mvc.perform(upload(BASE + route, null).header("Authorization", token)
                    .header("X-Face-Mock", "true")), 503, "FACE_SERVICE_UNAVAILABLE");
            error(mvc.perform(upload(BASE + route, null).header("Authorization", token)
                    .queryParam("mock", "true")), 400, "INVALID_REQUEST");
        }
        error(mvc.perform(post(BASE + "revoke").header("Authorization", token)
                .contentType(MediaType.APPLICATION_JSON).content("{\"currentPassword\":\"fixture\"}")),
                422, "REAUTH_FAILED");
        error(mvc.perform(post("/api/auth/face/challenge").header("Authorization", "Bearer invalid.jwt")
                .contentType(MediaType.APPLICATION_JSON).content("{\"username\":\"viewer\"}")),
                503, "FACE_SERVICE_UNAVAILABLE");
        error(mvc.perform(upload("/api/auth/face/login", "viewer").header("Authorization", "Bearer invalid.jwt")),
                503, "FACE_SERVICE_UNAVAILABLE");
        mvc.perform(put(BASE + "template/update").header("Authorization", token))
                .andExpect(status().isMethodNotAllowed());
        mvc.perform(get("/api/auth/face/challenge")).andExpect(status().isUnauthorized());
        mvc.perform(put("/api/auth/face/login")).andExpect(status().isUnauthorized());
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_template", Integer.class)).isZero();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_challenge", Integer.class)).isZero();
    }

    @Test
    void invalidMultipartIsRejectedBeforeDisabledShell() throws Exception {
        var malformed = upload(BASE + "enroll", null, "frames[]", "opaque");
        error(mvc.perform(malformed.header("Authorization", token("viewer"))), 400, "INVALID_REQUEST");
        var oversized = post("/api/auth/face/login").contentType("multipart/form-data; boundary=r03")
                .content(new byte[3145729]);
        error(mvc.perform(oversized), 413, "PAYLOAD_TOO_LARGE");
    }

    @Test
    void exhaustedReauthBudgetReturnsRetryHeaders() throws Exception {
        enable();
        String token = token("viewer");
        for (int i = 0; i < 5; i++) {
            error(reauth(token, "ENROLL", "invalid-fixture-password", true, settings.getConsentVersion()),
                    422, "REAUTH_FAILED");
        }
        var limited = reauth(token, "ENROLL", FIXTURE_PASSWORD, true, settings.getConsentVersion());
        error(limited, 429, "RATE_LIMITED").andExpect(header().exists("Retry-After"))
                .andExpect(jsonPath("$.data.retryAfterSeconds").isNumber());
    }

    private void enable() {
        settings.setEnabled(true);
        settings.setServiceAvailable(true);
    }

    private String token(String username) {
        return "Bearer " + jwt.createToken(auth.loadUser(username));
    }

    private ResultActions reauth(String token, String purpose, String password, boolean accepted, String version)
            throws Exception {
        return mvc.perform(post(BASE + "reauth").header("Authorization", token)
                .contentType(MediaType.APPLICATION_JSON).content(reauthJson(purpose, password, accepted, version)));
    }

    private String reauthJson(String purpose, String password, boolean accepted, String version) throws Exception {
        return json.writeValueAsString(Map.of("purpose", purpose, "currentPassword", password,
                "consentAccepted", accepted, "consentVersion", version));
    }

    private String seed(long id, boolean active, LocalDateTime revoked) {
        var time = LocalDateTime.parse("2026-11-01T04:00:00");
        var version = UUID.randomUUID().toString();
        db.update("""
                INSERT INTO face_template (user_id, template_version, status, embedding_ciphertext,
                  aes_nonce, aes_tag, key_version, aad_version, model_version, preprocess_version,
                  policy_version, consent_version, enrolled_at, updated_at, revoked_at)
                VALUES (?, ?, ?, ?, ?, ?, 'fixture', 'fixture', 'fixture', 'fixture', 'fixture', 'fixture', ?, ?, ?)
                """, id, version, active ? "ACTIVE" : "REVOKED",
                active ? new byte[512] : null, active ? new byte[12] : null, active ? new byte[16] : null,
                time, time, revoked);
        return version;
    }

    static ResultActions error(ResultActions result, int http, String code) throws Exception {
        return result.andExpect(status().is(http)).andExpect(jsonPath("$.code").value(http))
                .andExpect(jsonPath("$.data.errorCode").value(code))
                .andExpect(jsonPath("$.timestamp").isNumber());
    }

    static MockHttpServletRequestBuilder upload(String path, String username) {
        return upload(path, username, "frames", "opaque");
    }

    static MockHttpServletRequestBuilder upload(String path, String username, String frame, String id) {
        return upload(path, username, frame, id, 3);
    }

    static MockHttpServletRequestBuilder upload(String path, String username, String frame, String id, int frameCount) {
        var body = new ByteArrayOutputStream();
        write(body, "--r03\r\nContent-Disposition: form-data; name=\"challengeId\"\r\n\r\n" + id + "\r\n");
        if (username != null) {
            write(body, "--r03\r\nContent-Disposition: form-data; name=\"username\"\r\n\r\n" + username + "\r\n");
        }
        for (int i = 0; i < frameCount; i++) {
            write(body, "--r03\r\nContent-Disposition: form-data; name=\"" + frame + "\"; filename=\"fixture.jpg\""
                    + "\r\nContent-Type: image/jpeg\r\n\r\n");
            body.writeBytes(new byte[]{(byte) 0xff, (byte) 0xd8, (byte) 0xff, (byte) 0xd9});
            write(body, "\r\n");
        }
        write(body, "--r03--\r\n");
        return post(path).contentType("multipart/form-data; boundary=r03").content(body.toByteArray());
    }

    private static byte[] sha(String s) throws Exception {
        return MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));
    }

    private static void write(ByteArrayOutputStream out, String value) {
        out.writeBytes(value.getBytes(StandardCharsets.UTF_8));
    }
}
