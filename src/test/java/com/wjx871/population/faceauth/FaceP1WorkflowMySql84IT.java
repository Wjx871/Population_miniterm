package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.error;
import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.upload;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService.Binding;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService.EncryptedTemplate;
import com.wjx871.population.faceauth.inference.HttpFaceInferenceClient;
import com.wjx871.population.security.JwtService;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.parallel.ResourceLock;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

/** E2: migrated MySQL/InnoDB and the real Java HTTP client. The loopback provider has no models. */
@SpringBootTest(properties = {
        "spring.datasource.hikari.connection-init-sql=SET SESSION time_zone = '+08:00'",
        "population.redis.enabled=false",
        "population.s2.remote.enabled=false",
        "population.scheduling.enabled=false",
        "security.jwt.revocation.mode=DURABLE_DB_REQUIRED",
        "security.jwt.secret=p1-workflow-synthetic-jwt-key-for-isolated-test-only",
        "face.auth.enabled=true", "face.auth.service-available=true",
        "face.auth.consent-version=" + FaceP1WorkflowMySql84IT.CONSENT,
        "face.auth.model-bundle-version=" + FaceP1WorkflowMySql84IT.MODEL,
        "face.auth.preprocess-version=" + FaceP1WorkflowMySql84IT.PREPROCESS,
        "face.auth.policy-version=" + FaceP1WorkflowMySql84IT.POLICY,
        "face.auth.inference.token=" + FaceP1WorkflowMySql84IT.INTERNAL_TOKEN,
        "face.auth.inference.read-timeout-ms=8000",
        "face.auth.template-key.version=" + FaceP1WorkflowMySql84IT.CURRENT_KEY,
        "face.auth.template-key.material=" + FaceP1WorkflowMySql84IT.CURRENT_MATERIAL,
        "face.auth.template-key.previous=" + FaceP1WorkflowMySql84IT.OLD_KEY + "="
                + FaceP1WorkflowMySql84IT.OLD_MATERIAL,
        "face.auth.rate-limit.key=" + FaceP1WorkflowMySql84IT.LIMIT_KEY
})
@AutoConfigureMockMvc(print = MockMvcPrint.NONE, printOnlyOnFailure = false)
@DirtiesContext
@ResourceLock("face-p1-app")
class FaceP1WorkflowMySql84IT {
    static final String CONSENT = "face-consent-p1-fixture";
    static final String MODEL = "p1-http-model-fixture";
    static final String PREPROCESS = "p1-http-preprocess-fixture";
    static final String POLICY = "p1-http-policy-fixture";
    static final String INTERNAL_TOKEN = "p1-synthetic-loopback-only";
    static final String CURRENT_KEY = "p1-key-current";
    static final String OLD_KEY = "p1-key-previous";
    // Public, deterministic test data. These values are never used outside this isolated test.
    static final String CURRENT_MATERIAL = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    static final String OLD_MATERIAL = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
    static final String LIMIT_KEY = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";
    private static final String PASSWORD = "p1-synthetic-password";
    private static final String STATUS = "/api/me/face/status";
    private static final String REAUTH = "/api/me/face/reauth";
    private static final String ENROLL = "/api/me/face/enroll";
    private static final String UPDATE = "/api/me/face/template/update";
    private static final String REVOKE = "/api/me/face/revoke";
    private static final String CHALLENGE = "/api/auth/face/challenge";
    private static final String LOGIN = "/api/auth/face/login";
    private static final String IP = "192.0.2.181";
    private static final LocalDateTime OLD_LOGIN = LocalDateTime.of(2020, 1, 1, 0, 0);
    private static InferenceFixture provider;

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired JdbcTemplate db;
    @Autowired JwtService jwt;
    @Autowired PasswordEncoder passwords;
    @Autowired HttpFaceInferenceClient inference;
    @Autowired FaceTemplateCryptoService crypto;
    @Autowired FaceAuthProperties properties;
    private final List<Account> accounts = new ArrayList<>();
    private final List<byte[]> rateRows = new ArrayList<>();
    private final List<byte[]> issued = new ArrayList<>();
    private Long auditFloor;

    @DynamicPropertySource
    static void configure(DynamicPropertyRegistry registry) throws IOException {
        FaceP1MySql84TestDb.properties(registry);
        provider = new InferenceFixture();
        registry.add("face.auth.inference.base-url", provider::origin);
    }

    @AfterAll
    static void stopProvider() {
        if (provider != null) provider.close();
    }

    @BeforeEach
    void resetFixture() {
        assertThat(inference.isConfigured())
                .as("real Java client; requires -Djdk.httpclient.disableRetryConnect=true at JVM startup")
                .isTrue();
        provider.reset();
        auditFloor = db.queryForObject("SELECT COALESCE(MAX(log_id),0) FROM operation_log", Long.class);
    }

    @AfterEach
    void cleanFixtures() {
        properties.setEnabled(true);
        for (byte[] id : issued) db.update("DELETE FROM face_challenge WHERE challenge_id_hash=?", id);
        for (byte[] digest : rateRows) db.update("DELETE FROM face_rate_limit WHERE scope_key=?", digest);
        for (Account account : accounts) {
            db.update("DELETE FROM face_challenge WHERE user_id=?", account.id());
            db.update("DELETE FROM face_consent_record WHERE user_id=?", account.id());
            db.update("DELETE FROM face_template WHERE user_id=?", account.id());
            db.update("DELETE FROM jwt_revocation WHERE user_id=?", account.id());
            db.update("DELETE FROM operation_log WHERE user_id=?", account.id());
            db.update("DELETE FROM sys_user WHERE user_id=?", account.id());
        }
        if (auditFloor != null) {
            // Anonymous failures deliberately have no account identity; this class has the app fixture lock.
            db.update("""
                    DELETE FROM operation_log WHERE log_id > ? AND user_id IS NULL
                    AND module_name='FACE_AUTH' AND request_path IN (?, ?, ?)
                    """, auditFloor, LOGIN, ENROLL, UPDATE);
        }
        assertThat(provider.errors.get()).as("private HTTP fixture protocol errors").isZero();
    }

    @Test
    void enrollmentUpdateRevokeAndReEnrollmentPreserveStateAndErasePayload() throws Exception {
        Account account = account("QUERY_VIEWER");
        String auth = loginPassword(account);
        var initial = faceStatus(auth);
        assertStatus(initial, "NOT_ENROLLED", true, false, false);
        assertThat(initial.path("consent").path("version").asText()).isEqualTo(CONSENT);
        mvc.perform(get(STATUS)).andExpect(status().isUnauthorized());
        error(revoke(auth, "wrong-fixture-password"), 422, "REAUTH_FAILED");
        assertThat(data(revoke(auth, PASSWORD).andExpect(status().isOk()))).isEqualTo(initial);

        Instant before = Instant.now().minusSeconds(1);
        var enrolled = enroll(auth);
        assertStatus(enrolled, "ACTIVE", false, true, true);
        assertThat(faceStatus(auth)).isEqualTo(enrolled);
        var first = active(account);
        assertEncrypted(first);
        assertThat(first.rowVersion()).isZero();
        assertThat(first.version()).isEqualTo(enrolled.path("templateVersion").asText());
        assertThat(enrolled.path("enrolledAt").asLong()).isEqualTo(epoch(first.enrolledAt()));
        assertThat(Instant.ofEpochMilli(epoch(first.enrolledAt()))).isBetween(before, Instant.now().plusSeconds(1));
        assertThat(enrolled.path("updatedAt").asLong()).isEqualTo(epoch(first.updatedAt()));

        var failedUpdate = validReauth(auth, "UPDATE");
        provider.reply = Reply.LIVENESS_REJECT;
        error(self(UPDATE, auth, failedUpdate), 422, "LIVENESS_FAILED");
        assertThat(challenge(failedUpdate).status()).isEqualTo("CONSUMED");
        assertThat(active(account)).usingRecursiveComparison().isEqualTo(first);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_consent_record WHERE user_id=?",
                Integer.class, account.id())).isEqualTo(1);
        provider.reply = Reply.FIRST_VECTOR;
        var updated = data(self(UPDATE, auth, validReauth(auth, "UPDATE")).andExpect(status().isOk()));
        var second = active(account);
        assertEncrypted(second);
        assertThat(second.id()).isEqualTo(first.id());
        assertThat(second.rowVersion()).isEqualTo(1);
        assertThat(second.enrolledAt()).isEqualTo(first.enrolledAt());
        assertThat(second.version()).isNotEqualTo(first.version());
        assertThat(second.encrypted().nonce()).isNotEqualTo(first.encrypted().nonce());
        assertThat(updated.path("enrolledAt")).isEqualTo(enrolled.path("enrolledAt"));
        assertThat(updated.path("updatedAt").asLong()).isEqualTo(epoch(second.updatedAt()));
        assertThat(db.queryForList("SELECT purpose FROM face_consent_record WHERE user_id=? ORDER BY consent_id",
                String.class, account.id())).containsExactly("ENROLL", "UPDATE");

        properties.setEnabled(false);
        var unavailable = faceStatus(auth);
        assertThat(unavailable.path("status").asText()).isEqualTo("ACTIVE");
        assertThat(unavailable.path("faceServiceAvailable").asBoolean()).isFalse();
        assertThat(unavailable.path("canUpdate").asBoolean()).isFalse();
        assertThat(unavailable.path("canRevoke").asBoolean()).isTrue();
        var revoked = data(revoke(auth, PASSWORD).andExpect(status().isOk()));
        assertThat(revoked.path("status").asText()).isEqualTo("REVOKED");
        assertThat(revoked.path("revokedAt").asLong()).isPositive();
        assertThat(revoked.path("templateVersion").isNull()).isTrue();
        assertThat(revoked.path("enrolledAt").isNull()).isTrue();
        assertThat(revoked.path("updatedAt").isNull()).isTrue();
        assertThat(data(revoke(auth, PASSWORD).andExpect(status().isOk()))).isEqualTo(revoked);
        assertThat(db.queryForObject("""
                SELECT COUNT(*) FROM face_template WHERE user_id=? AND status='REVOKED' AND active_user_id IS NULL
                  AND embedding_ciphertext IS NULL AND aes_nonce IS NULL AND aes_tag IS NULL AND row_version=2
                """, Integer.class, account.id())).isEqualTo(1);
        assertThat(db.queryForList("SELECT revoked_at FROM face_consent_record WHERE user_id=?",
                LocalDateTime.class, account.id())).hasSize(2)
                .allSatisfy(revocation -> assertThat(epoch(revocation)).isEqualTo(revoked.path("revokedAt").asLong()));
        mvc.perform(get("/api/auth/me").header("Authorization", auth)).andExpect(status().isOk());
        assertThat(loginPassword(account)).startsWith("Bearer ");

        properties.setEnabled(true);
        var again = enroll(auth);
        assertStatus(again, "ACTIVE", false, true, true);
        assertThat(again.path("templateVersion").asText()).isNotIn(first.version(), second.version());
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_template WHERE user_id=?", Integer.class,
                account.id())).isEqualTo(2);
        assertThat(provider.calls.get()).isEqualTo(4);
        assertSafeFaceAudit(account);
    }

    @Test
    void roleCodeRestrictsOnlySystemAdminAndLegacyTemplateRemainsRevocable() throws Exception {
        Account promoted = account("APPROVER");
        Account revoked = account("QUERY_VIEWER");
        String approver = loginPassword(promoted);
        String other = loginPassword(revoked);
        assertStatus(faceStatus(approver), "NOT_ENROLLED", true, false, false);
        assertStatus(enroll(approver), "ACTIVE", false, true, true);
        enroll(other);
        revoke(other, PASSWORD).andExpect(status().isOk());
        assertThat(db.update("""
                UPDATE sys_user SET role_id=(SELECT role_id FROM sys_role WHERE role_code='SYSTEM_ADMIN')
                WHERE user_id=?
                """, promoted.id())).isEqualTo(1);
        String admin = loginPassword(promoted);
        var legacy = faceStatus(admin);
        assertThat(legacy.path("status").asText()).isEqualTo("ACTIVE");
        assertThat(legacy.path("roleRestricted").asBoolean()).isTrue();
        assertThat(legacy.path("canEnroll").asBoolean()).isFalse();
        assertThat(legacy.path("canUpdate").asBoolean()).isFalse();
        assertThat(legacy.path("canRevoke").asBoolean()).isTrue();
        error(reauth(admin, "UPDATE", true, CONSENT, PASSWORD), 403, "FACE_FORBIDDEN");

        for (String name : List.of(promoted.name(), revoked.name(), "p1-unknown-" + UUID.randomUUID())) {
            var id = loginChallenge(name, IP);
            assertThat(challenge(id).userId()).isNull();
            assertThat(challenge(id).template()).isNull();
            noToken(faceLogin(name, id, IP), 401, "FACE_AUTH_FAILED");
            assertThat(challenge(id).status()).isEqualTo("CONSUMED");
        }
        var result = data(revoke(admin, PASSWORD).andExpect(status().isOk()));
        assertThat(result.path("status").asText()).isEqualTo("REVOKED");
        assertThat(result.path("canEnroll").asBoolean()).isFalse();
        assertThat(provider.calls.get()).isEqualTo(5);
    }

    @Test
    void reauthRequiresConsentAndPasswordAndCommitsSessionBoundChallengeBeforeInference() throws Exception {
        Account account = account("QUERY_VIEWER");
        String auth = loginPassword(account);
        String another = loginPassword(account);
        error(reauth(auth, "ENROLL", false, CONSENT, PASSWORD), 422, "CONSENT_REQUIRED");
        error(reauth(auth, "ENROLL", true, "old-consent-fixture", PASSWORD), 409, "CONSENT_CHANGED");
        error(reauth(auth, "ENROLL", true, CONSENT, "wrong"), 422, "REAUTH_FAILED");
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_challenge WHERE user_id=?", Integer.class,
                account.id())).isZero();
        assertThat(reauthWindow(account).attempts()).isEqualTo(1);
        JsonNode payload = data(reauth(auth, "ENROLL", true, CONSENT, PASSWORD).andExpect(status().isOk()));
        var id = remember(payload);
        var row = challenge(id);
        assertThat(row.userId()).isEqualTo(account.id());
        assertThat(row.purpose()).isEqualTo("ENROLL");
        assertThat(row.status()).isEqualTo("ISSUED");
        assertThat(row.consent()).isEqualTo(CONSENT);
        assertThat(row.sessionHash()).containsExactly(hash(jwt.parseClaims(token(auth)).getId()));
        assertStoredUtcTtl(payload, row);
        error(self(ENROLL, another, id), 409, "CHALLENGE_INVALID");
        assertThat(challenge(id).status()).isEqualTo("ISSUED");
        assertThat(provider.calls.get()).isZero();

        provider.check = () -> {
            assertThat(challenge(id).status()).isEqualTo("CONSUMED");
            assertThat(challenge(id).consumedAt()).isNotNull();
            assertThat(db.queryForObject("SELECT COUNT(*) FROM face_template WHERE user_id=?", Integer.class,
                    account.id())).isZero();
        };
        provider.reply = Reply.LIVENESS_REJECT;
        error(self(ENROLL, auth, id), 422, "LIVENESS_FAILED");
        error(self(ENROLL, auth, id), 409, "CHALLENGE_INVALID");
        assertThat(challenge(id).status()).isEqualTo("CONSUMED");
        assertThat(provider.calls.get()).isEqualTo(1);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_consent_record WHERE user_id=?", Integer.class,
                account.id())).isZero();

        var expired = validReauth(auth, "ENROLL");
        db.update("""
                UPDATE face_challenge SET issued_at=TIMESTAMPADD(SECOND,-120,UTC_TIMESTAMP(3)),
                expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE challenge_id_hash=?
                """, hash(expired));
        error(self(ENROLL, auth, expired), 410, "CHALLENGE_EXPIRED");
        assertThat(provider.calls.get()).isEqualTo(1);
    }

    @Test
    void reauthSharesAccountBudgetAcrossSessionsAndEnforcesSixtySecondCooldown() throws Exception {
        Account account = account("QUERY_VIEWER");
        Account other = account("QUERY_VIEWER");
        String first = loginPassword(account);
        String second = loginPassword(account);
        for (int i = 0; i < 5; i++) {
            error(reauth(i % 2 == 0 ? first : second, "ENROLL", true, CONSENT, "wrong"),
                    422, "REAUTH_FAILED");
        }
        var full = reauthWindow(account);
        assertThat(full.attempts()).isEqualTo(5);
        assertThat(Duration.between(full.start(), full.end())).isEqualTo(Duration.ofSeconds(60));
        assertThat(full.lockedUntil()).isNull();
        assertThat(retryAfter(reauth(second, "ENROLL", true, CONSENT, PASSWORD))).isEqualTo(60);
        var blocked = reauthWindow(account);
        assertThat(blocked.attempts()).isEqualTo(5);
        assertThat(blocked.lockedUntil()).isEqualTo(blocked.expiresAt());
        assertThat(blocked.lockedUntil()).isAfterOrEqualTo(full.end());
        assertThat(retryAfter(reauth(first, "ENROLL", true, CONSENT, PASSWORD))).isBetween(1, 60);
        assertThat(reauthWindow(account)).isEqualTo(blocked);
        validReauth(loginPassword(other), "ENROLL");
        // Advance the persisted fixture window past the real DB clock; do not shorten the policy.
        assertThat(db.update("""
                UPDATE face_rate_limit SET window_start=TIMESTAMPADD(SECOND,-61,window_start),
                window_ends_at=TIMESTAMPADD(SECOND,-61,window_ends_at),
                locked_until=TIMESTAMPADD(SECOND,-61,locked_until), expires_at=TIMESTAMPADD(SECOND,-61,expires_at)
                WHERE scope_key=?
                """, limitDigest("REAUTH_USER", Long.toString(account.id())))).isEqualTo(1);
        validReauth(first, "ENROLL");
        var reset = reauthWindow(account);
        assertThat(reset.attempts()).isEqualTo(1);
        assertThat(reset.lockedUntil()).isNull();
        assertThat(Duration.between(reset.start(), reset.end())).isEqualTo(Duration.ofSeconds(60));
    }

    @Test
    void encryptedTemplateSupportsPreviousKeyAndRejectsAadOrTagTampering() throws Exception {
        Account account = account("QUERY_VIEWER");
        String auth = loginPassword(account);
        enroll(auth);
        var row = active(account);
        assertEncrypted(row);
        var bound = row.binding(account.id());
        assertThat(crypto.decrypt(bound, row.encrypted())).containsExactly(unit(0));
        for (Binding altered : List.of(
                row.binding(account.id() + 1),
                new Binding(account.id(), UUID.randomUUID().toString(), MODEL, PREPROCESS, POLICY),
                new Binding(account.id(), row.version(), "different-model", PREPROCESS, POLICY),
                new Binding(account.id(), row.version(), MODEL, "different-preprocess", POLICY),
                new Binding(account.id(), row.version(), MODEL, PREPROCESS, "different-policy"))) {
            cryptoFailure(() -> crypto.decrypt(altered, row.encrypted()));
        }
        var oldWriter = new FaceTemplateCryptoService(OLD_KEY, OLD_MATERIAL, "");
        var historical = oldWriter.encrypt(bound, unit(0));
        writePayload(row, historical);
        assertThat(active(account).encrypted().keyVersion()).isEqualTo(OLD_KEY);
        assertThat(crypto.decrypt(bound, active(account).encrypted())).containsExactly(unit(0));
        var currentOnly = new FaceTemplateCryptoService(CURRENT_KEY, CURRENT_MATERIAL, "");
        cryptoFailure(() -> currentOnly.decrypt(bound, historical));
        faceLogin(account.name(), loginChallenge(account.name(), IP), IP).andExpect(status().isOk());

        self(UPDATE, auth, validReauth(auth, "UPDATE")).andExpect(status().isOk());
        var updated = active(account);
        assertEncrypted(updated);
        assertThat(updated.version()).isNotEqualTo(row.version());
        assertThat(currentOnly.decrypt(updated.binding(account.id()), updated.encrypted())).containsExactly(unit(0));
        byte[] badTag = updated.encrypted().tag();
        badTag[0] ^= 1;
        assertThat(db.update("UPDATE face_template SET aes_tag=? WHERE template_id=?", badTag, updated.id()))
                .isEqualTo(1);
        var id = loginChallenge(account.name(), IP);
        noToken(faceLogin(account.name(), id, IP), 503, "FACE_SERVICE_UNAVAILABLE");
        assertThat(challenge(id).status()).isEqualTo("CONSUMED");
        assertThat(faceStatus(auth).path("status").asText()).isEqualTo("ACTIVE");
        assertThat(loginPassword(account)).startsWith("Bearer ");
    }

    @Test
    void faceLoginIsOneToOneAndUsesSameUserRbacAndDurableLogoutAsPassword() throws Exception {
        Account first = account("QUERY_VIEWER");
        Account other = account("QUERY_VIEWER");
        var passwordLogin = passwordLogin(first);
        String passwordBearer = bearer(passwordLogin.path("token").asText());
        enroll(passwordBearer);
        provider.reply = Reply.SECOND_VECTOR;
        enroll(loginPassword(other));
        db.update("UPDATE sys_user SET last_login_time=?,last_login_ip='192.0.2.2' WHERE user_id=?",
                OLD_LOGIN, first.id());

        var nonmatch = loginChallenge(first.name(), IP);
        noToken(faceLogin(first.name(), nonmatch, IP), 401, "FACE_AUTH_FAILED");
        assertThat(challenge(nonmatch).status()).isEqualTo("CONSUMED");
        assertThat(db.queryForObject("SELECT last_login_time FROM sys_user WHERE user_id=?", LocalDateTime.class,
                first.id())).isEqualTo(OLD_LOGIN);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM operation_log WHERE operation_type='FACE_LOGIN_SUCCESS' "
                + "AND user_id IN (?,?)", Integer.class, first.id(), other.id())).isZero();

        provider.reply = Reply.FIRST_VECTOR;
        var id = loginChallenge(first.name(), IP);
        assertThat(challenge(id).template()).isEqualTo(active(first).version());
        var face = data(faceLogin(first.name(), id, IP).andExpect(status().isOk()));
        assertThat(face.propertyStream().map(Map.Entry::getKey).toList())
                .containsExactlyInAnyOrder("token", "tokenType", "expiresIn", "user");
        assertThat(face.path("user")).isEqualTo(passwordLogin.path("user"));
        assertThat(face.path("tokenType")).isEqualTo(passwordLogin.path("tokenType"));
        assertThat(face.path("expiresIn")).isEqualTo(passwordLogin.path("expiresIn"));
        var faceToken = face.path("token").asText();
        assertThat(faceToken.isBlank()).isFalse();
        var claims = jwt.parseClaims(faceToken);
        assertThat(claims.getId().equals(jwt.parseClaims(token(passwordBearer)).getId())).isFalse();
        assertThat(challenge(id).status()).isEqualTo("CONSUMED");
        assertThat(db.queryForObject("SELECT last_login_time FROM sys_user WHERE user_id=?", LocalDateTime.class,
                first.id())).isAfter(OLD_LOGIN);
        assertThat(db.queryForObject("SELECT last_login_ip FROM sys_user WHERE user_id=?", String.class,
                first.id())).isNull();
        assertThat(data(mvc.perform(get("/api/auth/me").header("Authorization", bearer(faceToken)))
                .andExpect(status().isOk()))).isEqualTo(passwordLogin.path("user"));
        assertThat(data(mvc.perform(get("/api/persons").header("Authorization", bearer(faceToken)))
                .andExpect(status().isOk()))).isEqualTo(data(mvc.perform(get("/api/persons")
                .header("Authorization", passwordBearer)).andExpect(status().isOk())));

        mvc.perform(post("/api/auth/logout").header("Authorization", bearer(faceToken))).andExpect(status().isOk());
        assertThat(db.queryForObject("""
                SELECT expires_at_epoch_ms FROM jwt_revocation
                WHERE user_id=? AND jti_sha256=? AND revocation_reason='LOGOUT'
                """, Long.class, first.id(), HexFormat.of().formatHex(hash(claims.getId()))))
                .isEqualTo(claims.getExpiration().getTime());
        mvc.perform(get("/api/auth/me").header("Authorization", bearer(faceToken))).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/auth/me").header("Authorization", passwordBearer)).andExpect(status().isOk());
        assertThat(db.queryForList("SELECT operation_type FROM operation_log WHERE user_id=? "
                + "AND operation_type IN ('LOGIN_SUCCESS','FACE_LOGIN_SUCCESS') ORDER BY log_id",
                String.class, first.id())).containsExactly("LOGIN_SUCCESS", "FACE_LOGIN_SUCCESS");
        assertThat(provider.calls.get()).isEqualTo(4);
        assertSafeFaceAudit(first);
    }

    @Test
    void collationAliasCannotConsumeAnExactUsernamesMatchedChallenge() throws Exception {
        Account account = account("QUERY_VIEWER");
        enroll(loginPassword(account));
        String exact = account.name();
        String alias = exact.toUpperCase(Locale.ROOT);
        var canonicalId = loginChallenge(exact, IP);
        var canonical = challenge(canonicalId);
        assertThat(canonical.userId()).isEqualTo(account.id());
        assertThat(canonical.template()).isEqualTo(active(account).version());
        assertThat(db.queryForObject("""
                SELECT COUNT(*) FROM face_challenge WHERE challenge_id_hash=? AND normalized_username=?
                """, Integer.class, hash(canonicalId), alias))
                .as("historical MySQL collation really equates the spellings").isEqualTo(1);
        var aliasId = loginChallenge(alias, IP);
        assertThat(challenge(aliasId).userId()).isNull();
        assertThat(challenge(aliasId).template()).isNull();

        noToken(faceLogin(alias, canonicalId, IP), 409, "CHALLENGE_INVALID");
        assertThat(challenge(canonicalId).status()).isEqualTo("ISSUED");
        assertThat(provider.calls.get()).isEqualTo(1);
        noToken(faceLogin(exact, aliasId, IP), 409, "CHALLENGE_INVALID");
        assertThat(challenge(aliasId).status()).isEqualTo("ISSUED");
        noToken(faceLogin(alias, aliasId, IP), 401, "FACE_AUTH_FAILED");
        assertThat(challenge(aliasId).status()).isEqualTo("CONSUMED");
        faceLogin(exact, canonicalId, IP).andExpect(status().isOk());
        assertThat(challenge(canonicalId).status()).isEqualTo("CONSUMED");
    }

    @Test
    void publicRateLimitCannotBeBypassedBySocketRotationOrACollationAlias() throws Exception {
        Account account = account("QUERY_VIEWER");
        enroll(loginPassword(account));
        String exact = account.name();
        for (int i = 0; i < 5; i++) {
            noToken(faceLogin(exact, "opaque", "198.51.100." + (160 + i)), 409, "CHALLENGE_INVALID");
        }
        var matched = loginChallenge(exact, IP);
        assertThat(retryAfter(faceLogin(exact, matched, IP))).isEqualTo(60);
        assertThat(challenge(matched).status()).isEqualTo("ISSUED");
        String alias = exact.toUpperCase(Locale.ROOT);
        var unmatched = loginChallenge(alias, IP);
        assertThat(challenge(unmatched).userId()).isNull();
        assertThat(challenge(unmatched).template()).isNull();
        noToken(faceLogin(alias, matched, IP), 409, "CHALLENGE_INVALID");
        noToken(faceLogin(alias, unmatched, IP), 401, "FACE_AUTH_FAILED");
        assertThat(challenge(matched).status()).isEqualTo("ISSUED");
        assertThat(provider.calls.get()).isEqualTo(2);
    }

    private Account account(String role) {
        String name = "p1-flow-" + UUID.randomUUID().toString().replace("-", "");
        assertThat(db.update("""
                INSERT INTO sys_user(username,password_hash,role_id,department_id,real_name,status)
                SELECT ?, ?, r.role_id,d.department_id,'Synthetic fixture','ENABLED'
                FROM sys_role r CROSS JOIN sys_department d WHERE r.role_code=? AND d.department_code='QUERY'
                """, name, passwords.encode(PASSWORD), role)).isEqualTo(1);
        long id = db.queryForObject("SELECT user_id FROM sys_user WHERE username=?", Long.class, name);
        var account = new Account(id, name);
        accounts.add(account);
        keepRate("REAUTH_USER", Long.toString(id));
        keepRate("REVOKE_USER", Long.toString(id));
        return account;
    }

    private JsonNode passwordLogin(Account account) throws Exception {
        return data(mvc.perform(jsonPost("/api/auth/login", Map.of("username", account.name(), "password", PASSWORD)))
                .andExpect(status().isOk()));
    }

    private String loginPassword(Account account) throws Exception {
        return bearer(passwordLogin(account).path("token").asText());
    }

    private JsonNode faceStatus(String auth) throws Exception {
        return data(mvc.perform(get(STATUS).header("Authorization", auth)).andExpect(status().isOk()));
    }

    private static void assertStatus(JsonNode response, String state,
            boolean canEnroll, boolean canUpdate, boolean canRevoke) {
        assertThat(response.path("status").asText()).isEqualTo(state);
        assertThat(response.path("canEnroll").asBoolean()).isEqualTo(canEnroll);
        assertThat(response.path("canUpdate").asBoolean()).isEqualTo(canUpdate);
        assertThat(response.path("canRevoke").asBoolean()).isEqualTo(canRevoke);
        assertThat(response.path("faceServiceAvailable").asBoolean()).isTrue();
        assertThat(response.path("roleRestricted").asBoolean()).isFalse();
        assertThat(response.has("enrolledAt") && response.has("updatedAt") && response.has("revokedAt")
                && response.has("templateVersion")).isTrue();
    }

    private JsonNode enroll(String auth) throws Exception {
        return data(self(ENROLL, auth, validReauth(auth, "ENROLL")).andExpect(status().isOk()));
    }

    private ResultActions reauth(String auth, String purpose, boolean consent, String version, String password)
            throws Exception {
        return mvc.perform(jsonPost(REAUTH, Map.of("purpose", purpose, "consentAccepted", consent,
                "consentVersion", version, "currentPassword", password)).header("Authorization", auth));
    }

    private String validReauth(String auth, String purpose) throws Exception {
        return remember(data(reauth(auth, purpose, true, CONSENT, PASSWORD).andExpect(status().isOk())));
    }

    private ResultActions revoke(String auth, String password) throws Exception {
        return mvc.perform(jsonPost(REVOKE, Map.of("currentPassword", password)).header("Authorization", auth));
    }

    private ResultActions self(String endpoint, String auth, String id) throws Exception {
        return mvc.perform(upload(endpoint, null, "frames", id).header("Authorization", auth));
    }

    private String loginChallenge(String name, String ip) throws Exception {
        keepRate("LOGIN_CHALLENGE_USER", name);
        keepRate("LOGIN_CHALLENGE_IP", ip);
        var payload = data(mvc.perform(remote(jsonPost(CHALLENGE, Map.of("username", name)), ip))
                .andExpect(status().isOk()));
        assertThat(payload.propertyStream().map(Map.Entry::getKey).toList())
                .containsExactlyInAnyOrder("challengeId", "purpose", "action", "expiresAt", "expiresIn", "capturePolicy");
        assertThat(payload.path("purpose").asText()).isEqualTo("LOGIN");
        assertThat(payload.path("action").asText()).isIn("TURN_LEFT", "TURN_RIGHT");
        var id = remember(payload);
        var row = challenge(id);
        assertThat(row.username()).isEqualTo(name);
        assertStoredUtcTtl(payload, row);
        return id;
    }

    private ResultActions faceLogin(String name, String id, String ip) throws Exception {
        keepRate("LOGIN_ATTEMPT_USER", name);
        keepRate("LOGIN_ATTEMPT_IP", ip);
        return mvc.perform(remote(upload(LOGIN, name, "frames", id), ip));
    }

    private static MockHttpServletRequestBuilder remote(MockHttpServletRequestBuilder request, String ip) {
        return request.with(servlet -> {
            servlet.setRemoteAddr(ip);
            return servlet;
        });
    }

    private MockHttpServletRequestBuilder jsonPost(String endpoint, Object body) throws Exception {
        return post(endpoint).contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(body));
    }

    private JsonNode data(ResultActions response) throws Exception {
        return json.readTree(response.andReturn().getResponse().getContentAsByteArray()).path("data");
    }

    private void noToken(ResultActions response, int http, String code) throws Exception {
        error(response, http, code).andExpect(jsonPath("$.data.token").doesNotExist())
                .andExpect(jsonPath("$.data.user").doesNotExist());
    }

    private int retryAfter(ResultActions response) throws Exception {
        noToken(response, 429, "RATE_LIMITED");
        int seconds = data(response).path("retryAfterSeconds").asInt();
        assertThat(response.andReturn().getResponse().getHeader("Retry-After")).isEqualTo(Integer.toString(seconds));
        return seconds;
    }

    private String remember(JsonNode response) {
        String id = response.path("challengeId").asText();
        assertThat(id.matches("[A-Za-z0-9_-]{43}")).isTrue();
        issued.add(hash(id));
        return id;
    }

    private ChallengeRow challenge(String id) {
        return db.queryForObject("""
                SELECT user_id,normalized_username,session_jti_sha256,accepted_consent_version,
                  expected_template_version,purpose,status,issued_at,expires_at,consumed_at
                FROM face_challenge WHERE challenge_id_hash=?
                """, (r, n) -> new ChallengeRow(r.getObject(1, Long.class), r.getString(2), r.getBytes(3),
                r.getString(4), r.getString(5), r.getString(6), r.getString(7), r.getObject(8, LocalDateTime.class),
                r.getObject(9, LocalDateTime.class), r.getObject(10, LocalDateTime.class)), hash(id));
    }

    private void assertStoredUtcTtl(JsonNode payload, ChallengeRow row) {
        assertThat(db.queryForObject("SELECT @@session.time_zone", String.class)).isEqualTo("+08:00");
        assertThat(db.queryForObject("SELECT TIMESTAMPDIFF(HOUR,UTC_TIMESTAMP(3),NOW(3))", Integer.class))
                .isEqualTo(8);
        assertThat(Instant.ofEpochMilli(epoch(row.issuedAt())))
                .isBetween(Instant.now().minusSeconds(10), Instant.now().plusSeconds(1));
        assertThat(Duration.between(row.issuedAt(), row.expiresAt()))
                .isEqualTo(Duration.ofSeconds(properties.getChallengeTtlSeconds()));
        assertThat(payload.path("expiresIn").asLong()).isEqualTo(properties.getChallengeTtlSeconds());
        assertThat(payload.path("expiresAt").asLong()).isEqualTo(epoch(row.expiresAt()));
    }

    private Window reauthWindow(Account account) {
        return db.queryForObject("""
                SELECT window_start,window_ends_at,attempt_count,locked_until,expires_at
                FROM face_rate_limit WHERE scope_key=?
                """, (r, n) -> new Window(r.getObject(1, LocalDateTime.class), r.getObject(2, LocalDateTime.class),
                r.getInt(3), r.getObject(4, LocalDateTime.class), r.getObject(5, LocalDateTime.class)),
                limitDigest("REAUTH_USER", Long.toString(account.id())));
    }

    private TemplateRow active(Account account) {
        return db.queryForObject("""
                SELECT template_id,template_version,row_version,embedding_ciphertext,aes_nonce,aes_tag,key_version,
                       aad_version,model_version,preprocess_version,policy_version,enrolled_at,updated_at
                FROM face_template WHERE active_user_id=?
                """, (r, n) -> new TemplateRow(r.getLong(1), r.getString(2), r.getInt(3),
                new EncryptedTemplate(r.getBytes(4), r.getBytes(5), r.getBytes(6), r.getString(7), r.getString(8)),
                r.getString(9), r.getString(10), r.getString(11), r.getObject(12, LocalDateTime.class),
                r.getObject(13, LocalDateTime.class)), account.id());
    }

    private void assertEncrypted(TemplateRow row) {
        assertThat(row.encrypted().keyVersion()).isEqualTo(CURRENT_KEY);
        assertThat(row.encrypted().aadVersion()).isEqualTo("v1");
        assertThat(row.encrypted().ciphertext()).hasSize(512)
                .isNotEqualTo(ByteBuffer.allocate(512).order(ByteOrder.LITTLE_ENDIAN).putFloat(1f).array());
        assertThat(row.encrypted().nonce()).hasSize(12);
        assertThat(row.encrypted().tag()).hasSize(16);
        assertThat(row.model()).isEqualTo(MODEL);
        assertThat(row.preprocess()).isEqualTo(PREPROCESS);
        assertThat(row.policy()).isEqualTo(POLICY);
        assertThat(db.queryForObject("""
                SELECT COUNT(*) FROM face_template WHERE template_id=? AND OCTET_LENGTH(embedding_ciphertext)=512
                  AND OCTET_LENGTH(aes_nonce)=12 AND OCTET_LENGTH(aes_tag)=16
                """, Integer.class, row.id())).isEqualTo(1);
    }

    private void writePayload(TemplateRow row, EncryptedTemplate payload) {
        assertThat(db.update("""
                UPDATE face_template SET embedding_ciphertext=?,aes_nonce=?,aes_tag=?,key_version=?,aad_version=?
                WHERE template_id=?
                """, payload.ciphertext(), payload.nonce(), payload.tag(), payload.keyVersion(), payload.aadVersion(),
                row.id())).isEqualTo(1);
    }

    private void assertSafeFaceAudit(Account account) {
        assertThat(db.queryForObject("""
                SELECT COUNT(*) FROM operation_log WHERE user_id=? AND module_name='FACE_AUTH'
                AND (ip_address IS NOT NULL OR user_agent IS NOT NULL OR detail IS NOT NULL OR error_message IS NOT NULL
                  OR request_method IS NULL OR request_method <> 'POST')
                """, Integer.class, account.id())).isZero();
    }

    private static void cryptoFailure(org.assertj.core.api.ThrowableAssert.ThrowingCallable action) {
        assertThatThrownBy(action).isInstanceOfSatisfying(FaceAuthException.class,
                error -> assertThat(error.code()).isEqualTo(FaceErrorCode.FACE_SERVICE_UNAVAILABLE));
    }

    private void keepRate(String scope, String subject) {
        rateRows.add(limitDigest(scope, subject));
    }

    private static byte[] limitDigest(String scope, String subject) {
        try {
            var mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(Base64.getDecoder().decode(LIMIT_KEY), "HmacSHA256"));
            return mac.doFinal(("face-auth/rate-limit/v1\0" + scope + "\0" + subject)
                    .getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException ex) {
            throw new IllegalStateException(ex);
        }
    }

    private static long epoch(LocalDateTime value) {
        return value.toInstant(ZoneOffset.UTC).toEpochMilli();
    }

    private static byte[] hash(String value) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException ex) {
            throw new IllegalStateException(ex);
        }
    }

    private static String bearer(String raw) { return "Bearer " + raw; }
    private static String token(String bearer) { return bearer.substring("Bearer ".length()); }

    private static float[] unit(int i) {
        var values = new float[128];
        values[i] = 1;
        return values;
    }

    private record Account(long id, String name) {}
    private record ChallengeRow(Long userId, String username, byte[] sessionHash, String consent, String template,
                                String purpose, String status, LocalDateTime issuedAt, LocalDateTime expiresAt,
                                LocalDateTime consumedAt) {}
    private record Window(LocalDateTime start, LocalDateTime end, int attempts, LocalDateTime lockedUntil,
                          LocalDateTime expiresAt) {}
    private record TemplateRow(long id, String version, int rowVersion, EncryptedTemplate encrypted,
                               String model, String preprocess, String policy, LocalDateTime enrolledAt,
                               LocalDateTime updatedAt) {
        Binding binding(long userId) { return new Binding(userId, version, model, preprocess, policy); }
    }

    private enum Reply { FIRST_VECTOR, SECOND_VECTOR, LIVENESS_REJECT }

    private static final class InferenceFixture implements AutoCloseable {
        private static final ObjectMapper JSON = new ObjectMapper();
        private static final Pattern PART = Pattern.compile("Content-Disposition: form-data; name=\"([^\"]+)\"");
        private static final String ANALYZE = "/internal/v1/face/analyze";
        private final HttpServer server;
        private final AtomicInteger calls = new AtomicInteger();
        private final AtomicInteger errors = new AtomicInteger();
        private volatile Reply reply = Reply.FIRST_VECTOR;
        private volatile Runnable check = () -> {};

        InferenceFixture() throws IOException {
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext(ANALYZE, this::analyze);
            server.start();
        }

        String origin() { return "http://127.0.0.1:" + server.getAddress().getPort(); }

        void reset() {
            calls.set(0);
            errors.set(0);
            check = () -> {};
            reply = Reply.FIRST_VECTOR;
        }

        private void analyze(HttpExchange exchange) throws IOException {
            try (exchange) {
                try {
                    calls.incrementAndGet();
                    byte[] bytes = exchange.getRequestBody().readNBytes(4096);
                    String body = new String(bytes, StandardCharsets.ISO_8859_1);
                    var names = PART.matcher(body).results().map(m -> m.group(1)).toList();
                    if (!"POST".equals(exchange.getRequestMethod()) || !ANALYZE.equals(exchange.getRequestURI().getPath())
                            || exchange.getRequestURI().getRawQuery() != null
                            || !INTERNAL_TOKEN.equals(exchange.getRequestHeaders().getFirst("X-Face-Internal-Token"))
                            || exchange.getRequestHeaders().containsKey("Authorization")
                            || exchange.getRequestHeaders().containsKey("Cookie")
                            || body.contains(PASSWORD) || body.contains("p1-flow-") || bytes.length == 4096
                            || !names.equals(List.of("requestId", "purpose", "expectedAction", "policyVersion",
                                    "modelBundleVersion", "preprocessVersion", "frames", "frames", "frames"))) {
                        throw new IllegalArgumentException();
                    }
                    String id = textPart(body, "requestId");
                    UUID.fromString(id);
                    if (!List.of("ENROLL", "UPDATE", "LOGIN").contains(textPart(body, "purpose"))
                            || !List.of("TURN_LEFT", "TURN_RIGHT").contains(textPart(body, "expectedAction"))
                            || !MODEL.equals(textPart(body, "modelBundleVersion"))
                            || !PREPROCESS.equals(textPart(body, "preprocessVersion"))
                            || !POLICY.equals(textPart(body, "policyVersion"))) {
                        throw new IllegalArgumentException();
                    }
                    check.run();
                    if (reply == Reply.LIVENESS_REJECT) {
                        respond(exchange, 422, Map.of("status", "REJECT", "requestId", id,
                                "errorCode", "LIVENESS_FAILED"));
                    } else {
                        respond(exchange, 200, Map.of("status", "PASS", "requestId", id, "modelVersion", MODEL,
                                "preprocessVersion", PREPROCESS, "policyVersion", POLICY, "selectedFrameIndex", 0,
                                "embedding", unit(reply == Reply.FIRST_VECTOR ? 0 : 1), "elapsedMs", 1,
                                "qualitySummary", Map.of("singleFace", true, "qualityGatePassed", true),
                                "livenessSummary", Map.of("activePassed", true, "passivePassed", true,
                                        "continuityPassed", true)));
                    }
                } catch (RuntimeException | AssertionError ex) {
                    errors.incrementAndGet();
                    exchange.sendResponseHeaders(500, -1);
                }
            }
        }

        private static String textPart(String body, String name) {
            var value = Pattern.compile("name=\"" + name + "\"\\r\\n[^\\r\\n]+\\r\\n\\r\\n([^\\r\\n]+)")
                    .matcher(body);
            if (!value.find()) throw new IllegalArgumentException();
            return value.group(1);
        }

        private static void respond(HttpExchange exchange, int status, Map<String, Object> payload) throws IOException {
            byte[] bytes = JSON.writeValueAsBytes(payload);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(status, bytes.length);
            exchange.getResponseBody().write(bytes);
        }

        @Override
        public void close() { server.stop(0); }
    }
}
