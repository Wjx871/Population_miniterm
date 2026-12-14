package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.upload;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.wjx871.population.faceauth.FaceAuthTemplateMapper.TemplateWrite;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService.Binding;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.MethodOrderer;
import org.junit.jupiter.api.Order;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.junit.jupiter.api.TestMethodOrder;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@SpringBootTest(properties = {
    "spring.datasource.url=jdbc:h2:mem:r06-face-consistency-${random.uuid};MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
    "population.redis.enabled=false",
    "security.jwt.revocation.mode=SINGLE_INSTANCE_LOCAL",
    "face.auth.enabled=true",
    "face.auth.service-available=true",
    "face.auth.template-key.version=r06-consistency-test",
    "face.auth.template-key.material=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "face.auth.rate-limit.key=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="
})
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
class FaceR06AccountConsistencyTest {
    private static final String CHALLENGE = "/api/auth/face/challenge";
    private static final String LOGIN = "/api/auth/face/login";
    private static final String MODEL = "r06-fixture-model";
    private static final String PREPROCESS = "r06-fixture-preprocess";
    private static final String POLICY = "r06-fixture-policy";
    private static final int WARMUP_ROUNDS = 4;
    private static final int BATCHES = 8;
    private static final int SAMPLES_PER_BATCH = 4;

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired JdbcTemplate db;
    @Autowired FaceAuthProperties properties;
    @Autowired FaceTemplateCryptoService crypto;
    @Autowired FaceAuthTemplateMapper templates;
    @MockitoBean FaceInferenceClient inference;

    @BeforeAll
    void seedSyntheticAccounts() {
        for (var bucket : Bucket.values()) {
            if (bucket == Bucket.UNKNOWN) continue;
            int role = switch (bucket) {
                case DISABLED_ROLE -> 4;
                case SYSTEM_ADMIN_LEGACY_ACTIVE -> 3;
                default -> 1;
            };
            db.update("""
                    INSERT INTO sys_user(user_id, username, password_hash, role_id, department_id, real_name, status)
                    VALUES (?, ?, 'unused-test-password-hash', ?, 1, 'Synthetic Fixture', ?)
                    """, bucket.userId(), bucket.username(), role,
                    bucket == Bucket.DISABLED_USER ? "DISABLED" : "ENABLED");
            if (bucket == Bucket.NOT_ENROLLED) continue;
            var version = UUID.randomUUID().toString();
            var binding = new Binding(bucket.userId(), version, MODEL, PREPROCESS, POLICY);
            // One fixed probe for everyone; only the active nonmatch fixture has an orthogonal template.
            var template = unit(bucket == Bucket.ACTIVE_NONMATCH ? 1 : 0);
            assertThat(templates.insertActive(new TemplateWrite(bucket.userId(), version, MODEL, PREPROCESS,
                    POLICY, properties.getConsentVersion(), crypto.encrypt(binding, template),
                    LocalDateTime.now(ZoneOffset.UTC)))).isEqualTo(1);
            if (bucket == Bucket.REVOKED) {
                assertThat(templates.revokeActive(bucket.userId(), templates.lockActive(bucket.userId()),
                        LocalDateTime.now(ZoneOffset.UTC))).isEqualTo(1);
            }
        }
    }

    @BeforeEach
    void prepareInferenceAndRateBuckets() {
        resetRateBuckets();
        when(inference.isConfigured()).thenReturn(true);
        when(inference.isReady()).thenReturn(true);
    }

    @Test
    @Order(1)
    void onlyEligibleAccountsProceedToComparison() throws Exception {
        // The service clears each buffer after inference, so return a fresh copy of the same synthetic value.
        when(inference.analyze(anyString(), anyString(), anyList()))
                .thenAnswer(ignored -> new FaceInferenceResult(MODEL, PREPROCESS, POLICY, unit(0)));
        var first = new EnumMap<Bucket, Pair>(Bucket.class);
        var warm = new EnumMap<Bucket, List<Pair>>(Bucket.class);
        for (var bucket : Bucket.values()) {
            first.put(bucket, exercisePair(bucket));
            warm.put(bucket, new ArrayList<>());
        }
        int rotation = 1;
        for (int i = 0; i < WARMUP_ROUNDS; i++) exerciseRound(rotation++, null);
        for (int batch = 0; batch < BATCHES; batch++) {
            // Keep the real limits in each request. Recreate and prefill buckets outside recorded samples.
            resetRateBuckets();
            exerciseRound(rotation++, null);
            for (int i = 0; i < SAMPLES_PER_BATCH; i++) exerciseRound(rotation++, warm);
        }
        verify(inference, times(2 * (1 + WARMUP_ROUNDS + BATCHES * (1 + SAMPLES_PER_BATCH))))
                .analyze(anyString(), anyString(), anyList());
        System.out.println("R06 CP-33 MockMvc/H2, ms: cold=first pair per fixture in one initialized Spring context; "
                + "warm=rotated sequential rounds with prefilled rate buckets; percentiles=nearest rank");
        for (var bucket : Bucket.values()) {
            report(bucket, "cold", List.of(first.get(bucket)));
            report(bucket, "warm", warm.get(bucket));
        }
    }

    @Test
    @Order(2)
    void eligibleChallengesRetainVisualErrorsAndSubmitLimits() throws Exception {
        for (var code : List.of(FaceErrorCode.NO_FACE, FaceErrorCode.MULTI_FACE, FaceErrorCode.LOW_QUALITY,
                FaceErrorCode.LIVENESS_FAILED, FaceErrorCode.FACE_SERVICE_UNAVAILABLE)) {
            doThrow(new FaceAuthException(code)).when(inference).analyze(anyString(), anyString(), anyList());
            for (var bucket : List.of(Bucket.ACTIVE_MATCH, Bucket.ACTIVE_NONMATCH)) {
                var challenge = challengeData(perform(challenge(bucket, bucket.address())).response());
                assertError(perform(login(bucket, challenge)).response(), code);
            }
        }
        for (var bucket : List.of(Bucket.ACTIVE_MATCH, Bucket.ACTIVE_NONMATCH)) {
            var challenge = challengeData(perform(challenge(bucket, bucket.address())).response());
            assertError(perform(login(bucket, challenge)).response(), FaceErrorCode.RATE_LIMITED);
        }
        verify(inference, times(5 * 2)).analyze(anyString(), anyString(), anyList());
        when(inference.isConfigured()).thenReturn(false);
        for (var bucket : Bucket.values()) {
            assertError(perform(challenge(bucket, bucket.address())).response(), FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        }
    }

    @Test
    @Order(3)
    void challengeUsesSameTtlAndUserAndAddressLimitsForEveryAccountState() throws Exception {
        for (var bucket : Bucket.values()) {
            for (int i = 0; i < 10; i++) {
                var response = perform(challenge(bucket, bucket.address())).response();
                if (!bucket.eligible()) {
                    assertError(response, FaceErrorCode.FACE_LOGIN_INELIGIBLE);
                    continue;
                }
                var data = challengeData(response);
                if (i == 0) assertStoredTtl(data);
            }
            assertError(perform(challenge(bucket, "198.51.100.100")).response(), FaceErrorCode.RATE_LIMITED);
        }
        resetRateBuckets();
        String sharedAddress = "192.0.2.250";
        for (int i = 0; i < 30; i++) {
            var bucket = Bucket.values()[i % Bucket.values().length];
            var response = perform(challenge(bucket, sharedAddress)).response();
            if (bucket.eligible()) challengeData(response);
            else assertError(response, FaceErrorCode.FACE_LOGIN_INELIGIBLE);
        }
        for (var bucket : Bucket.values()) {
            assertError(perform(challenge(bucket, sharedAddress)).response(), FaceErrorCode.RATE_LIMITED);
        }
        verify(inference, never()).analyze(anyString(), anyString(), anyList());
    }

    private void exerciseRound(int offset, Map<Bucket, List<Pair>> samples) throws Exception {
        var buckets = Bucket.values();
        for (int i = 0; i < buckets.length; i++) {
            var bucket = buckets[(i + offset) % buckets.length];
            var pair = exercisePair(bucket);
            if (samples != null) samples.get(bucket).add(pair);
        }
    }

    private Pair exercisePair(Bucket bucket) throws Exception {
        var issued = perform(challenge(bucket, bucket.address()));
        if (!bucket.eligible()) {
            assertError(issued.response(), FaceErrorCode.FACE_LOGIN_INELIGIBLE);
            return new Pair(issued.nanos(), 0, null);
        }
        var challenge = challengeData(issued.response());
        var submitted = perform(login(bucket, challenge));
        if (bucket == Bucket.ACTIVE_MATCH) {
            var data = responseData(submitted.response(), 200, "ok");
            assertKeys(data, "token", "tokenType", "expiresIn", "user");
            assertThat(data.path("token").isTextual() && !data.path("token").asText().isBlank()).isTrue();
            assertThat(data.path("tokenType").asText()).isEqualTo("Bearer");
            assertThat(data.path("expiresIn").asLong()).isPositive();
            assertThat(data.path("user").path("userId").asLong()).isEqualTo(bucket.userId());
        } else {
            assertError(submitted.response(), FaceErrorCode.FACE_AUTH_FAILED);
        }
        return new Pair(issued.nanos(), submitted.nanos(), challenge.path("action").asText());
    }

    private Timed perform(MockHttpServletRequestBuilder request) throws Exception {
        long start = System.nanoTime();
        var result = mvc.perform(request).andReturn();
        return new Timed(result.getResponse(), System.nanoTime() - start);
    }

    private MockHttpServletRequestBuilder challenge(Bucket bucket, String address) throws Exception {
        return from(post(CHALLENGE).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("username", bucket.username()))), address);
    }

    private static MockHttpServletRequestBuilder login(Bucket bucket, JsonNode challenge) {
        return from(upload(LOGIN, bucket.username(), "frames", challenge.path("challengeId").asText()), bucket.address());
    }

    private static MockHttpServletRequestBuilder from(MockHttpServletRequestBuilder request, String address) {
        return request.with(servlet -> {
            servlet.setRemoteAddr(address);
            return servlet;
        });
    }

    private JsonNode challengeData(MockHttpServletResponse response) throws Exception {
        var data = responseData(response, 200, "ok");
        assertKeys(data, "challengeId", "purpose", "action", "expiresAt", "expiresIn", "capturePolicy");
        assertThat(data.path("challengeId").asText().matches("[A-Za-z0-9_-]{43}")).isTrue();
        assertThat(data.path("purpose").asText()).isEqualTo("LOGIN");
        assertThat(data.path("action").asText()).isIn("TURN_LEFT", "TURN_RIGHT");
        assertThat(data.path("expiresAt").isIntegralNumber()).isTrue();
        assertThat(data.path("expiresIn").isIntegralNumber()).isTrue();
        assertThat(data.path("expiresIn").asLong()).isEqualTo(properties.getChallengeTtlSeconds());
        var policy = data.path("capturePolicy");
        assertKeys(policy, "targetFrames", "captureIntervalMs", "maxFrames", "maxWidth", "maxHeight",
                "maxFrameBytes", "maxRequestBytes");
        assertThat(policy).isEqualTo(json.valueToTree(properties.capturePolicy()));
        return data;
    }

    private void assertStoredTtl(JsonNode challenge) throws Exception {
        byte[] hash = MessageDigest.getInstance("SHA-256")
                .digest(challenge.path("challengeId").asText().getBytes(StandardCharsets.US_ASCII));
        var ttl = db.queryForObject("SELECT issued_at, expires_at FROM face_challenge WHERE challenge_id_hash=?",
                (row, index) -> new long[] {row.getObject(1, LocalDateTime.class).toInstant(ZoneOffset.UTC).toEpochMilli(),
                        row.getObject(2, LocalDateTime.class).toInstant(ZoneOffset.UTC).toEpochMilli()}, hash);
        assertThat(ttl).isNotNull();
        assertThat(ttl[1] - ttl[0]).isEqualTo(properties.getChallengeTtlSeconds() * 1000L);
        assertThat(challenge.path("expiresAt").asLong()).isEqualTo(ttl[1]);
    }

    private void assertError(MockHttpServletResponse response, FaceErrorCode code) throws Exception {
        var data = responseData(response, code.status().value(), code.message());
        if (code == FaceErrorCode.RATE_LIMITED) {
            assertKeys(data, "errorCode", "retryAfterSeconds");
            assertThat(data.path("retryAfterSeconds").isIntegralNumber()).isTrue();
            var delay = data.path("retryAfterSeconds").asLong();
            assertThat(delay).isPositive();
            assertThat(response.getHeader(HttpHeaders.RETRY_AFTER)).isEqualTo(Long.toString(delay));
        } else {
            assertKeys(data, "errorCode");
            assertThat(response.getHeader(HttpHeaders.RETRY_AFTER)).isNull();
        }
        assertThat(data.path("errorCode").asText()).isEqualTo(code.name());
    }

    private JsonNode responseData(MockHttpServletResponse response, int code, String message) throws Exception {
        assertThat(response.getStatus()).isEqualTo(code);
        var body = json.readTree(response.getContentAsByteArray());
        assertKeys(body, "code", "message", "data", "timestamp");
        assertThat(body.path("code").isIntegralNumber()).isTrue();
        assertThat(body.path("code").asInt()).isEqualTo(code);
        assertThat(body.path("message").asText()).isEqualTo(message);
        assertThat(body.path("timestamp").isIntegralNumber()).isTrue();
        return body.path("data");
    }

    private static void assertKeys(JsonNode node, String... keys) {
        assertThat(node.isObject()).isTrue();
        assertThat(node.propertyStream().map(Map.Entry::getKey).toList()).containsExactlyInAnyOrder(keys);
    }

    private void resetRateBuckets() {
        db.update("DELETE FROM face_rate_limit");
    }

    private static float[] unit(int component) {
        var values = new float[128];
        values[component] = 1.0f;
        return values;
    }

    private static void report(Bucket bucket, String phase, List<Pair> samples) {
        reportEndpoint(bucket, phase, "FAPI06", samples.stream().mapToLong(Pair::issueNs).sorted().toArray());
        if (!bucket.eligible()) return;
        reportEndpoint(bucket, phase, "FAPI07", samples.stream().mapToLong(Pair::submitNs).sorted().toArray());
        if ("warm".equals(phase)) {
            long left = samples.stream().filter(pair -> "TURN_LEFT".equals(pair.action())).count();
            System.out.printf(Locale.ROOT, "R06_ACTION %s left=%d right=%d%n", bucket.name(), left, samples.size() - left);
        }
    }

    private static void reportEndpoint(Bucket bucket, String phase, String endpoint, long[] sorted) {
        int n = sorted.length;
        System.out.printf(Locale.ROOT, "R06 CP-33 %s %s %s n=%d min=%.3f p50=%.3f p95=%.3f max=%.3f%n",
                bucket.name(), phase, endpoint, n, sorted[0] / 1e6, sorted[(n + 1) / 2 - 1] / 1e6,
                sorted[(95 * n + 99) / 100 - 1] / 1e6, sorted[n - 1] / 1e6);
    }

    private enum Bucket {
        ACTIVE_MATCH, ACTIVE_NONMATCH, UNKNOWN, NOT_ENROLLED, REVOKED, DISABLED_USER, DISABLED_ROLE,
        SYSTEM_ADMIN_LEGACY_ACTIVE;

        boolean eligible() { return this == ACTIVE_MATCH || this == ACTIVE_NONMATCH; }
        long userId() { return 9_000L + ordinal(); }
        String username() { return "r06-fixture-" + ordinal(); }
        String address() { return "192.0.2." + (100 + ordinal()); }
    }

    private record Timed(MockHttpServletResponse response, long nanos) {
        @Override public String toString() { return "Timed[redacted]"; }
    }

    private record Pair(long issueNs, long submitNs, String action) {}
}
