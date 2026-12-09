package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.IsolatedBusinessHarnessMain.LOOPBACK;
import static com.wjx871.population.faceauth.IsolatedBusinessHarnessMain.randomSecret;
import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.wjx871.population.PopulationMinitermApplication;
import com.wjx871.population.faceauth.IsolatedBusinessHarnessMain.Fault;
import com.wjx871.population.faceauth.IsolatedBusinessHarnessMain.InferenceFixture;
import com.wjx871.population.faceauth.IsolatedBusinessHarnessMain.Observation;
import com.wjx871.population.faceauth.IsolatedBusinessHarnessMain.SyntheticIdentity;
import java.awt.Color;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.LocalDateTime;
import java.util.Map;
import java.util.UUID;
import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageOutputStream;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.ApplicationContextInitializer;
import org.springframework.core.env.MapPropertySource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.ContextConfiguration;

@SpringBootTest(classes = PopulationMinitermApplication.class, webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ContextConfiguration(initializers = FaceP2D1BusinessFlowIntegrationTest.PinSettings.class)
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class FaceP2D1BusinessFlowIntegrationTest {
    private static final String SELF = "/api/me/face/";
    private static final String PUBLIC_FACE = "/api/auth/face/";
    private static final String AUTH = "/api/auth/";
    private static final String PASSWORD = randomSecret(24, true);
    private static final InferenceFixture FIXTURE = inferenceFixture();
    private static final Map<String, Object> SETTINGS = FIXTURE.settings();
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder().proxy(ProxySelector.of(null))
            .followRedirects(HttpClient.Redirect.NEVER).connectTimeout(Duration.ofSeconds(5)).build();

    @Autowired JdbcTemplate database;
    @Autowired PasswordEncoder encoder;
    @Autowired ServletWebServerApplicationContext context;
    @LocalServerPort int port;

    private static InferenceFixture inferenceFixture() {
        if (!IsolatedBusinessHarnessMain.noRetry()) {
            throw new IllegalStateException("run with -Djdk.httpclient.disableRetryConnect=true");
        }
        try {
            return new InferenceFixture(true);
        } catch (IOException failure) {
            throw new IllegalStateException("unable to bind loopback inference fixture", failure);
        }
    }

    static final class PinSettings implements ApplicationContextInitializer<ServletWebServerApplicationContext> {
        @Override public void initialize(ServletWebServerApplicationContext context) {
            var environment = context.getEnvironment();
            environment.getPropertySources().addFirst(new MapPropertySource("p2-d1-integration", SETTINGS));
            IsolatedBusinessHarnessMain.verifyEnvironment(environment, SETTINGS);
        }
    }

    @BeforeEach
    void isolatedState() {
        IsolatedBusinessHarnessMain.verifyRuntime(context);
        for (String table : new String[]{"face_challenge", "face_consent_record", "face_template", "face_rate_limit"}) {
            database.update("DELETE FROM " + table);
        }
        IsolatedBusinessHarnessMain.seedPasswords(database, encoder, PASSWORD);
        assertThat(FIXTURE.invalidRequests()).isZero();
        FIXTURE.drainObservations();
    }

    @AfterAll
    static void stopStub() {
        FIXTURE.close();
    }

    @ParameterizedTest
    @ValueSource(strings = {"viewer", "population"})
    void d01ToD14UseRealTomcatWithOnlyPrivateInferenceReplaced(String username) throws Exception {
        JsonNode health = success(call("GET", "/api/health", null));
        assertThat(health.path("database").asText()).isEqualTo("UP");
        assertThat(health.path("redisEnabled").booleanValue()).isFalse();
        assertThat(health.path("revocationMode").asText()).isEqualTo("SINGLE_INSTANCE_LOCAL");
        assertThat(health.path("revocationStoreStatus").asText()).isEqualTo("LOCAL_MEMORY");

        String initial = login(username); // D-01
        JsonNode empty = faceStatus(initial); // D-02
        assertThat(empty.path("status").asText()).isEqualTo("NOT_ENROLLED");
        assertThat(empty.path("canEnroll").booleanValue()).isTrue();
        assertThat(empty.path("templateVersion").isNull()).isTrue();

        Challenge enrollment = reauth(initial, "ENROLL"); // D-03
        JsonNode enrolled = success(upload(SELF + "enroll", initial, null, enrollment, SyntheticIdentity.A)); // D-04
        assertThat(enrolled.path("status").asText()).isEqualTo("ACTIVE");
        JsonNode active = faceStatus(initial); // D-05
        assertThat(active.path("templateVersion").asText()).isEqualTo(enrolled.path("templateVersion").asText()).isNotBlank();
        assertThat(active.path("enrolledAt").asLong()).isPositive();
        assertThat(active.path("canUpdate").booleanValue()).isTrue();
        assertThat(active.path("canRevoke").booleanValue()).isTrue();

        Challenge update = reauth(initial, "UPDATE"); // D-06
        JsonNode updated = success(upload(SELF + "template/update", initial, null, update, SyntheticIdentity.A));
        assertThat(updated.path("status").asText()).isEqualTo("ACTIVE");
        assertThat(updated.path("templateVersion").asText()).isNotBlank()
                .isNotEqualTo(active.path("templateVersion").asText());
        assertThat(updated.path("enrolledAt").asLong()).isEqualTo(active.path("enrolledAt").asLong());
        assertThat(templateBytes(username)).hasSize(512);
        assertThat(database.queryForObject("""
                SELECT COUNT(*) FROM face_template t JOIN sys_user u ON t.user_id=u.user_id
                WHERE u.username=? AND t.status='ACTIVE' AND OCTET_LENGTH(t.aes_nonce)=12
                AND OCTET_LENGTH(t.aes_tag)=16 AND t.model_version=? AND t.preprocess_version=? AND t.policy_version=?
                """, Integer.class, username, IsolatedBusinessHarnessMain.MODEL, IsolatedBusinessHarnessMain.PREPROCESS,
                IsolatedBusinessHarnessMain.POLICY)).isEqualTo(1);

        Challenge signIn = publicChallenge(username); // D-07
        String faceJwt = loginToken(success(upload(PUBLIC_FACE + "login", null, username,
                signIn, SyntheticIdentity.A)), username); // D-08
        assertThat(success(call("GET", AUTH + "me", faceJwt)).path("username").asText())
                .isEqualTo(username); // D-09

        success(call("GET", "/api/persons?page=0&size=1", faceJwt)); // D-10
        assertThat(call("GET", "/api/approvals/pending", faceJwt).status()).isEqualTo(403);
        assertThat(call("GET", "/api/persons?page=0&size=1", null).status()).isEqualTo(401);

        JsonNode revoked = revoke(faceJwt); // D-11
        assertThat(revoked.path("status").asText()).isEqualTo("REVOKED");
        assertThat(revoked.path("templateVersion").isNull()).isTrue();
        assertRevokedTemplateCleared(username);

        Challenge afterRevoke = publicChallenge(username); // D-12
        error(upload(PUBLIC_FACE + "login", null, username, afterRevoke, SyntheticIdentity.A),
                401, "FACE_AUTH_FAILED");
        String fallbackJwt = login(username); // D-13
        success(call("POST", AUTH + "logout", fallbackJwt));
        assertThat(call("GET", AUTH + "me", fallbackJwt).status()).isEqualTo(401); // D-14
        assertThat(call("GET", SELF + "status", fallbackJwt).status()).isEqualTo(401);

        // Every successful round trip checked the exact private HTTP path, token, lack of Authorization,
        // six distinct text fields, their versions, and ordered repeated JPEG parts in the loopback fixture.
        assertThat(FIXTURE.drainObservations()).containsExactly(
                enrollment.observation(SyntheticIdentity.A), update.observation(SyntheticIdentity.A),
                signIn.observation(SyntheticIdentity.A), afterRevoke.observation(SyntheticIdentity.A));
        assertThat(FIXTURE.invalidRequests()).isZero();
    }

    @Test
    void orthogonalAndUnenrolledBothFailWithoutTokenAndPasswordReauthDoesNotRevoke() throws Exception {
        String viewer = login("viewer");
        error(reauthRequest(viewer, "ENROLL", randomSecret(24, true)), 422, "REAUTH_FAILED");
        assertThat(success(call("GET", AUTH + "me", viewer)).path("username").asText()).isEqualTo("viewer");
        var enrollment = reauth(viewer, "ENROLL");
        success(upload(SELF + "enroll", viewer, null, enrollment, SyntheticIdentity.A));

        var mismatched = publicChallenge("viewer");
        error(upload(PUBLIC_FACE + "login", null, "viewer", mismatched, SyntheticIdentity.B), 401, "FACE_AUTH_FAILED");
        assertThat(success(call("GET", AUTH + "me", viewer)).path("username").asText()).isEqualTo("viewer");

        var unenrolled = publicChallenge("population");
        error(upload(PUBLIC_FACE + "login", null, "population", unenrolled, SyntheticIdentity.A), 401, "FACE_AUTH_FAILED");
        assertThat(FIXTURE.drainObservations()).containsExactly(
                enrollment.observation(SyntheticIdentity.A), mismatched.observation(SyntheticIdentity.B),
                unenrolled.observation(SyntheticIdentity.A));
        assertThat(FIXTURE.invalidRequests()).isZero();
    }

    @Test
    void failedUpdateConsumesChallengeAndPreservesOldTemplateAndConsent() throws Exception {
        String viewer = login("viewer");
        Challenge enrollment = reauth(viewer, "ENROLL");
        var original = success(upload(SELF + "enroll", viewer, null, enrollment, SyntheticIdentity.A));
        byte[] originalBytes = templateBytes("viewer");
        Challenge update = reauth(viewer, "UPDATE");
        FIXTURE.failNext(Fault.LIVENESS_FAILED);
        error(upload(SELF + "template/update", viewer, null, update, SyntheticIdentity.A), 422, "LIVENESS_FAILED");
        error(upload(SELF + "template/update", viewer, null, update, SyntheticIdentity.A), 409, "CHALLENGE_INVALID");
        var stillActive = faceStatus(viewer);
        assertThat(stillActive.path("status").asText()).isEqualTo("ACTIVE");
        assertThat(stillActive.path("templateVersion").asText()).isEqualTo(original.path("templateVersion").asText());
        assertThat(stillActive.path("enrolledAt").asLong()).isEqualTo(original.path("enrolledAt").asLong());
        assertThat(java.security.MessageDigest.isEqual(templateBytes("viewer"), originalBytes)).isTrue();
        assertThat(database.queryForObject("SELECT COUNT(*) FROM face_consent_record WHERE purpose='UPDATE'",
                Integer.class)).isZero();
        assertThat(FIXTURE.drainObservations()).containsExactly(
                enrollment.observation(SyntheticIdentity.A), update.observation(SyntheticIdentity.A));
        assertThat(FIXTURE.invalidRequests()).isZero();
    }

    @Test
    void wrongResponseBundleFailsClosedAndConsumedEnrollmentCannotBeReplayed() throws Exception {
        String viewer = login("viewer");
        Challenge enrollment = reauth(viewer, "ENROLL");
        FIXTURE.failNext(Fault.VERSION_MISMATCH);
        error(upload(SELF + "enroll", viewer, null, enrollment, SyntheticIdentity.A), 503, "FACE_SERVICE_UNAVAILABLE");
        error(upload(SELF + "enroll", viewer, null, enrollment, SyntheticIdentity.A), 409, "CHALLENGE_INVALID");
        assertThat(faceStatus(viewer).path("status").asText()).isEqualTo("NOT_ENROLLED");
        assertThat(database.queryForObject("SELECT COUNT(*) FROM face_template", Integer.class)).isZero();
        assertThat(FIXTURE.drainObservations()).containsExactly(enrollment.observation(SyntheticIdentity.A));
        assertThat(FIXTURE.invalidRequests()).isZero();
    }

    @Test
    void inferenceUnavailableDoesNotPreventPasswordLoginAndSelfRevoke() throws Exception {
        String viewer = login("viewer");
        Challenge enrollment = reauth(viewer, "ENROLL");
        success(upload(SELF + "enroll", viewer, null, enrollment, SyntheticIdentity.A));
        var signIn = publicChallenge("viewer");
        FIXTURE.failNext(Fault.SERVICE_NOT_READY);
        error(upload(PUBLIC_FACE + "login", null, "viewer", signIn, SyntheticIdentity.A), 503, "FACE_SERVICE_UNAVAILABLE");
        var fallback = login("viewer");
        assertThat(revoke(fallback).path("status").asText()).isEqualTo("REVOKED");
        assertRevokedTemplateCleared("viewer");
        assertThat(FIXTURE.drainObservations()).containsExactly(
                enrollment.observation(SyntheticIdentity.A), signIn.observation(SyntheticIdentity.A));
        assertThat(FIXTURE.invalidRequests()).isZero();
    }

    @Test
    void adminCannotEnrollUpdateOrFaceLoginButCanRemoveOwnLegacyTemplate() throws Exception {
        String admin = login("admin");
        var now = LocalDateTime.now();
        database.update("""
                INSERT INTO face_template (user_id, template_version, status, embedding_ciphertext, aes_nonce, aes_tag,
                    key_version, aad_version, model_version, preprocess_version, policy_version, consent_version,
                    enrolled_at, updated_at)
                VALUES (3, ?, 'ACTIVE', ?, ?, ?, 'legacy', 'legacy', ?, ?, ?, ?, ?, ?)
                """, UUID.randomUUID().toString(), new byte[512], new byte[12], new byte[16],
                IsolatedBusinessHarnessMain.MODEL, IsolatedBusinessHarnessMain.PREPROCESS,
                IsolatedBusinessHarnessMain.POLICY, faceStatus(admin).path("consent").path("version").asText(), now, now);
        JsonNode status = faceStatus(admin);
        assertThat(status.path("roleRestricted").booleanValue()).isTrue();
        assertThat(status.path("canEnroll").booleanValue()).isFalse();
        assertThat(status.path("canUpdate").booleanValue()).isFalse();
        assertThat(status.path("canRevoke").booleanValue()).isTrue();
        error(reauthRequest(admin, "ENROLL", PASSWORD), 403, "FACE_FORBIDDEN");
        error(reauthRequest(admin, "UPDATE", PASSWORD), 403, "FACE_FORBIDDEN");
        Challenge notIssued = new Challenge(randomSecret(32, true), "ENROLL", "TURN_LEFT", 6);
        error(upload(SELF + "enroll", admin, null, notIssued, SyntheticIdentity.A), 403, "FACE_FORBIDDEN");
        error(upload(SELF + "template/update", admin, null, notIssued, SyntheticIdentity.A), 403, "FACE_FORBIDDEN");
        var signIn = publicChallenge("admin");
        error(upload(PUBLIC_FACE + "login", null, "admin", signIn, SyntheticIdentity.A), 401, "FACE_AUTH_FAILED");
        assertThat(revoke(admin).path("status").asText()).isEqualTo("REVOKED");
        assertRevokedTemplateCleared("admin");
        assertThat(success(call("GET", AUTH + "me", admin)).path("username").asText()).isEqualTo("admin");
        assertThat(FIXTURE.drainObservations()).containsExactly(signIn.observation(SyntheticIdentity.A));
        assertThat(FIXTURE.invalidRequests()).isZero();
    }

    private String login(String username) throws Exception {
        return loginToken(success(post(AUTH + "login", null, Map.of("username", username, "password", PASSWORD))), username);
    }

    private static String loginToken(JsonNode result, String username) {
        assertThat(result.path("user").path("username").asText()).isEqualTo(username);
        assertThat(result.path("tokenType").asText()).isEqualTo("Bearer");
        assertThat(result.path("expiresIn").asLong()).isPositive();
        String jwt = result.path("token").asText();
        assertThat(jwt.matches("[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+"))
                .as("existing LoginVO contains a JWT without rendering it").isTrue();
        return jwt;
    }

    private JsonNode revoke(String jwt) throws Exception {
        return success(post(SELF + "revoke", jwt, Map.of("currentPassword", PASSWORD)));
    }

    private void assertRevokedTemplateCleared(String username) {
        assertThat(database.queryForObject("""
                SELECT COUNT(*) FROM face_template t JOIN sys_user u ON t.user_id=u.user_id
                WHERE u.username=? AND t.status='REVOKED' AND t.embedding_ciphertext IS NULL
                AND t.aes_nonce IS NULL AND t.aes_tag IS NULL AND t.revoked_at IS NOT NULL
                """, Integer.class, username)).isEqualTo(1);
    }

    private byte[] templateBytes(String username) {
        return database.queryForObject("""
                SELECT t.embedding_ciphertext FROM face_template t JOIN sys_user u ON t.user_id=u.user_id
                WHERE u.username=? AND t.status='ACTIVE'
                """, byte[].class, username);
    }

    private JsonNode faceStatus(String jwt) throws Exception {
        return success(call("GET", SELF + "status", jwt));
    }

    private Reply reauthRequest(String jwt, String purpose, String password) throws Exception {
        return post(SELF + "reauth", jwt, Map.of("purpose", purpose, "currentPassword", password,
                "consentAccepted", true, "consentVersion", faceStatus(jwt).path("consent").path("version").asText()));
    }

    private Challenge reauth(String jwt, String purpose) throws Exception {
        return challenge(success(reauthRequest(jwt, purpose, PASSWORD)), purpose);
    }

    private Challenge publicChallenge(String username) throws Exception {
        return challenge(success(post(PUBLIC_FACE + "challenge", null, Map.of("username", username))), "LOGIN");
    }

    private static Challenge challenge(JsonNode data, String purpose) {
        assertThat(data.path("purpose").asText()).isEqualTo(purpose);
        var id = data.path("challengeId").asText();
        assertThat(id.matches("[A-Za-z0-9_-]{43}")).isTrue();
        var action = data.path("action").asText();
        assertThat(action).isIn("TURN_LEFT", "TURN_RIGHT");
        assertThat(data.path("expiresAt").asLong()).isPositive();
        int frames = data.path("capturePolicy").path("targetFrames").asInt();
        assertThat(frames).isBetween(3, 8);
        return new Challenge(id, purpose, action, frames);
    }

    private Reply upload(String path, String jwt, String username, Challenge challenge, SyntheticIdentity identity)
            throws Exception {
        String boundary = "p2-d1-" + UUID.randomUUID();
        byte[] frame = frame(identity);
        var mime = new ByteArrayOutputStream();
        write(mime, "--" + boundary + "\r\nContent-Disposition: form-data; name=\"challengeId\"\r\n\r\n"
                + challenge.id() + "\r\n");
        if (username != null) {
            write(mime, "--" + boundary + "\r\nContent-Disposition: form-data; name=\"username\"\r\n\r\n"
                    + username + "\r\n");
        }
        for (int i = 0; i < challenge.frames(); i++) {
            write(mime, "--" + boundary
                    + "\r\nContent-Disposition: form-data; name=\"frames\"; filename=\"generated.jpg\"\r\n"
                    + "Content-Type: image/jpeg\r\n\r\n");
            mime.write(frame);
            write(mime, "\r\n");
        }
        write(mime, "--" + boundary + "--\r\n");
        return send(request(path, jwt).header("Content-Type", "multipart/form-data; boundary=" + boundary)
                .POST(HttpRequest.BodyPublishers.ofByteArray(mime.toByteArray())).build());
    }

    private static byte[] frame(SyntheticIdentity identity) throws IOException {
        var generated = new BufferedImage(32, 24, BufferedImage.TYPE_INT_RGB);
        var graphics = generated.createGraphics();
        try {
            graphics.setColor(identity == SyntheticIdentity.A ? new Color(208, 128, 44) : new Color(44, 128, 208));
            graphics.fillRect(0, 0, generated.getWidth(), generated.getHeight());
        } finally {
            graphics.dispose();
        }
        var bytes = new ByteArrayOutputStream();
        try (var stream = new MemoryCacheImageOutputStream(bytes)) {
            assertThat(ImageIO.write(generated, "JPEG", stream)).isTrue();
        } finally {
            generated.flush();
        }
        return bytes.toByteArray();
    }

    private Reply call(String method, String path, String jwt) throws Exception {
        return send(request(path, jwt).method(method, HttpRequest.BodyPublishers.noBody()).build());
    }

    private Reply post(String path, String jwt, Map<String, ?> body) throws Exception {
        return send(request(path, jwt).header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofByteArray(JSON.writeValueAsBytes(body))).build());
    }

    private HttpRequest.Builder request(String path, String jwt) {
        var request = HttpRequest.newBuilder(URI.create("http://" + LOOPBACK + ":" + port + path))
                .timeout(Duration.ofSeconds(12));
        if (jwt != null) request.header("Authorization", "Bearer " + jwt);
        return request;
    }

    private static Reply send(HttpRequest request) throws Exception {
        var response = HTTP.send(request, HttpResponse.BodyHandlers.ofByteArray());
        byte[] body = response.body();
        try {
            return new Reply(response.statusCode(), body.length == 0 ? JSON.nullNode() : JSON.readTree(body));
        } catch (IOException invalid) {
            throw new IOException("invalid business HTTP response body, status " + response.statusCode());
        } finally {
            java.util.Arrays.fill(body, (byte) 0);
        }
    }

    private static JsonNode success(Reply response) {
        assertThat(response.status()).as("HTTP status (public outcome: %s)",
                response.body().path("data").path("errorCode").asText()).isEqualTo(200);
        assertThat(response.body().path("code").asInt()).isEqualTo(200);
        return response.body().path("data");
    }

    private static void error(Reply response, int http, String errorCode) {
        assertThat(response.status()).isEqualTo(http);
        assertThat(response.body().path("code").asInt()).isEqualTo(http);
        assertThat(response.body().path("data").path("errorCode").asText()).isEqualTo(errorCode);
        assertThat(response.body().path("data").hasNonNull("token")).isFalse();
    }

    private static void write(ByteArrayOutputStream bytes, String text) {
        bytes.writeBytes(text.getBytes(StandardCharsets.US_ASCII));
    }

    private record Reply(int status, JsonNode body) {}

    private record Challenge(String id, String purpose, String action, int frames) {
        Observation observation(SyntheticIdentity identity) {
            return new Observation(purpose, action, frames, identity);
        }
    }
}
