package com.wjx871.population.faceauth;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpServer;
import com.wjx871.population.faceauth.FaceP1MySql84TestDb.Checkpoint;
import com.wjx871.population.faceauth.FaceP1MySql84TestDb.D2Settings;
import com.wjx871.population.faceauth.FaceP1MySql84TestDb.Fingerprint;
import com.wjx871.population.faceauth.FaceP1MySql84TestDb.IndexPart;
import com.wjx871.population.faceauth.FaceP1MySql84TestDb.TableShape;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.PrintStream;
import java.io.StringReader;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.NullAndEmptySource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

/** Offline guards; only the inference probe tests bind synthetic loopback HTTP listeners. */
class FaceP2D2IsolationGuardTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String SCHEMA = "face_d2_app_case";
    private static final String USER = "face_d2_main";
    private static final String DB_PASSWORD = "offline-d2-fixture-password";
    private static final String UUID = "9ce12a89-bbed-11f1-aba4-4c77cb847ea1";
    private static final String DATADIR = "D:\\isolated\\face-d2\\data\\";
    private static final int PORT = 13309;
    private static final String OPTIONS = "createDatabaseIfNotExist=false&connectionTimeZone=UTC"
            + "&forceConnectionTimeZoneToSession=true";
    private static final String RECIPIENT = " TO `" + USER + "`@`127.0.0.1`";
    private static final String USAGE = "GRANT USAGE ON *.*" + RECIPIENT;
    private static final String DML = "GRANT SELECT, INSERT, UPDATE, DELETE ON `face\\_d2\\_app\\_case`.*" + RECIPIENT;
    private static final String INFERENCE_TOKEN = "offline-d2-fixture-inference-token";
    private static final byte[] PROOF_KEY = "offline-d2-proof-fixture-sha256!".getBytes(StandardCharsets.US_ASCII);
    private static final String NONCE = Base64.getUrlEncoder().withoutPadding().encodeToString(new byte[32]);

    @ParameterizedTest
    @ValueSource(ints = {1024, PORT, 65535})
    void acceptsOnlyExplicitIsolatedD2Coordinates(int port) {
        String boundary = "face_d2_app_" + "a".repeat(32);
        assertEquals(port, new D2Settings(url(port, boundary), "face_d2_" + "a".repeat(24), DB_PASSWORD,
                boundary, UUID, DATADIR).port());
        assertEquals(port, new D2Settings(url(port, "face_d2_app"), USER, DB_PASSWORD,
                "face_d2_app", UUID, DATADIR).port());
    }

    @ParameterizedTest
    @ValueSource(ints = {0, 80, 1023, 3301, 3304, 3306, 33060, 13308, 65536})
    void rejectsProtectedAndInvalidPortsBeforeDriver(int port) {
        // Invoke the real preflight entry so this also checks that invalid coordinates never reach JDBC.
        var rejected = assertThrows(IllegalStateException.class,
                () -> FaceP1MySql84TestDb.verifyD2(db(url(port, SCHEMA), USER, SCHEMA, DATADIR)));
        assertTrue(rejected.getMessage().startsWith("Refusing "));
    }

    @Test
    void rejectsUnexpectedSchemaUsernameAndJdbcOptions() {
        String validUrl = url(PORT, SCHEMA);
        for (String target : List.of("population_miniterm", "face_p1_app", "face_d2_app_", "face_d2_app_%61",
                "face_d2_app_" + "x".repeat(33))) {
            assertThrows(IllegalStateException.class, () -> db(url(PORT, target), USER, target, DATADIR).port());
        }
        for (String arbitrary : List.of("root", "face_p1_main", "face_d2_", "face_d2_UPPER", "face_d2_" + "x".repeat(25))) {
            assertThrows(IllegalStateException.class, () -> db(validUrl, arbitrary, SCHEMA, DATADIR).port());
        }
        for (String bad : List.of(validUrl + "&allowMultiQueries=true", validUrl + "&connectionTimeZone=UTC",
                validUrl + "&socketTimeout=5000", validUrl.replace("=false", "=true"),
                validUrl.replace("&forceConnectionTimeZoneToSession=true", ""), validUrl.replace("127.0.0.1", "localhost"),
                validUrl.replace("127.0.0.1", "127.0.0.1,127.0.0.2"), validUrl.replace("/" + SCHEMA, "/"))) {
            assertThrows(IllegalStateException.class, () -> db(bad, USER, SCHEMA, DATADIR).port());
        }
        assertThrows(IllegalStateException.class, () -> db(validUrl, USER, "face_d2_app_other", DATADIR).port());
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {".", "relative/data", "D:relative", "D:\\", "/", "//storage/face-d2/data",
            "\\\\?\\D:\\isolated\\face-d2\\data", "D:/data/../isolated", "D:/data./isolated", "D:/data /isolated",
            "C:/ProgramData/MySQL/MySQL Server 8.4/Data", "C:/Program Files/MySQL/MySQL Server 8.4/data", "/var/lib/mysql"})
    void requiresAnExplicitNonDefaultAbsoluteDataDirectory(String path) {
        assertThrows(IllegalStateException.class, () -> db(url(PORT, SCHEMA), USER, SCHEMA, path).port());
    }

    @Test
    void requiresPinnedReadWriteMysql84Identity() {
        var settings = db();
        var valid = new Fingerprint("8.4.8", PORT, "127.0.0.1", "REPEATABLE-READ", "+00:00", 0, 0, SCHEMA,
                USER + "@127.0.0.1", UUID.toUpperCase(Locale.ROOT), "d:/ISOLATED/face-d2//data/");
        assertDoesNotThrow(() -> FaceP1MySql84TestDb.verifyD2Fingerprint(settings, valid));
        String account = USER + "@127.0.0.1";
        for (var wrong : List.of(
                new Fingerprint("8.0.44", PORT, "127.0.0.1", "REPEATABLE-READ", "UTC", 0, 0, SCHEMA, account, UUID, DATADIR),
                new Fingerprint("8.4.8", 3306, "127.0.0.1", "REPEATABLE-READ", "UTC", 0, 0, SCHEMA, account, UUID, DATADIR),
                new Fingerprint("8.4.8", PORT, "*", "REPEATABLE-READ", "UTC", 0, 0, SCHEMA, account, UUID, DATADIR),
                new Fingerprint("8.4.8", PORT, "127.0.0.1", "READ-COMMITTED", "UTC", 0, 0, SCHEMA, account, UUID, DATADIR),
                new Fingerprint("8.4.8", PORT, "127.0.0.1", "REPEATABLE-READ", "SYSTEM", 0, 0, SCHEMA, account, UUID, DATADIR),
                new Fingerprint("8.4.8", PORT, "127.0.0.1", "REPEATABLE-READ", "UTC", 1, 0, SCHEMA, account, UUID, DATADIR),
                new Fingerprint("8.4.8", PORT, "127.0.0.1", "REPEATABLE-READ", "UTC", 0, 1, SCHEMA, account, UUID, DATADIR),
                new Fingerprint("8.4.8", PORT, "127.0.0.1", "REPEATABLE-READ", "UTC", 0, 0, SCHEMA, USER + "@%", UUID, DATADIR),
                new Fingerprint("8.4.8", PORT, "127.0.0.1", "REPEATABLE-READ", "UTC", 0, 0, "face_p1_app", account, UUID, DATADIR),
                new Fingerprint("8.4.8", PORT, "127.0.0.1", "REPEATABLE-READ", "UTC", 0, 0, SCHEMA, account, null, DATADIR),
                new Fingerprint("8.4.8", PORT, "127.0.0.1", "REPEATABLE-READ", "UTC", 0, 0, SCHEMA, account, UUID, "D:/other/data"))) {
            assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2Fingerprint(settings, wrong));
        }
        assertDoesNotThrow(() -> FaceP1MySql84TestDb.verifyD2VisibleSchemas(0L));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2VisibleSchemas(1L));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2VisibleSchemas(null));
        assertFalse(settings.toString().contains(DB_PASSWORD));
    }

    @Test
    void acceptsOnlyExactSchemaDmlAndUsageWithNoGrantOptionOrRole() {
        var settings = db();
        var literal = DML.replace("\\", "");
        assertDoesNotThrow(() -> FaceP1MySql84TestDb.verifyD2Grants(settings, false, List.of(DML, USAGE)));
        assertDoesNotThrow(() -> FaceP1MySql84TestDb.verifyD2Grants(settings, true, List.of(USAGE, literal)));
        for (String wrong : List.of(literal, DML + " WITH GRANT OPTION", DML.replace("SELECT, ", ""),
                DML.replace("SELECT, ", "SELECT, SELECT, "), DML.replace("SELECT, ", "CREATE, SELECT, "),
                DML.replace("`face\\_d2\\_app\\_case`", "*"), DML.replace("`face\\_d2\\_app\\_case`", "`face\\_d2\\_app%`"),
                DML.replace("`face\\_d2\\_app\\_case`.*", "`face\\_d2\\_app\\_case`.`sys_user`"),
                DML.replace("@`127.0.0.1`", "@`%`"), "GRANT FILE ON *.*" + RECIPIENT,
                "GRANT PROXY ON `root`@`127.0.0.1`" + RECIPIENT)) {
            assertThrows(IllegalStateException.class,
                    () -> FaceP1MySql84TestDb.verifyD2Grants(settings, false, List.of(USAGE, wrong)));
        }
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2Grants(settings, false,
                List.of(USAGE, DML, "GRANT `extra_role`@`%`" + RECIPIENT)));
    }

    @Test
    void checksActualMigrationShapesAndRequiresPositiveReadyCutoff() {
        var tables = new HashMap<String, TableShape>();
        for (String name : List.of("sys_user", "sys_role", "operation_log", "jwt_revocation_checkpoint", "jwt_revocation",
                "face_template", "face_consent_record", "face_challenge", "face_rate_limit")) {
            tables.put(name, new TableShape("BASE TABLE", "InnoDB"));
        }
        assertDoesNotThrow(() -> FaceP1MySql84TestDb.verifyD2Tables(tables));
        tables.put("face_challenge", new TableShape("VIEW", null));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2Tables(tables));
        tables.put("face_challenge", new TableShape("BASE TABLE", "MyISAM"));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2Tables(tables));
        tables.put("face_challenge", new TableShape("BASE TABLE", "InnoDB"));
        tables.put("jwt_revocation_event", tables.remove("jwt_revocation"));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2Tables(tables));

        var unique = new IndexPart(0, 1, "active_user_id", null, null);
        assertDoesNotThrow(() -> FaceP1MySql84TestDb.verifyD2ActiveUserIndex(List.of(unique)));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2ActiveUserIndex(List.of()));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2ActiveUserIndex(
                List.of(new IndexPart(1, 1, "active_user_id", null, null))));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2ActiveUserIndex(
                List.of(unique, new IndexPart(0, 2, "status", null, null))));
        assertDoesNotThrow(() -> FaceP1MySql84TestDb.verifyD2Bindings(List.of("YES")));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2Bindings(List.of("NO")));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2Bindings(Collections.singletonList(null)));

        String checkpointKey = "GLOBAL_JWT_CUTOFF";
        var ready = new Checkpoint(checkpointKey, "READY", 1000L);
        assertDoesNotThrow(() -> FaceP1MySql84TestDb.verifyD2Checkpoint(List.of(ready)));
        for (var wrong : List.of(new Checkpoint(checkpointKey, "UNINITIALIZED", 1000L),
                new Checkpoint(checkpointKey, "READY", null), new Checkpoint(checkpointKey, "READY", -1L),
                new Checkpoint(checkpointKey, "READY", 0L), new Checkpoint("some_other_key", "READY", 1000L))) {
            assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2Checkpoint(List.of(wrong)));
        }
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2Checkpoint(List.of()));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyD2Checkpoint(List.of(ready, ready)));
    }

    @Test
    void bootstrapAllowsOnlyPinnedIsolatedProfileWithoutExternalConfiguration() throws Exception {
        var config = config(20327);
        var properties = IsolatedMySqlBusinessHarnessMain.settings(config);
        assertEquals(url(PORT, SCHEMA), properties.get("spring.datasource.url"));
        assertEquals("com.mysql.cj.jdbc.Driver", properties.get("spring.datasource.driver-class-name"));
        assertEquals("never", properties.get("spring.sql.init.mode"));
        assertEquals("false", properties.get("population.redis.enabled"));
        assertEquals("false", properties.get("population.datasource.replica.enabled"));
        assertEquals("DURABLE_DB_REQUIRED", properties.get("security.jwt.revocation.mode"));
        assertFalse(config.toString().contains(DB_PASSWORD));
        assertFalse(config.toString().contains(INFERENCE_TOKEN));
        assertEquals(IsolatedMySqlBusinessHarnessMain.configDigest(config),
                IsolatedMySqlBusinessHarnessMain.configDigest(config(20327)));
        assertFalse(IsolatedMySqlBusinessHarnessMain.configDigest(config)
                .equals(IsolatedMySqlBusinessHarnessMain.configDigest(config(20328))));
    }

    @Test
    void r07aSpillSettingsPreserveDocumentedD2DigestAndIsolation(@TempDir Path run) throws Exception {
        // Public D2 evidence coordinates; this test only parses and hashes them offline.
        var bootstrap = bootstrap(18870).put("dbUrl", url(13328, "face_d2_app"))
                .put("expectedSchema", "face_d2_app")
                .put("expectedServerUuid", "da6700e2-f388-11f1-8000-080058000005")
                .put("expectedDatadir", "D:\\tmp\\yixun-d2-mysql84\\data\\");
        var config = read(bootstrap + "\n");
        var base = IsolatedMySqlBusinessHarnessMain.settings(config);
        assertFalse(base.containsKey("spring.servlet.multipart.location"));
        assertThrows(IllegalArgumentException.class,
                () -> R07aBusinessHarnessControl.fromRunDirectory(run.toString(), run.getParent()));
        try (var control = R07aBusinessHarnessControl.fromRunDirectory(run.toString(), run)) {
            var settings = control.settings(base);
            assertEquals(run.toRealPath().resolve("servlet-spill").toString(),
                    settings.get("spring.servlet.multipart.location"));
            assertEquals("0B", settings.get("spring.servlet.multipart.file-size-threshold"));
            assertTrue(settings.entrySet().containsAll(base.entrySet()));
            assertEquals("a4a593fe85c13c717db149fd5b4a46c0a4c6cd363dcb535f3378619f072b3c02",
                    IsolatedMySqlBusinessHarnessMain.configDigest(config));
        }
    }

    @Test
    void r07aMysqlStdinOnlyReturnsCumulativeSpillCounts(@TempDir Path run) throws Exception {
        try (var control = R07aBusinessHarnessControl.fromRunDirectory(run.toString(), run)) {
            var zero = JSON.createObjectNode().put("status", "R07A_CONTROL").put("ok", true).put("creates", 0);
            var unknown = JSON.createObjectNode().put("status", "R07A_CONTROL").put("ok", false)
                    .put("code", "UNKNOWN_CONTROL");
            var rejected = unknown.deepCopy().put("code", "CONTROL_REJECTED");
            assertEquals(List.of(zero, unknown, unknown, unknown, unknown, unknown, rejected, rejected, rejected, zero),
                    sendReadOnly(control, """
                            {"op":"spills"}
                            {"op":"failNext","fault":"SERVICE_NOT_READY"}
                            {"op":"clearExpectedFault","fault":"SERVICE_NOT_READY"}
                            {"op":"expireLogin","id":"fixture-id"}
                            {"op":"observe"}
                            {"op":"quiet"}
                            {"op":"spills","id":"fixture-id"}
                            {"op":"expireLogin","op":"spills"}
                            {"op":"spills"} {}
                            {"op":"spills"}
                            """));

            var spill = Path.of((String) control.settings(Map.of()).get("spring.servlet.multipart.location"));
            Files.createFile(spill.resolve("ordinary-artifact.part"));
            var one = zero.deepCopy().put("creates", 1);
            var reply = sendReadOnly(control, "{\"op\":\"spills\"}\n");
            long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
            while (reply.equals(List.of(zero)) && System.nanoTime() < deadline) {
                Thread.sleep(10);
                reply = sendReadOnly(control, "{\"op\":\"spills\"}\n");
            }
            assertEquals(List.of(one), reply);
            assertEquals(List.of(one), sendReadOnly(control, "{\"op\":\"spills\"}\n"));
        }
    }

    private static List<JsonNode> sendReadOnly(R07aBusinessHarnessControl control, String commands) throws IOException {
        var bytes = new ByteArrayOutputStream();
        try (var input = new BufferedReader(new StringReader(commands));
                var output = new PrintStream(bytes, false, StandardCharsets.UTF_8)) {
            control.serveReadOnly(input, output);
        }
        var replies = new ArrayList<JsonNode>();
        for (String line : bytes.toString(StandardCharsets.UTF_8).lines().toList()) {
            replies.add(JSON.readTree(line));
        }
        return replies;
    }

    @Test
    void rejectsAmbiguousBootstrapAndRefusesNonisolatedInferenceBeforeContact() throws Exception {
        var good = bootstrap(20327);
        read(good.toString() + "\n");
        for (String bad : List.of(good.toString(), good + "{}\n", " ".repeat(8193) + good + "\n",
                "{\"dbUsername\":\"duplicate\"," + good.toString().substring(1) + "\n",
                good.deepCopy().put("extra", "ignored?").toString() + "\n",
                good.deepCopy().put("inferenceBaseUrl", "http://example.invalid:20327").toString() + "\n",
                good.deepCopy().put("inferenceBaseUrl", "http://127.0.0.1:20327/path").toString() + "\n",
                good.deepCopy().put("inferenceBaseUrl", "http://127.0.0.1:" + PORT).toString() + "\n",
                good.deepCopy().put("businessPort", 20327).toString() + "\n",
                good.deepCopy().put("policyVersion", "other").toString() + "\n")) {
            assertThrows(IllegalArgumentException.class, () -> read(bad));
        }
    }

    @Test
    void inferenceProbeChecksBothPublicRejectionsBeforeSendingCredential() throws Exception {
        var calls = new CopyOnWriteArrayList<String>();
        withInferenceStub(calls, 404, "{\"status\":\"READY\"}", config -> {
            IsolatedMySqlBusinessHarnessMain.probeInference(config);
            assertEquals(List.of("/internal/v1/health:none", "/diag/v1/health:none", "/internal/v1/health:fixture",
                    "/internal/v1/ready:fixture"), calls);
        });
        calls.clear();
        withInferenceStub(calls, 200, "{\"status\":\"READY\"}", config -> {
            assertThrows(IOException.class, () -> IsolatedMySqlBusinessHarnessMain.probeInference(config));
            assertEquals(List.of("/internal/v1/health:none", "/diag/v1/health:none"), calls);
        });
        calls.clear();
        withInferenceStub(calls, 404, "{\"status\":\"READY\",\"extra\":true}", config -> {
            assertThrows(IOException.class, () -> IsolatedMySqlBusinessHarnessMain.probeInference(config));
            assertEquals(4, calls.size());
        });
    }

    @Test
    void offlineProofBindsConfigDigestAndTimingEndpointRequiresHmac() throws Exception {
        int port = 20327;
        String digest = IsolatedMySqlBusinessHarnessMain.configDigest(config(port));
        var timings = new IsolatedMySqlBusinessHarnessMain.InferenceTimings();
        try (var instance = new IsolatedBusinessHarnessMain.HarnessInstance(PROOF_KEY.clone(), digest, timings)) {
            var proofRequest = request(port, "/_d1/instance");
            proofRequest.addHeader("X-D1-Nonce", NONCE);
            assertEquals(503, invoke(instance, proofRequest).getStatus());

            instance.ready(port);
            var proofResponse = invoke(instance, proofRequest);
            assertEquals(200, proofResponse.getStatus());
            var proof = JSON.readTree(proofResponse.getContentAsByteArray());
            assertEquals(digest, proof.path("configDigest").asText());
            assertEquals("ISOLATED_MYSQL", proof.path("profile").asText());
            assertEquals(sign(String.join("\n", "D2-HARNESS-V1", NONCE, instance.instanceId,
                    Long.toString(instance.pid), "127.0.0.1", Integer.toString(port), "ISOLATED_MYSQL", digest,
                    "-", "NONE")), proof.path("proof").asText());

            var timingRequest = request(port, "/_d2/timing-summary");
            timingRequest.addHeader("X-D2-Nonce", NONCE);
            assertEquals(401, invoke(instance, timingRequest).getStatus());
            var wrong = request(port, "/_d2/timing-summary");
            wrong.addHeader("X-D2-Nonce", NONCE);
            wrong.addHeader("X-D2-Authorization", sign(String.join("\n", "D2-TIMING-REQUEST-V1", NONCE,
                    instance.instanceId, "wrong-digest")));
            assertEquals(401, invoke(instance, wrong).getStatus());

            timingRequest.addHeader("X-D2-Authorization", sign(String.join("\n", "D2-TIMING-REQUEST-V1", NONCE,
                    instance.instanceId, digest)));
            var timingResponse = invoke(instance, timingRequest);
            assertEquals(200, timingResponse.getStatus());
            var timing = JSON.readTree(timingResponse.getContentAsByteArray());
            assertTrue(timing.has("sampleCount"));
            assertEquals(0, timing.path("sampleCount").asInt());
            assertEquals(sign(String.join("\n", "D2-TIMING-RESPONSE-V1", NONCE, instance.instanceId, digest,
                    "0", "0", "0", "0", "0", "0", "ENROLL=0,0", "UPDATE=0,0", "LOGIN=0,0", "OTHER=0,0")),
                    timing.path("proof").asText());
        }
    }

    private static String sign(String message) throws Exception {
        var mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(PROOF_KEY, "HmacSHA256"));
        return HexFormat.of().formatHex(mac.doFinal(message.getBytes(StandardCharsets.UTF_8)));
    }

    private static MockHttpServletRequest request(int port, String path) {
        var request = new MockHttpServletRequest("GET", path);
        request.setLocalAddr("127.0.0.1");
        request.setRemoteAddr("127.0.0.1");
        request.setLocalPort(port);
        return request;
    }

    private static MockHttpServletResponse invoke(IsolatedBusinessHarnessMain.HarnessInstance instance,
                                                 MockHttpServletRequest request) throws Exception {
        var response = new MockHttpServletResponse();
        instance.doFilterInternal(request, response, (ignored, alsoIgnored) -> {
            throw new AssertionError("Proof and timing endpoints must terminate inside the harness filter");
        });
        return response;
    }

    private static void withInferenceStub(List<String> calls, int diagCode, String ready,
                                          ConfigCheck check) throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        try {
            server.createContext("/", exchange -> {
                try (exchange) {
                    String token = exchange.getRequestHeaders().getFirst("X-Face-Internal-Token");
                    String path = exchange.getRequestURI().getPath();
                    calls.add(path + ":" + (token == null ? "none" : INFERENCE_TOKEN.equals(token) ? "fixture" : "other"));
                    if ("/diag/v1/health".equals(path)) {
                        exchange.sendResponseHeaders(diagCode, -1);
                    } else if (!INFERENCE_TOKEN.equals(token)) {
                        exchange.sendResponseHeaders(401, -1);
                    } else {
                        String body = "/internal/v1/health".equals(path) ? "{\"status\":\"UP\"}" : ready;
                        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                        exchange.getResponseHeaders().set("Content-Type", "application/json");
                        exchange.sendResponseHeaders(200, bytes.length);
                        exchange.getResponseBody().write(bytes);
                    }
                }
            });
            server.start();
            check.accept(config(server.getAddress().getPort()));
        } finally {
            server.stop(0);
        }
    }

    @FunctionalInterface
    private interface ConfigCheck {
        void accept(IsolatedMySqlBusinessHarnessMain.Config value) throws Exception;
    }

    private static IsolatedMySqlBusinessHarnessMain.Config config(int inferencePort) throws IOException {
        return read(bootstrap(inferencePort).toString() + "\n");
    }

    private static IsolatedMySqlBusinessHarnessMain.Config read(String input) throws IOException {
        return IsolatedMySqlBusinessHarnessMain.readConfig(
                new ByteArrayInputStream(input.getBytes(StandardCharsets.UTF_8)));
    }

    private static ObjectNode bootstrap(int inferencePort) {
        return JSON.createObjectNode().put("dbUrl", url(PORT, SCHEMA)).put("dbUsername", USER)
                .put("dbPassword", DB_PASSWORD).put("expectedSchema", SCHEMA).put("expectedServerUuid", UUID)
                .put("expectedDatadir", DATADIR).put("inferenceBaseUrl", "http://127.0.0.1:" + inferencePort)
                .put("inferenceToken", INFERENCE_TOKEN)
                .put("modelBundleVersion", IsolatedBusinessHarnessMain.MODEL)
                .put("preprocessVersion", IsolatedBusinessHarnessMain.PREPROCESS)
                .put("policyVersion", IsolatedBusinessHarnessMain.POLICY)
                .put("proofKey", Base64.getUrlEncoder().withoutPadding().encodeToString(PROOF_KEY));
    }

    private static String url(int port, String schema) {
        return "jdbc:mysql://127.0.0.1:" + port + "/" + schema + "?" + OPTIONS;
    }

    private static D2Settings db() {
        return db(url(PORT, SCHEMA), USER, SCHEMA, DATADIR);
    }

    private static D2Settings db(String url, String user, String schema, String directory) {
        return new D2Settings(url, user, DB_PASSWORD, schema, UUID, directory);
    }
}
