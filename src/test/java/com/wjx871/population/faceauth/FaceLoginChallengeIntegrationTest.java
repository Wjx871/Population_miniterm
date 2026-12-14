package com.wjx871.population.faceauth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.wjx871.population.faceauth.FaceAuthTemplateMapper.TemplateWrite;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService.Binding;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.util.HashSet;
import java.util.Map;
import java.util.UUID;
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
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@SpringBootTest(properties = {
    "spring.datasource.url=jdbc:h2:mem:r05-challenge-${random.uuid};MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
    "face.auth.template-key.version=r05-cp31-fixture",
    "face.auth.template-key.material=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", // H2 test fixture only
    "face.auth.rate-limit.key=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=" // H2 test fixture only
})
class FaceLoginChallengeIntegrationTest {
    private static final String PATH = "/api/auth/face/challenge";
    private static final String REMOTE = "192.0.2.7";
    private static final String MODEL = "fixture-model";
    private static final String PREPROCESS = "fixture-preprocess";
    private static final String POLICY = "fixture-policy";

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired JdbcTemplate db;
    @Autowired FaceAuthProperties properties;
    @Autowired FaceTemplateCryptoService crypto;
    @Autowired FaceAuthTemplateMapper templates;
    @MockitoBean FaceInferenceClient inference;

    @BeforeEach
    void prepareDedicatedFixtures() {
        db.update("DELETE FROM face_challenge");
        db.update("DELETE FROM face_template");
        db.update("DELETE FROM face_rate_limit");
        properties.setEnabled(true);
        properties.setServiceAvailable(true);
        when(inference.isConfigured()).thenReturn(true);
        when(inference.isReady()).thenReturn(true);
    }

    @Test
    void eligibleLoginNeedsLiveReadinessAndRecoversWithoutRestart() throws Exception {
        active(1);
        when(inference.isReady()).thenReturn(false, true);
        mvc.perform(challenge("viewer", REMOTE)).andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.data.errorCode").value("FACE_SERVICE_UNAVAILABLE"));
        assertThat(countChallenges()).isZero();
        mvc.perform(challenge("viewer", REMOTE)).andExpect(status().isOk());
        assertThat(countChallenges()).isEqualTo(1);
    }

    @Test
    void onlyEligibleAccountsReceiveBoundChallenges() throws Exception {
        var eligibleVersion = active(1);
        active(2);
        db.update("UPDATE face_template SET status='REVOKED', revoked_at=CURRENT_TIMESTAMP, "
                + "embedding_ciphertext=NULL, aes_nonce=NULL, aes_tag=NULL WHERE user_id=2");
        active(3); // seeded SYSTEM_ADMIN: eligible for self-cleanup, not for face login
        active(4); // seeded disabled account
        active(5); // seeded disabled role

        var challengeIds = new HashSet<String>();
        for (String username : new String[]{" viewer ", "viewer", "population", "admin", "disabled", "disabled-role",
                "approver", "unknown-r05-fixture", "Viewer"}) {
            if (!"viewer".equals(username.trim())) {
                var denied = read(mvc.perform(challenge(username, REMOTE)).andExpect(status().isUnauthorized())
                        .andExpect(jsonPath("$.message").value("当前无法使用人脸登录，请使用密码登录。")));
                assertThat(denied.get("data")).isEqualTo(json.valueToTree(Map.of("errorCode", "FACE_LOGIN_INELIGIBLE")));
                continue;
            }
            var response = read(mvc.perform(challenge(username, REMOTE)).andExpect(status().isOk())
                    .andExpect(jsonPath("$.code").value(200)).andExpect(jsonPath("$.message").value("ok"))
                    .andExpect(jsonPath("$.timestamp").isNumber()));
            var data = response.get("data");
            var fields = new HashSet<String>();
            data.fieldNames().forEachRemaining(fields::add);
            assertThat(fields).containsExactlyInAnyOrder("challengeId", "purpose", "action", "expiresAt", "expiresIn",
                    "capturePolicy");
            String id = data.get("challengeId").asText();
            assertThat(id).matches("[A-Za-z0-9_-]{43}");
            assertThat(challengeIds.add(id)).isTrue();
            assertThat(data.get("purpose").asText()).isEqualTo("LOGIN");
            assertThat(data.get("action").asText()).isIn("TURN_LEFT", "TURN_RIGHT");
            assertThat(data.get("expiresIn").asLong()).isEqualTo(properties.getChallengeTtlSeconds());
            assertThat(data.get("capturePolicy")).isEqualTo(json.valueToTree(properties.capturePolicy()));

            byte[] hash = MessageDigest.getInstance("SHA-256").digest(id.getBytes(StandardCharsets.US_ASCII));
            var inserted = db.queryForObject("SELECT normalized_username, user_id, expected_template_version, "
                    + "action, status, issued_at, expires_at FROM face_challenge WHERE challenge_id_hash=?",
                    (rs, i) -> new ChallengeRow(rs.getString(1), rs.getObject(2, Long.class), rs.getString(3),
                            rs.getString(4), rs.getString(5), rs.getObject(6, LocalDateTime.class),
                            rs.getObject(7, LocalDateTime.class)), hash);
            assertThat(inserted).isNotNull();
            assertThat(inserted.username()).isEqualTo(username.trim());
            assertThat(inserted.status()).isEqualTo("ISSUED");
            assertThat(inserted.action()).isEqualTo(data.get("action").asText());
            assertThat(Duration.between(inserted.issuedAt(), inserted.expiresAt()).getSeconds())
                    .isEqualTo(properties.getChallengeTtlSeconds());
            assertThat(data.get("expiresAt").asLong())
                    .isEqualTo(inserted.expiresAt().toInstant(ZoneOffset.UTC).toEpochMilli());
            assertThat(inserted.userId()).isEqualTo(1L);
            assertThat(inserted.templateVersion()).isEqualTo(eligibleVersion);
        }
        assertThat(countChallenges()).isEqualTo(2);
        verify(inference, never()).analyze(anyString(), anyString(), anyList());
    }

    @Test
    void usernameBucketUsesTrimmedNameIndependentlyOfRemoteAddress() throws Exception {
        for (int i = 1; i <= 10; i++) {
            mvc.perform(challenge(" joint-r05-fixture ", "192.0.2." + i)).andExpect(status().isUnauthorized());
        }
        requireLimited(mvc.perform(challenge("joint-r05-fixture", "192.0.2.11")));
        assertThat(countChallenges()).isZero();
        mvc.perform(challenge("different-r05-fixture", "192.0.2.11")).andExpect(status().isUnauthorized());
    }

    @Test
    void ipBucketUsesConnectionAddressAndIgnoresForwardingHeaders() throws Exception {
        for (int i = 1; i <= 30; i++) {
            mvc.perform(spoofedForwarding(i)).andExpect(status().isUnauthorized());
        }
        requireLimited(mvc.perform(spoofedForwarding(31)));
        assertThat(countChallenges()).isZero();
        mvc.perform(challenge("ip-r05-fixture-31", "192.0.2.201")).andExpect(status().isUnauthorized());
    }

    @Test
    void disabledOrMissingInferenceDoesNotWriteChallengeOrRateBuckets() throws Exception {
        properties.setEnabled(false);
        for (String username : new String[]{"viewer", "unknown-r05-fixture"}) {
            mvc.perform(challenge(username, REMOTE)).andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.data.errorCode").value("FACE_SERVICE_UNAVAILABLE"));
        }
        properties.setEnabled(true);
        when(inference.isConfigured()).thenReturn(false);
        mvc.perform(challenge("viewer", REMOTE)).andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.data.errorCode").value("FACE_SERVICE_UNAVAILABLE"));
        assertThat(countChallenges()).isZero();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_rate_limit", Integer.class)).isZero();
    }

    @ParameterizedTest
    @ValueSource(strings = {"{}", "{\"username\":null}", "{\"username\":42}", "{\"username\":\"   \"}",
        "{\"username\":\"viewer\",\"userId\":1}", "{\"username\":\"viewer\",\"username\":\"approver\"}",
        "{\"username\":\"viewer\"} {}", "{\"username\":\"\\tviewer\"}",
        "{\"username\":\"123456789012345678901234567890123456789012345678901\"}"})
    void malformedChallengeJsonIsRejectedBeforeAnyDatabaseWrite(String body) throws Exception {
        mvc.perform(post(PATH).contentType(MediaType.APPLICATION_JSON).content(body)).andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.data.errorCode").value("INVALID_REQUEST"));
        assertThat(countChallenges()).isZero();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_rate_limit", Integer.class)).isZero();
    }

    private String active(long userId) {
        String templateVersion = UUID.randomUUID().toString();
        float[] unit = new float[128];
        unit[0] = 1.0f;
        var binding = new Binding(userId, templateVersion, MODEL, PREPROCESS, POLICY);
        assertThat(templates.insertActive(new TemplateWrite(userId, templateVersion, MODEL, PREPROCESS, POLICY,
                properties.getConsentVersion(), crypto.encrypt(binding, unit), LocalDateTime.now(ZoneOffset.UTC))))
                .isEqualTo(1);
        return templateVersion;
    }

    private MockHttpServletRequestBuilder challenge(String username, String remoteAddress) throws Exception {
        return post(PATH).contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(Map.of("username", username)))
                .with(request -> { request.setRemoteAddr(remoteAddress); return request; });
    }

    private MockHttpServletRequestBuilder spoofedForwarding(int sequence) throws Exception {
        String fake = "198.51.100." + sequence;
        return challenge("ip-r05-fixture-" + sequence, REMOTE).header("X-Forwarded-For", fake)
                .header("X-Real-IP", fake).header("Forwarded", "for=" + fake);
    }

    private void requireLimited(ResultActions result) throws Exception {
        var response = result.andExpect(status().isTooManyRequests()).andExpect(header().exists("Retry-After"))
                .andExpect(jsonPath("$.data.errorCode").value("RATE_LIMITED")).andReturn().getResponse();
        long delay = json.readTree(response.getContentAsByteArray()).get("data").get("retryAfterSeconds").asLong();
        assertThat(delay).isPositive();
        assertThat(response.getHeader("Retry-After")).isEqualTo(Long.toString(delay));
    }

    private int countChallenges() {
        return db.queryForObject("SELECT COUNT(*) FROM face_challenge", Integer.class);
    }

    private JsonNode read(ResultActions result) throws Exception {
        return json.readTree(result.andReturn().getResponse().getContentAsByteArray());
    }

    private record ChallengeRow(String username, Long userId, String templateVersion, String action, String status,
                                LocalDateTime issuedAt, LocalDateTime expiresAt) {}
}
