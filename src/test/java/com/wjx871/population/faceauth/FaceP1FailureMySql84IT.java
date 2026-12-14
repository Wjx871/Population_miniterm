package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.error;
import static java.util.concurrent.TimeUnit.SECONDS;
import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.inference.HttpFaceInferenceClient;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Scope;
import com.wjx871.population.security.JwtRevocationMapper;
import com.wjx871.population.security.RevocationEvents;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.SQLException;
import java.time.LocalDateTime;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.apache.ibatis.executor.Executor;
import org.apache.ibatis.mapping.MappedStatement;
import org.apache.ibatis.plugin.Interceptor;
import org.apache.ibatis.plugin.Intercepts;
import org.apache.ibatis.plugin.Invocation;
import org.apache.ibatis.plugin.Signature;
import org.apache.ibatis.session.ResultHandler;
import org.apache.ibatis.session.RowBounds;
import org.apache.ibatis.session.SqlSessionFactory;
import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.core.LogEvent;
import org.apache.logging.log4j.core.Logger;
import org.apache.logging.log4j.core.appender.AbstractAppender;
import org.apache.logging.log4j.core.config.Property;
import org.apache.logging.log4j.core.layout.PatternLayout;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.parallel.ResourceLock;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.mybatis.spring.SqlSessionFactoryBean;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

/** Real MySQL primary + real Java HTTP client with controlled transport and SQL permission failures. */
@SpringBootTest(properties = {
        "population.redis.enabled=false", "population.s2.remote.enabled=false", "population.scheduling.enabled=false",
        "security.jwt.revocation.mode=DURABLE_DB_REQUIRED", "security.jwt.secret=p1-fault-synthetic-jwt-secret-not-for-use",
        "face.auth.enabled=true", "face.auth.service-available=true", "face.auth.consent-version=p1-fault-consent",
        "face.auth.model-bundle-version=p1-fault-model", "face.auth.preprocess-version=p1-fault-preprocess",
        "face.auth.policy-version=p1-fault-policy", "face.auth.inference.read-timeout-ms=2000",
        "face.auth.inference.token=" + FaceP1FailureMySql84IT.INTERNAL_TOKEN,
        "face.auth.template-key.version=p1-fault-key", "face.auth.template-key.material=" + FaceP1FailureMySql84IT.KEY,
        "face.auth.rate-limit.key=" + FaceP1FailureMySql84IT.RATE_KEY
})
@AutoConfigureMockMvc(print = MockMvcPrint.NONE, printOnlyOnFailure = false)
@Import(FaceP1FailureMySql84IT.PermissionFaultConfig.class)
@DirtiesContext
@ResourceLock("face-p1-app")
class FaceP1FailureMySql84IT {
    static final String INTERNAL_TOKEN = "p1-fault-synthetic-inference-only";
    static final String KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    static final String RATE_KEY = "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM=";
    private static final String LOGIN = "/api/auth/face/login";
    private static final String CHALLENGE = "/api/auth/face/challenge";
    private static final String ME = "/api/auth/me";
    private static final String STATUS = "/api/me/face/status";
    private static final String REAUTH = "/api/me/face/reauth";
    private static final String REVOKE = "/api/me/face/revoke";
    private static final String PASSWORD = "p1-fault-test-only-password";
    private static final String FRAME = "p1-fault-synthetic-frame";
    private static final String PRIVATE = "p1-fault-private-response-marker";
    private static final String REMOTE = "192.0.2.182";
    private static final String FORWARDED = "203.0.113.182";
    private static final String AGENT = "p1-fault-user-agent-marker";
    private static final ObjectMapper WIRE = new ObjectMapper();
    private static Provider provider;

    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired PasswordEncoder passwords;
    @Autowired FaceTemplateCryptoService crypto;
    @Autowired FaceAuthProperties properties;
    @Autowired HttpFaceInferenceClient inference;
    @Autowired PermissionFault fault;
    private String username;
    private Long userId;
    private Long floor;
    private final StringBuffer logs = new StringBuffer();
    private final Logger appLog = (Logger) LogManager.getLogger("com.wjx871.population");
    private final AbstractAppender appender = new AbstractAppender("p1-fault-" + UUID.randomUUID(), null,
            PatternLayout.newBuilder().withPattern("%m%n%throwable").build(), false, Property.EMPTY_ARRAY) {
        @Override public void append(LogEvent event) { logs.append(getLayout().toSerializable(event)); }
    };

    @DynamicPropertySource
    static void configure(DynamicPropertyRegistry registry) throws IOException {
        FaceP1MySql84TestDb.properties(registry);
        provider = new Provider();
        registry.add("face.auth.inference.base-url", provider::origin);
    }

    @AfterAll
    static void closeProvider() throws InterruptedException {
        if (provider != null) provider.close();
    }

    @BeforeEach
    void setup() {
        assertThat(inference.isConfigured()).as("requires -Djdk.httpclient.disableRetryConnect=true").isTrue();
        provider.reset();
        appender.start();
        appLog.addAppender(appender);
        floor = db.queryForObject("SELECT COALESCE(MAX(log_id), 0) FROM operation_log", Long.class);
        username = "p1-fault-" + UUID.randomUUID().toString().replace("-", "");
        assertThat(db.update("""
                INSERT INTO sys_user(username,password_hash,role_id,department_id,real_name,status)
                SELECT ?,?,r.role_id,d.department_id,'P1 fault fixture','ENABLED'
                FROM sys_role r JOIN sys_department d ON d.department_code='QUERY' WHERE r.role_code='QUERY_VIEWER'
                """, username, passwords.encode(PASSWORD))).isOne();
        userId = db.queryForObject("SELECT user_id FROM sys_user WHERE username=?", Long.class, username);
        String version = UUID.randomUUID().toString();
        var encrypted = crypto.encrypt(new FaceTemplateCryptoService.Binding(userId, version,
                "p1-fault-model", "p1-fault-preprocess", "p1-fault-policy"), Provider.vector());
        db.update("""
                INSERT INTO face_template(user_id,template_version,status,embedding_ciphertext,aes_nonce,aes_tag,
                 key_version,aad_version,model_version,preprocess_version,policy_version,consent_version,enrolled_at,updated_at)
                VALUES (?,?,'ACTIVE',?,?,?,?,?,'p1-fault-model','p1-fault-preprocess','p1-fault-policy',
                        'p1-fault-consent',CURRENT_TIMESTAMP(3),CURRENT_TIMESTAMP(3))
                """, userId, version, encrypted.ciphertext(), encrypted.nonce(), encrypted.tag(),
                encrypted.keyVersion(), encrypted.aadVersion());
    }

    @AfterEach
    void cleanup() throws Exception {
        provider.release.countDown();
        properties.setEnabled(true);
        appLog.removeAppender(appender);
        appender.stop();
        if (username != null) {
            db.update("DELETE FROM face_challenge WHERE normalized_username=?", username);
            for (Scope scope : List.of(Scope.LOGIN_CHALLENGE_USER, Scope.LOGIN_ATTEMPT_USER)) deleteBucket(scope, username);
        }
        for (Scope scope : List.of(Scope.LOGIN_CHALLENGE_IP, Scope.LOGIN_ATTEMPT_IP)) deleteBucket(scope, REMOTE);
        if (userId != null) {
            for (Scope scope : List.of(Scope.REAUTH_USER, Scope.REVOKE_USER)) deleteBucket(scope, userId.toString());
            for (String table : List.of("face_challenge", "face_template", "face_consent_record", "jwt_revocation",
                    "operation_log", "sys_user")) db.update("DELETE FROM " + table + " WHERE user_id=?", userId);
        }
        if (floor != null) {
            // These events omit account/trace identifiers by design; the suite owns the serialized app fixture.
            db.update("DELETE FROM operation_log WHERE log_id>? AND user_id IS NULL AND module_name='FACE_AUTH'"
                    + " AND request_path=?", floor, LOGIN);
        }
    }

    @ParameterizedTest
    @EnumSource(value = Reply.class, names = "PASS", mode = EnumSource.Mode.EXCLUDE)
    void actualTransportFailureConsumesChallengeAndLeavesPasswordAndRbacIndependent(Reply reply) throws Exception {
        String bearer = passwordSession();
        String challenge = challenge();
        var before = template();
        LocalDateTime lastLogin = lastLogin();
        provider.reply = reply;
        try {
            faceFailure(faceLogin(challenge), 503, "FACE_SERVICE_UNAVAILABLE")
                    .andExpect(result -> noPrivate(result.getResponse().getContentAsString(), challenge, bearer, username));
        } finally {
            provider.release.countDown();
        }
        assertThat(provider.calls.get()).as("provider request count; no retries").isOne();
        assertThat(provider.redirects.get()).isZero();
        assertThat(provider.badRequest.get()).isZero();
        assertChallenge(challenge, "CONSUMED");
        assertThat(template()).usingRecursiveComparison().isEqualTo(before);
        assertThat(lastLogin()).isEqualTo(lastLogin);
        assertFaceAudit("FACE_SERVICE_ERROR", "FAILED", LOGIN, 1);
        passwordAndRbac(bearer);
        String fresh = passwordSession();
        passwordAndRbac(fresh);
        mvc.perform(authenticated(get(STATUS), bearer)).andExpect(status().isOk());
        mvc.perform(revoke(bearer)).andExpect(status().isOk()).andExpect(jsonPath("$.data.status").value("REVOKED"));
        assertThat(db.queryForObject("""
                SELECT COUNT(*) FROM face_template WHERE user_id=? AND status='REVOKED'
                 AND embedding_ciphertext IS NULL AND aes_nonce IS NULL AND aes_tag IS NULL
                """, Integer.class, userId)).isOne();
        logoutAndConfirm(fresh);
        assertRedactedAudits();
        noPrivate(logs.toString(), challenge, bearer, username, fresh);
        noTemplatePayload(logs.toString(), before);
    }

    @Test
    void featureDisabledDoesNotConsumeChallengeOrBlockCoreStatusAndRevoke() throws Exception {
        String challenge = challenge();
        properties.setEnabled(false);
        faceFailure(faceLogin(challenge), 503, "FACE_SERVICE_UNAVAILABLE");
        assertChallenge(challenge, "ISSUED");
        assertThat(provider.calls.get()).isZero();
        String bearer = passwordSession();
        passwordAndRbac(bearer);
        mvc.perform(authenticated(get(STATUS), bearer)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.faceServiceAvailable").value(false));
        mvc.perform(revoke(bearer)).andExpect(status().isOk()).andExpect(jsonPath("$.data.status").value("REVOKED"));
        logoutAndConfirm(bearer);
        assertRedactedAudits();
        noPrivate(logs.toString(), challenge, bearer, username);
    }

    @Test
    void deniedCheckpointClosesPasswordFaceAndExistingSessionUntilNormalReadsResume() throws Exception {
        String bearer = passwordSession();
        String challenge = challenge();
        var before = template();
        var lastLogin = lastLogin();
        fault.arm(0);
        try {
            faceFailure(faceLogin(challenge), 503, "FACE_SERVICE_UNAVAILABLE")
                    .andExpect(result -> noPrivate(result.getResponse().getContentAsString(), challenge, bearer));
            for (var request : List.of(passwordLogin(), authenticated(get(ME), bearer),
                    authenticated(get(STATUS), bearer), revoke(bearer), authenticated(post("/api/auth/logout"), bearer))) {
                mvc.perform(request).andExpect(status().isServiceUnavailable()).andExpect(jsonPath("$.code").value(503))
                        .andExpect(jsonPath("$.data.errorCode").doesNotExist())
                        .andExpect(jsonPath("$.data.token").doesNotExist())
                        .andExpect(result -> noPrivate(result.getResponse().getContentAsString(), challenge, bearer));
            }
            mvc.perform(get("/api/health")).andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.database").value("UP"))
                    .andExpect(jsonPath("$.data.redisStatus").value("DISABLED"))
                    .andExpect(jsonPath("$.data.revocationStoreStatus").value("DB_REVOCATION_UNAVAILABLE"));
            assertThat(fault.denials).hasValue(7);
        } finally {
            fault.disarm();
        }
        assertChallenge(challenge, "CONSUMED");
        assertThat(template()).usingRecursiveComparison().isEqualTo(before);
        assertThat(lastLogin()).isEqualTo(lastLogin);
        assertThat(provider.calls.get()).isOne();
        assertFaceAudit("FACE_SERVICE_ERROR", "FAILED", LOGIN, 1);
        passwordAndRbac(bearer);
        passwordAndRbac(passwordSession());
        mvc.perform(get("/api/health")).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.revocationStoreStatus").value("DB_PRIMARY_UP"));
        mvc.perform(authenticated(post("/api/auth/logout"), bearer)).andExpect(status().isOk());
        mvc.perform(authenticated(get(ME), bearer)).andExpect(status().isUnauthorized());
        assertRedactedAudits();
        assertThat(logs.toString().contains(RevocationEvents.REVOCATION_DB_UNAVAILABLE)).isTrue();
        noPrivate(logs.toString(), challenge, bearer, username);
        noTemplatePayload(logs.toString(), before);
    }

    @Test
    void checkpointDeniedAfterFilterKeepsReauthErrorLocalAndWritesNoChallenge() throws Exception {
        String bearer = passwordSession();
        fault.arm(1); // Allow the JWT filter's authoritative read; deny reauth's later read.
        try {
            faceFailure(reauth(bearer), 503, "FACE_SERVICE_UNAVAILABLE")
                    .andExpect(result -> noPrivate(result.getResponse().getContentAsString(), bearer));
            assertThat(fault.denials).hasValue(1);
        } finally {
            fault.disarm();
        }
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_challenge WHERE user_id=?", Integer.class, userId)).isZero();
        assertFaceAudit("FACE_REAUTH_SUCCESS", "SUCCESS", REAUTH, 0);
        mvc.perform(reauth(bearer)).andExpect(status().isOk()).andExpect(jsonPath("$.data.challengeId").isNotEmpty());
        assertRedactedAudits();
        noPrivate(logs.toString(), bearer, username);
    }

    private String passwordSession() throws Exception {
        return "Bearer " + data(mvc.perform(passwordLogin()).andExpect(status().isOk())).required("token").asText();
    }

    private MockHttpServletRequestBuilder passwordLogin() throws Exception {
        return json(post("/api/auth/login"), Map.of("username", username, "password", PASSWORD));
    }

    private String challenge() throws Exception {
        return data(mvc.perform(json(post(CHALLENGE), Map.of("username", username))).andExpect(status().isOk()))
                .required("challengeId").asText();
    }

    private MockHttpServletRequestBuilder faceLogin(String challenge) {
        String boundary = "p1fault";
        var body = new ByteArrayOutputStream();
        body.writeBytes(("--p1fault\r\nContent-Disposition: form-data; name=\"challengeId\"\r\n\r\n" + challenge
                + "\r\n--p1fault\r\nContent-Disposition: form-data; name=\"username\"\r\n\r\n" + username + "\r\n")
                .getBytes(StandardCharsets.US_ASCII));
        for (int i = 0; i < 3; i++) {
            body.writeBytes(("--p1fault\r\nContent-Disposition: form-data; name=\"frames\"; filename=\"fixture.jpg\""
                    + "\r\nContent-Type: image/jpeg\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            body.writeBytes(new byte[]{(byte) 0xff, (byte) 0xd8, (byte) 0xff});
            body.writeBytes((FRAME + "\r\n").getBytes(StandardCharsets.US_ASCII));
        }
        body.writeBytes(("--" + boundary + "--\r\n").getBytes(StandardCharsets.US_ASCII));
        return requestIdentity(post(LOGIN).contentType("multipart/form-data; boundary=" + boundary).content(body.toByteArray()));
    }

    private MockHttpServletRequestBuilder reauth(String bearer) throws Exception {
        return authenticated(json(post(REAUTH), Map.of("purpose", "UPDATE", "currentPassword", PASSWORD,
                "consentAccepted", true, "consentVersion", properties.getConsentVersion())), bearer);
    }

    private MockHttpServletRequestBuilder revoke(String bearer) throws Exception {
        return authenticated(json(post(REVOKE), Map.of("currentPassword", PASSWORD)), bearer);
    }

    private static MockHttpServletRequestBuilder json(MockHttpServletRequestBuilder request, Map<String, ?> body)
            throws Exception {
        return requestIdentity(request.contentType("application/json").content(WIRE.writeValueAsBytes(body)));
    }

    private static MockHttpServletRequestBuilder requestIdentity(MockHttpServletRequestBuilder request) {
        return request.header("X-Forwarded-For", FORWARDED).header("User-Agent", AGENT).with(servlet -> {
            servlet.setRemoteAddr(REMOTE);
            return servlet;
        });
    }

    private static MockHttpServletRequestBuilder authenticated(MockHttpServletRequestBuilder request, String bearer) {
        return request.header("Authorization", bearer);
    }

    private JsonNode data(ResultActions result) throws Exception {
        return WIRE.readTree(result.andReturn().getResponse().getContentAsByteArray()).required("data");
    }

    private ResultActions faceFailure(MockHttpServletRequestBuilder request, int http, String code) throws Exception {
        return error(mvc.perform(request), http, code).andExpect(jsonPath("$.data.token").doesNotExist())
                .andExpect(jsonPath("$.data.user").doesNotExist());
    }

    private void passwordAndRbac(String bearer) throws Exception {
        mvc.perform(authenticated(get(ME), bearer)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.username").value(username));
        mvc.perform(authenticated(get("/api/persons"), bearer)).andExpect(status().isOk());
        mvc.perform(authenticated(json(post("/api/persons"), Map.of("name", "p1 synthetic fixture", "gender", "M",
                "idCard", "110101199901019998")), bearer)).andExpect(status().isForbidden());
    }

    private void logoutAndConfirm(String bearer) throws Exception {
        mvc.perform(authenticated(post("/api/auth/logout"), bearer)).andExpect(status().isOk());
        mvc.perform(authenticated(get(ME), bearer)).andExpect(status().isUnauthorized());
    }

    private void assertChallenge(String challenge, String expected) throws Exception {
        byte[] hash = MessageDigest.getInstance("SHA-256").digest(challenge.getBytes(StandardCharsets.US_ASCII));
        assertThat(db.queryForObject("SELECT status FROM face_challenge WHERE challenge_id_hash=?", String.class, hash))
                .isEqualTo(expected);
    }

    private LocalDateTime lastLogin() {
        return db.queryForObject("SELECT last_login_time FROM sys_user WHERE user_id=?", LocalDateTime.class, userId);
    }

    private Map<String, Object> template() {
        return db.queryForMap("SELECT * FROM face_template WHERE user_id=?", userId);
    }

    private void assertFaceAudit(String event, String result, String path, int count) {
        assertThat(db.queryForObject("""
                SELECT COUNT(*) FROM operation_log WHERE log_id>? AND module_name='FACE_AUTH' AND operation_type=?
                AND operation_result=? AND request_path=?
                """, Integer.class, floor, event, result, path)).isEqualTo(count);
    }

    private void assertRedactedAudits() {
        assertThat(db.queryForObject("""
                SELECT COUNT(*) FROM operation_log WHERE log_id>? AND module_name='FACE_AUTH' AND
                (COALESCE(request_method,'') <> 'POST' OR ip_address IS NOT NULL OR user_agent IS NOT NULL
                 OR target_table IS NOT NULL OR target_id IS NOT NULL OR error_message IS NOT NULL OR detail IS NOT NULL
                 OR operation_time IS NULL OR (request_path=? AND operation_result='FAILED' AND user_id IS NOT NULL))
                """, Integer.class, floor, LOGIN)).isZero();
    }

    private static void noPrivate(String text, String... extra) {
        for (String marker : List.of(PASSWORD, FRAME, INTERNAL_TOKEN, KEY, RATE_KEY, PRIVATE, FORWARDED, REMOTE, AGENT,
                "jwt_revocation_checkpoint", "SELECT command denied", "face_p1_fault", "0.27182817", "srv-p1-fixture")) {
            assertFalse(text.contains(marker), "private marker was present in a response or log");
        }
        for (String marker : extra) {
            String secret = marker.startsWith("Bearer ") ? marker.substring(7) : marker;
            assertFalse(text.contains(secret), "private request identifier or JWT was present in a response or log");
        }
    }

    private static void noTemplatePayload(String logs, Map<String, Object> row) {
        for (String field : List.of("embedding_ciphertext", "aes_nonce", "aes_tag")) {
            byte[] bytes = (byte[]) row.get(field);
            assertFalse(logs.contains(Base64.getEncoder().encodeToString(bytes))
                    || logs.contains(HexFormat.of().formatHex(bytes)), "encrypted template payload was present in logs");
        }
    }

    private void deleteBucket(Scope scope, String subject) throws Exception {
        var mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(Base64.getDecoder().decode(RATE_KEY), "HmacSHA256"));
        mac.update(("face-auth/rate-limit/v1\0" + scope.name() + "\0").getBytes(StandardCharsets.US_ASCII));
        db.update("DELETE FROM face_rate_limit WHERE scope_key=?", mac.doFinal(subject.getBytes(StandardCharsets.UTF_8)));
    }

    enum Reply {
        PASS, HEADER_THEN_STALL, REDIRECT, CLOSED_AFTER_REQUEST, MALFORMED_JSON, WRONG_MODEL,
        PROVIDER_503, PROVIDER_401, OVERSIZED, BARE_NAN
    }

    private static final class Provider implements AutoCloseable {
        private static final Pattern REQUEST_ID = Pattern.compile("name=\"requestId\"\\r\\n[^\\r\\n]+"
                + "\\r\\n\\r\\n([0-9a-f-]{36})\\r\\n");
        private final HttpServer server;
        private final java.util.concurrent.ExecutorService workers = Executors.newCachedThreadPool();
        private final AtomicInteger calls = new AtomicInteger();
        private final AtomicInteger redirects = new AtomicInteger();
        private final AtomicInteger badRequest = new AtomicInteger();
        private volatile CountDownLatch release = new CountDownLatch(1);
        private volatile Reply reply = Reply.PASS;

        Provider() throws IOException {
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.setExecutor(workers);
            FixtureReadiness.install(server, INTERNAL_TOKEN);
            server.createContext("/internal/v1/face/analyze", this::respond);
            server.createContext("/unexpected-redirect", request -> {
                try (request) { redirects.incrementAndGet(); request.sendResponseHeaders(401, -1); }
            });
            server.start();
        }

        String origin() { return "http://127.0.0.1:" + server.getAddress().getPort(); }

        void reset() {
            release.countDown();
            release = new CountDownLatch(1);
            calls.set(0);
            redirects.set(0);
            badRequest.set(0);
            reply = Reply.PASS;
        }

        private void respond(HttpExchange x) throws IOException {
            try (x) {
                calls.incrementAndGet();
                byte[] request = x.getRequestBody().readNBytes(8192);
                var id = REQUEST_ID.matcher(new String(request, StandardCharsets.ISO_8859_1));
                if (!"POST".equals(x.getRequestMethod()) || x.getRequestHeaders().containsKey("Authorization")
                        || !INTERNAL_TOKEN.equals(x.getRequestHeaders().getFirst("X-Face-Internal-Token"))
                        || request.length == 8192 || !id.find()) {
                    badRequest.incrementAndGet();
                    x.sendResponseHeaders(401, -1);
                    return;
                }
                switch (reply) {
                    case CLOSED_AFTER_REQUEST -> { } // No response headers.
                    case REDIRECT -> {
                        x.getResponseHeaders().set("Location", origin() + "/unexpected-redirect");
                        x.sendResponseHeaders(307, -1);
                    }
                    case HEADER_THEN_STALL -> {
                        var gate = release;
                        x.getResponseHeaders().set("Content-Type", "application/json");
                        x.sendResponseHeaders(200, 0);
                        x.getResponseBody().write('{');
                        x.getResponseBody().flush();
                        if (!gate.await(9, SECONDS)) badRequest.incrementAndGet();
                    }
                    case MALFORMED_JSON -> body(x, 200, "{\"private\":\"" + PRIVATE + "\"");
                    case PROVIDER_503 -> body(x, 503, """
                            {"status":"REJECT","requestId":"srv-p1-fixture","errorCode":"SERVICE_NOT_READY"}
                            """);
                    case PROVIDER_401 -> body(x, 401, "{\"private\":\"" + PRIVATE + "\"}");
                    case OVERSIZED -> body(x, 200, PRIVATE.repeat(1024));
                    case WRONG_MODEL, BARE_NAN, PASS -> {
                        String json = WIRE.writeValueAsString(Map.of(
                                "status", "PASS", "requestId", id.group(1),
                                "modelVersion", reply == Reply.WRONG_MODEL ? PRIVATE : "p1-fault-model",
                                "preprocessVersion", "p1-fault-preprocess", "policyVersion", "p1-fault-policy",
                                "selectedFrameIndex", 0, "embedding", vector(),
                                "qualitySummary", Map.of("singleFace", true, "qualityGatePassed", true),
                                "livenessSummary", Map.of("activePassed", true, "passivePassed", true, "continuityPassed", true),
                                "elapsedMs", 1));
                        if (reply == Reply.BARE_NAN) {
                            String sample = Float.toString(vector()[1]);
                            if (!json.contains(sample)) badRequest.incrementAndGet();
                            json = json.replace(sample, "NaN");
                        }
                        body(x, 200, json);
                    }
                }
            } catch (InterruptedException stop) {
                Thread.currentThread().interrupt();
            }
        }

        static float[] vector() {
            var vector = new float[128];
            vector[1] = 0.27182817f;
            vector[0] = (float) Math.sqrt(1 - vector[1] * vector[1]);
            return vector;
        }

        private static void body(HttpExchange x, int status, String body) throws IOException {
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            x.getResponseHeaders().set("Content-Type", "application/json");
            x.sendResponseHeaders(status, bytes.length);
            x.getResponseBody().write(bytes);
        }

        @Override public void close() throws InterruptedException {
            release.countDown();
            server.stop(0);
            workers.shutdownNow();
            assertThat(workers.awaitTermination(5, SECONDS)).isTrue();
        }
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class PermissionFaultConfig {
        @Bean PermissionFault checkpointPermissionFault() throws Exception {
            var denied = FaceP1MySql84TestDb.requireFaultPrincipal();
            var factory = new SqlSessionFactoryBean();
            factory.setDataSource(new DriverManagerDataSource(denied.url(), denied.username(), denied.password()));
            factory.setMapperLocations(new ClassPathResource("mapper/JwtRevocationMapper.xml"));
            return new PermissionFault(factory.getObject());
        }
    }

    @Intercepts(@Signature(type = Executor.class, method = "query", args = {
            MappedStatement.class, Object.class, RowBounds.class, ResultHandler.class}))
    static final class PermissionFault implements Interceptor {
        private final SqlSessionFactory denied;
        private final ThreadLocal<Integer> readsBeforeFault = new ThreadLocal<>();
        private final AtomicInteger denials = new AtomicInteger();

        PermissionFault(SqlSessionFactory denied) { this.denied = denied; }

        void arm(int skip) { readsBeforeFault.set(skip); denials.set(0); }
        void disarm() { readsBeforeFault.remove(); }

        @Override public Object intercept(Invocation invocation) throws Throwable {
            Integer skip = readsBeforeFault.get();
            String statement = ((MappedStatement) invocation.getArgs()[0]).getId();
            String ns = JwtRevocationMapper.class.getName() + ".";
            if (skip == null || !(statement.equals(ns + "selectCheckpoint")
                    || statement.equals(ns + "selectAuthoritativeState"))) return invocation.proceed();
            if (skip > 0) {
                readsBeforeFault.set(skip - 1);
                return invocation.proceed();
            }
            // Re-execute the exact mapped read against the guarded restricted principal. MySQL must reject it;
            // the real store, filter and controller handle the resulting mapper exception without a Mockito stub.
            try (var session = denied.openSession(true)) {
                return session.selectList(statement, invocation.getArgs()[1]);
            } catch (RuntimeException error) {
                for (Throwable cause = error; cause != null; cause = cause.getCause()) {
                    if (cause instanceof SQLException sql && sql.getErrorCode() == 1142
                            && "42000".equals(sql.getSQLState())) {
                        denials.incrementAndGet();
                        break;
                    }
                }
                throw error;
            }
        }
    }
}
