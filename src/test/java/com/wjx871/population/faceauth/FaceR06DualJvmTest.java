package com.wjx871.population.faceauth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.wjx871.population.PopulationMinitermApplication;
import com.wjx871.population.s2.trace.S2TraceContext;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.ConnectException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ProxySelector;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.net.URLClassLoader;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.sql.Connection;
import java.sql.Driver;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.embedded.tomcat.TomcatWebServer;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.jdbc.datasource.init.ScriptUtils;

/** Real servlet HTTP in two application processes; H2 and a synthetic inference endpoint are test fixtures. */
class FaceR06DualJvmTest {
    static final String LOOPBACK = "127.0.0.1";
    private static final String DURABLE_MODE = "DURABLE_DB_REQUIRED";
    private static final String CHALLENGE = "/api/auth/face/challenge";
    private static final String FACE_LOGIN = "/api/auth/face/login";
    private static final String ME = "/api/auth/me";
    private static final String CONSENT = "r06-fixture-consent";
    private static final String MODEL = "r06-fixture-model";
    private static final String PREPROCESS = "r06-fixture-preprocess";
    private static final String POLICY = "r06-fixture-policy";
    private static final String NODE_ID = "(?:r06|p1|r08)-[0-9a-f]{32}-[AB]";
    private static final Pattern DB_URL = Pattern.compile(
            "jdbc:h2:tcp://127\\.0\\.0\\.1:([1-9][0-9]{0,4})/mem:r06_[0-9a-f]{32};IFEXISTS=TRUE");
    private static final Pattern HTTP_ORIGIN = Pattern.compile("http://127\\.0\\.0\\.1:[1-9][0-9]{0,4}");
    static final ObjectMapper JSON = new ObjectMapper();
    static final HttpClient HTTP = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3))
            .proxy(ProxySelector.of(null)).version(HttpClient.Version.HTTP_1_1).build();

    @Test
    void independentJvmsShareChallengeTemplateRevocationAndRateLimits() throws Exception {
        String run = UUID.randomUUID().toString().replace("-", "");
        try (var h2 = new SharedH2(run)) {
            String dbPassword = secret();
            h2.start(dbPassword);
            verifySharedState("r06-" + run, "R06 H2", h2.port,
                    new NodeDatabase(h2.url(), "sa", dbPassword), h2.db(), FixtureKeys.create(),
                    new ScenarioUser(1, "viewer", "123456", "r06-fixture-unenrolled"));
        }
    }

    static void verifyMySqlSharedState(String run, FaceP1MySql84TestDb.Settings settings, JdbcTemplate db,
                                       FixtureKeys keys, ScenarioUser user) throws Exception {
        verifySharedState("p1-" + run, "P1 MySQL 8.4", settings.port(), new NodeDatabase(settings), db, keys, user);
    }

    private static void verifySharedState(String idPrefix, String evidence, int databasePort, NodeDatabase database,
                                          JdbcTemplate db, FixtureKeys keys, ScenarioUser user) throws Exception {
        try (var inference = new InferenceFixture(keys.inference());
             var a = new Node(idPrefix + "-A");
             var b = new Node(idPrefix + "-B")) {
            a.start(database, inference.port(), keys);
            b.start(database, inference.port(), keys);
            a.awaitReady();
            b.awaitReady();
            assertThat(List.of(a.pid(), b.pid(), ProcessHandle.current().pid())).doesNotHaveDuplicates();
            assertThat(List.of(a.port, b.port, databasePort, inference.port())).doesNotHaveDuplicates();
            assertHealthy(a);
            assertHealthy(b);
            System.out.printf("%s nodes A=%s pid=%d port=%d B=%s pid=%d port=%d DB_TCP=%d synthetic_HTTP=%d"
                            + " loopback=%s%n",
                    evidence, a.id, a.pid(), a.port, b.id, b.pid(), b.port, databasePort, inference.port(), LOOPBACK);

            String passwordToken = token(a.postJson("/api/auth/login", null,
                    Map.of("username", user.username(), "password", user.password())));
            var reauth = expect(a.postJson("/api/me/face/reauth", passwordToken,
                    Map.of("purpose", "ENROLL", "currentPassword", user.password(), "consentAccepted", true,
                            "consentVersion", CONSENT)), 200);
            expect(a.upload("/api/me/face/enroll", passwordToken, null, challengeId(reauth)), 200);
            assertEquals("ACTIVE", expect(b.get("/api/me/face/status", passwordToken), 200).path("status").asText());

            proveSingleConsumption(a, b, db, inference, user, evidence);
            proveJwtAndLogout(a, b, db, user, evidence);
            proveRevokeDuringInference(a, b, db, inference, passwordToken, user, evidence);
            proveSharedRateLimit(a, b, db, inference, user, evidence);
            assertEquals(0, inference.errors.get(), "synthetic provider reported an invalid request");
        }
        System.out.println(evidence + " cleanup both JVMs exited; both app and synthetic HTTP listeners closed");
    }

    private static void proveSingleConsumption(Node a, Node b, JdbcTemplate db, InferenceFixture inference,
                                               ScenarioUser user, String evidence) throws Exception {
        String id = issue(a, user.username());
        int calls = inference.calls.get();
        ExecutorService requests = Executors.newFixedThreadPool(2);
        try (var gate = inference.pauseNext()) {
            var ready = new CountDownLatch(2);
            var start = new CountDownLatch(1);
            var onA = submit(requests, a, user.username(), id, ready, start);
            var onB = submit(requests, b, user.username(), id, ready, start);
            assertTrue(ready.await(5, TimeUnit.SECONDS), "both HTTP clients reached the start barrier");
            start.countDown();
            gate.awaitEntry();
            assertEquals("CONSUMED", challengeState(db, id));
            assertEquals(0, successfulFaceAudits(db, user));
            var loser = (Reply) CompletableFuture.anyOf(onA, onB).get(8, TimeUnit.SECONDS);
            expectError(loser, 409, "CHALLENGE_INVALID");
            assertEquals(calls + 1, inference.calls.get());
            gate.release.countDown();
            Reply resultA = onA.get(8, TimeUnit.SECONDS);
            Reply resultB = onB.get(8, TimeUnit.SECONDS);
            assertThat(List.of(resultA.status, resultB.status)).containsExactlyInAnyOrder(200, 409);
            token(resultA.status == 200 ? resultA : resultB);
            assertEquals(1, successfulFaceAudits(db, user));
            System.out.printf("%s duplicate A=%d B=%d inference-thread=%s T1-consumed-before-inference-reply"
                    + " loser-returned-before-release T2-success-count=1%n", evidence, resultA.status, resultB.status,
                    gate.thread);
        } finally {
            requests.shutdownNow();
            assertTrue(requests.awaitTermination(5, TimeUnit.SECONDS), "race clients stopped");
        }
    }

    private static void proveJwtAndLogout(Node a, Node b, JdbcTemplate db, ScenarioUser user,
                                          String evidence) throws Exception {
        String jwt = token(a.upload(FACE_LOGIN, null, user.username(), issue(a, user.username())));
        var identity = expect(b.get(ME, jwt), 200);
        assertEquals(user.username(), identity.path("username").asText());
        expect(b.postJson("/api/auth/logout", jwt, null), 200);
        assertEquals(b.id, db.queryForObject(
                "SELECT instance_id FROM jwt_revocation WHERE revocation_reason='LOGOUT' AND user_id=?",
                String.class, user.id()));
        expect(a.get(ME, jwt), 401);
        System.out.println(evidence + " JWT A issue=200 B me=200 B logout=200 shared DB commit then A me=401");
    }

    private static void proveRevokeDuringInference(Node a, Node b, JdbcTemplate db, InferenceFixture inference,
                                                   String passwordToken, ScenarioUser user, String evidence) throws Exception {
        String id = issue(a, user.username());
        int successes = successfulFaceAudits(db, user);
        ExecutorService requests = Executors.newSingleThreadExecutor();
        try (var gate = inference.pauseNext()) {
            var pending = submit(requests, a, user.username(), id, new CountDownLatch(0), new CountDownLatch(0));
            gate.awaitEntry();
            assertEquals("CONSUMED", challengeState(db, id));
            assertFalse(pending.isDone(), "A must remain in inference until B returns");
            var revoked = expect(b.postJson("/api/me/face/revoke", passwordToken,
                    Map.of("currentPassword", user.password())), 200);
            assertEquals("REVOKED", revoked.path("status").asText());
            assertEquals(1, db.queryForObject("""
                    SELECT COUNT(*) FROM face_template WHERE user_id=? AND status='REVOKED'
                        AND embedding_ciphertext IS NULL AND aes_nonce IS NULL AND aes_tag IS NULL
                    """, Integer.class, user.id()));
            assertFalse(pending.isDone(), "B's complete revocation must precede A's inference response");
            gate.release.countDown();
            expectError(pending.get(8, TimeUnit.SECONDS), 401, "FACE_AUTH_FAILED");
            assertEquals(successes, successfulFaceAudits(db, user));
            assertEquals("CONSUMED", challengeState(db, id));
            System.out.printf("%s revoke A T1 commit -> %s paused -> B revoke=200 commit -> resume A=401 no JWT%n",
                    evidence, gate.thread);
        } finally {
            requests.shutdownNow();
            assertTrue(requests.awaitTermination(5, TimeUnit.SECONDS), "paused client stopped");
        }
    }

    private static void proveSharedRateLimit(Node a, Node b, JdbcTemplate db, InferenceFixture inference,
                                             ScenarioUser user, String evidence) throws Exception {
        String username = user.unenrolled();
        for (int i = 0; i < 5; i++) {
            expectError(a.upload(FACE_LOGIN, null, username, issue(a, username)), 401, "FACE_AUTH_FAILED");
        }
        String id = issue(a, username);
        int calls = inference.calls.get();
        var limited = b.upload(FACE_LOGIN, null, username, id);
        var data = expectError(limited, 429, "RATE_LIMITED");
        int retry = data.path("retryAfterSeconds").asInt();
        assertTrue(retry > 0);
        assertEquals(Integer.toString(retry), limited.retryAfter);
        assertEquals("ISSUED", challengeState(db, id));
        assertEquals(calls, inference.calls.get());
        System.out.printf("%s rate A five attempts=401 B next=429 Retry-After=%ds challenge=ISSUED%n", evidence, retry);
    }

    private static CompletableFuture<Reply> submit(ExecutorService pool, Node node, String user, String id,
                                                    CountDownLatch ready, CountDownLatch start) {
        return CompletableFuture.supplyAsync(() -> {
            ready.countDown();
            try {
                if (!start.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("HTTP start barrier timeout");
                return node.upload(FACE_LOGIN, null, user, id);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("HTTP test request interrupted");
            } catch (Exception failure) {
                throw new IllegalStateException("HTTP test request failed: " + failure.getClass().getSimpleName());
            }
        }, pool);
    }

    static String challengeState(JdbcTemplate db, String id) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(id.getBytes(StandardCharsets.UTF_8));
        return db.queryForObject("SELECT status FROM face_challenge WHERE challenge_id_hash=?", String.class, digest);
    }

    private static int successfulFaceAudits(JdbcTemplate db, ScenarioUser user) {
        return db.queryForObject("SELECT COUNT(*) FROM operation_log WHERE operation_type = 'FACE_LOGIN_SUCCESS' AND user_id=?",
                Integer.class, user.id());
    }

    static void assertHealthy(Node node) throws Exception {
        var health = expect(node.get("/api/health", null), 200);
        assertEquals("UP", health.path("database").asText());
        assertEquals("DISABLED", health.path("redisStatus").asText());
        assertEquals(DURABLE_MODE, health.path("revocationMode").asText());
        assertEquals("DB_PRIMARY_UP", health.path("revocationStoreStatus").asText());
    }

    static String issue(Node node, String username) throws Exception {
        return challengeId(expect(node.postJson(CHALLENGE, null, Map.of("username", username)), 200));
    }

    static String challengeId(JsonNode data) {
        String id = data.path("challengeId").asText();
        assertTrue(id.matches("[A-Za-z0-9_-]{43}"), "fixture challenge ID is present in its expected format");
        return id;
    }

    static String token(Reply reply) {
        String jwt = expect(reply, 200).path("token").asText();
        assertTrue(jwt.split("\\.", -1).length == 3 && jwt.length() > 30, "fixture JWT is present");
        return jwt;
    }

    static JsonNode expect(Reply reply, int expected) {
        assertEquals(expected, reply.status, reply.node + " " + reply.path + " HTTP status"
                + " (face error: " + reply.safeErrorCode() + ")");
        assertEquals(expected, reply.body.path("code").asInt());
        return reply.body.path("data");
    }

    static JsonNode expectError(Reply reply, int expected, String code) {
        var data = expect(reply, expected);
        assertEquals(code, reply.safeErrorCode());
        assertFalse(data.has("token") || data.has("user"), "failure must not include a JWT or user");
        return data;
    }

    static String secret() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        return Base64.getEncoder().encodeToString(bytes);
    }

    private static void assertListenerClosed(int port) throws IOException {
        if (port == 0) return;
        try (var socket = new Socket()) {
            socket.connect(new InetSocketAddress(LOOPBACK, port), 500);
        } catch (ConnectException closed) {
            return;
        }
        throw new AssertionError("test loopback listener still accepts connections on " + port);
    }

    record FixtureKeys(String jwt, String template, String rateLimit, String inference) {
        static FixtureKeys create() { return new FixtureKeys(secret(), secret(), secret(), secret()); }
        @Override public String toString() { return "FixtureKeys[redacted]"; }
    }

    record ScenarioUser(long id, String username, String password, String unenrolled) {
        @Override public String toString() { return "ScenarioUser[redacted]"; }
    }

    record NodeDatabase(String url, String username, String password,
                                FaceP1MySql84TestDb.Settings mysqlSettings) {
        NodeDatabase(String url, String username, String password) {
            this(url, username, password, null);
        }

        NodeDatabase(FaceP1MySql84TestDb.Settings settings) {
            this(settings.url(), settings.username(), settings.password(), settings);
        }

        @Override public String toString() { return "NodeDatabase[redacted]"; }
    }

    record Reply(String node, String path, int status, String retryAfter, JsonNode body) {
        String safeErrorCode() {
            String code = body.path("data").path("errorCode").asText("<none>");
            return code.matches("[A-Z_]{2,40}") ? code : "<none>";
        }

        @Override public String toString() { return node + " " + path + " HTTP " + status; }
    }

    /**
     * Use an isolated H2 class loader because H2 reads h2.bindAddress once at class initialization;
     * the main test loader may have started a different H2 fixture earlier in a full test run.
     */
    static final class SharedH2 implements AutoCloseable {
        private final String name;
        private URLClassLoader loader;
        private Class<?> driverType;
        private Class<?> serverType;
        private Object server;
        private Connection anchor, client;
        private int port;

        SharedH2(String run) {
            this.name = "r06_" + run;
        }

        void start(String password) throws Exception {
            URL jar = org.h2.tools.Server.class.getProtectionDomain().getCodeSource().getLocation();
            loader = new URLClassLoader(new URL[]{jar}, ClassLoader.getPlatformClassLoader());
            // The isolated class snapshots the binding; restore the test JVM's property before opening a listener.
            String oldBind = System.setProperty("h2.bindAddress", LOOPBACK);
            try {
                var properties = Class.forName("org.h2.engine.SysProperties", true, loader);
                assertEquals(LOOPBACK, properties.getField("BIND_ADDRESS").get(null));
            } finally {
                if (oldBind == null) System.clearProperty("h2.bindAddress");
                else System.setProperty("h2.bindAddress", oldBind);
            }
            driverType = loader.loadClass("org.h2.Driver");
            var driver = (Driver) driverType.getConstructor().newInstance();
            var credentials = new Properties();
            credentials.setProperty("user", "sa");
            credentials.setProperty("password", password);
            anchor = driver.connect("jdbc:h2:mem:" + name + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE", credentials);
            ScriptUtils.executeSqlScript(anchor, new ClassPathResource("schema.sql"));
            try (var statement = anchor.createStatement()) {
                assertEquals(1, statement.executeUpdate("""
                        UPDATE jwt_revocation_checkpoint SET min_valid_iat_epoch_ms=1
                        WHERE checkpoint_key='GLOBAL_JWT_CUTOFF' AND checkpoint_status='READY'
                        """));
            }
            serverType = loader.loadClass("org.h2.tools.Server");
            server = serverType.getMethod("createTcpServer", String[].class)
                    .invoke(null, (Object) new String[]{"-tcpPort", "0", "-ifExists"});
            serverType.getMethod("start").invoke(server);
            port = (int) serverType.getMethod("getPort").invoke(server);
            assertTrue(port > 0);
            client = checkedConnection(url(), password);
        }

        String url() { return "jdbc:h2:tcp://" + LOOPBACK + ":" + port + "/mem:" + name + ";IFEXISTS=TRUE"; }

        int port() { return port; }

        JdbcTemplate db() { return new JdbcTemplate(new SingleConnectionDataSource(client, true)); }

        @Override public void close() throws Exception {
            try (var isolated = loader; var dbAnchor = anchor) {
                try (var tcpClient = client) {
                    // Close the TCP client before stopping the server.
                } finally {
                    try {
                        if (server != null) serverType.getMethod("stop").invoke(server);
                    } finally {
                        if (driverType != null) driverType.getMethod("unload").invoke(null);
                    }
                }
            } finally {
                assertListenerClosed(port);
            }
        }
    }

    private static Connection checkedConnection(String url, String password) throws SQLException {
        if (!isFixtureJdbcUrl(url)) {
            throw new IllegalStateException("refusing non-fixture datasource");
        }
        var connection = DriverManager.getConnection(url, "sa", password);
        boolean ok = false;
        try (var statement = connection.createStatement();
             var settings = statement.executeQuery(
                     "SELECT SETTING_VALUE FROM INFORMATION_SCHEMA.SETTINGS WHERE SETTING_NAME='MODE'")) {
            ok = "H2".equals(connection.getMetaData().getDatabaseProductName())
                    && settings.next() && "MySQL".equals(settings.getString(1));
            if (!ok) throw new IllegalStateException("refusing non-MySQL-mode H2 datasource");
            return connection;
        } finally {
            if (!ok) connection.close();
        }
    }

    private static boolean isFixtureJdbcUrl(String url) {
        if (url == null) return false;
        var match = DB_URL.matcher(url);
        return match.matches() && tcpPort(match.group(1)) != 0;
    }

    static int tcpPort(String number) {
        int port = Integer.parseInt(number);
        return port > 0 && port <= 65535 ? port : 0;
    }

    static class Node implements AutoCloseable {
        private static final Pattern READY = Pattern.compile("DUAL_JVM_READY (" + NODE_ID + ") ([0-9]+) (\\d+)");
        private static final Pattern FAILED = Pattern.compile("DUAL_JVM_STARTUP_FAILED [A-Za-z0-9. ]{1,220}");
        private final String id;
        private final CompletableFuture<Integer> bound = new CompletableFuture<>();
        private Process process;
        private Thread drain;
        private int port;

        Node(String id) { this.id = id; }

        void start(NodeDatabase database, int inferencePort, FixtureKeys keys) throws IOException {
            var builder = child(NodeMain.class, false, id, database.url(), Integer.toString(inferencePort),
                    Path.of("target").toAbsolutePath().toString());
            // Durable revocation auditing resolves the instance identity through S2TraceContext.
            builder.environment().put("INSTANCE_ID", id);
            String databaseInput = String.join("\n", database.username(), database.password(), "");
            var mysql = database.mysqlSettings();
            if (mysql != null) {
                databaseInput += String.join("\n", mysql.expectedSchema(), mysql.expectedServerUuid(),
                        mysql.expectedDatadir() == null ? "" : mysql.expectedDatadir(), "");
            }
            String keyInput = String.join("\n", keys.jwt(), keys.template(), keys.rateLimit(), keys.inference(), "");
            launch(builder, (databaseInput + keyInput + additionalStdin()).getBytes(StandardCharsets.UTF_8));
        }

        static ProcessBuilder child(Class<?> main, boolean mysqlOptIn, String... args) {
            String executable = System.getProperty("os.name").startsWith("Windows") ? "java.exe" : "java";
            var java = Path.of(System.getProperty("java.home"), "bin", executable);
            String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
            var builder = new ProcessBuilder(java.toString(), "-Djdk.httpclient.disableRetryConnect=true",
                    "-Xmx384m", "-cp", classpath, main.getName()).redirectErrorStream(true);
            if (mysqlOptIn) builder.command().add(2, "-Dface.r08.mysql84.required=true");
            builder.command().addAll(List.of(args));
            // Untrusted inherited Spring configuration and Java option injection have no place here.
            builder.environment().keySet().removeIf(name -> !List.of("SYSTEMROOT", "WINDIR", "TEMP", "TMP")
                    .contains(name.toUpperCase(Locale.ROOT)));
            return builder;
        }

        void launch(ProcessBuilder builder, byte[] input) throws IOException {
            process = builder.start();
            drain = new Thread(this::readMarkers, id + "-stdout");
            drain.setDaemon(true);
            drain.start();
            process.getOutputStream().write(input);
            process.getOutputStream().flush();
        }

        void awaitReady() throws Exception {
            port = bound.get(85, TimeUnit.SECONDS);
            assertTrue(process.isAlive(), "test application exited after publishing readiness");
        }

        long pid() { return process.pid(); }

        int port() { return port; }

        String id() { return id; }

        String additionalStdin() { return ""; }

        HttpRequest.Builder instrument(HttpRequest.Builder request, boolean writes) { return request; }

        void additionalMarker(String line) { }

        boolean alive() { return process.isAlive(); }

        void publishPort(int port) { bound.complete(port); }

        void startupFailed(String safeCode) { bound.completeExceptionally(new IllegalStateException(id + " " + safeCode)); }

        void sendLine(String line) throws IOException {
            process.getOutputStream().write((line + "\n").getBytes(StandardCharsets.UTF_8));
            process.getOutputStream().flush();
        }

        private void readMarkers() {
            try (var output = new BufferedReader(new InputStreamReader(process.getInputStream(),
                    StandardCharsets.UTF_8))) {
                String line;
                while ((line = output.readLine()) != null) {
                    var ready = READY.matcher(line);
                    if (ready.matches() && id.equals(ready.group(1)) && pid() == Long.parseLong(ready.group(2))) {
                        int published = tcpPort(ready.group(3));
                        if (published != 0) bound.complete(published);
                    } else if (FAILED.matcher(line).matches()) {
                        bound.completeExceptionally(new IllegalStateException(id + " " + line));
                    } else {
                        additionalMarker(line);
                    }
                }
            } catch (IOException ignored) {
                // The launcher reports a sanitized EOF rather than including arbitrary subprocess output.
            } finally {
                bound.completeExceptionally(new EOFException("test application stopped without a readiness marker"));
            }
        }

        Reply get(String path, String jwt) throws Exception {
            return request(path, jwt, null, null);
        }

        Reply postJson(String path, String jwt, Map<String, ?> value) throws Exception {
            return request(path, jwt, "application/json", value == null ? new byte[0] : JSON.writeValueAsBytes(value));
        }

        Reply upload(String path, String jwt, String user, String challenge) throws Exception {
            String boundary = "r06-" + UUID.randomUUID();
            var body = new ByteArrayOutputStream();
            part(body, boundary, "challengeId", challenge);
            if (user != null) part(body, boundary, "username", user);
            for (int i = 0; i < 3; i++) {
                write(body, "--" + boundary + "\r\nContent-Disposition: form-data; name=\"frames\";"
                        + " filename=\"fixture.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n");
                // Opaque JPEG markers only; the synthetic provider never decodes pixels.
                body.writeBytes(new byte[]{(byte) 0xff, (byte) 0xd8, (byte) 0xff, (byte) 0xd9});
                write(body, "\r\n");
            }
            write(body, "--" + boundary + "--\r\n");
            return request(path, jwt, "multipart/form-data; boundary=" + boundary, body.toByteArray());
        }

        private Reply request(String path, String jwt, String contentType, byte[] body) throws Exception {
            var request = HttpRequest.newBuilder(URI.create("http://" + LOOPBACK + ":" + port + path))
                    .timeout(Duration.ofSeconds(22));
            if (jwt != null) request.header("Authorization", "Bearer " + jwt);
            if (body == null) request.GET();
            else request.header("Content-Type", contentType).POST(HttpRequest.BodyPublishers.ofByteArray(body));
            var response = HTTP.send(instrument(request, body != null).build(), HttpResponse.BodyHandlers.ofByteArray());
            return new Reply(id, path, response.statusCode(), response.headers().firstValue("Retry-After").orElse(""),
                    JSON.readTree(response.body()));
        }

        private static void part(ByteArrayOutputStream body, String boundary, String name, String value) {
            write(body, "--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + name
                    + "\"\r\n\r\n" + value + "\r\n");
        }

        private static void write(ByteArrayOutputStream body, String text) {
            body.writeBytes(text.getBytes(StandardCharsets.US_ASCII));
        }

        @Override public void close() throws Exception {
            if (process == null) return;
            try {
                process.getOutputStream().close(); // EOF also ends startup/error paths in the child.
                if (!process.waitFor(8, TimeUnit.SECONDS)) process.destroy();
            } finally {
                if (process.isAlive()) process.destroyForcibly();
                assertTrue(process.waitFor(8, TimeUnit.SECONDS), "test JVM " + pid() + " stopped");
                if (drain != null) drain.join(1000);
                if (bound.isDone() && !bound.isCompletedExceptionally()) assertListenerClosed(bound.join());
            }
        }
    }

    /** Child process entry point. Spring never starts until the safe fixture coordinates are checked. */
    public static final class NodeMain {
        public static void main(String[] args) {
            try (var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
                String id = args[0];
                String inferenceOrigin = "http://" + LOOPBACK + ":" + args[2];
                if (!id.matches(NODE_ID)
                        || !HTTP_ORIGIN.matcher(inferenceOrigin).matches() || tcpPort(args[2]) == 0) {
                    throw new IllegalStateException("invalid isolated test fixture coordinates");
                }
                String username = input.readLine();
                String password = input.readLine();
                NodeDatabase database;
                String driver;
                if (id.startsWith("p1-")) {
                    String expectedSchema = input.readLine();
                    String expectedServerUuid = input.readLine();
                    String expectedDatadir = input.readLine();
                    if (expectedDatadir == null) {
                        throw new IllegalStateException("incomplete private MySQL fixture input");
                    }
                    var settings = new FaceP1MySql84TestDb.Settings(args[1], username, password, expectedSchema,
                            expectedServerUuid, expectedDatadir.isEmpty() ? null : expectedDatadir);
                    FaceP1MySql84TestDb.verify(settings);
                    database = new NodeDatabase(settings);
                    driver = "com.mysql.cj.jdbc.Driver";
                } else {
                    database = new NodeDatabase(args[1], username, password);
                    if (!"sa".equals(database.username()) || !isFixtureKey(database.password())) {
                        throw new IllegalStateException("invalid H2 fixture credentials");
                    }
                    try (var ignored = checkedConnection(database.url(), database.password())) {
                        // Verify the isolated H2 server before booting Spring.
                    }
                    driver = "org.h2.Driver";
                }
                var keys = new FixtureKeys(readKey(input), readKey(input), readKey(input), readKey(input));
                if (id.startsWith("r08-")) {
                    FaceR08DualInstanceConsistencyTest.runH2(input, id, database, keys, inferenceOrigin, args[3]);
                    return;
                }
                var app = new SpringApplication(PopulationMinitermApplication.class);
                app.addInitializers(context -> {
                    var env = context.getEnvironment();
                    env.getPropertySources().addFirst(new MapPropertySource("private-fixture-input", Map.of(
                            "spring.datasource.password", database.password(), "security.jwt.secret", keys.jwt(),
                            "face.auth.template-key.material", keys.template(), "face.auth.rate-limit.key",
                            keys.rateLimit(), "face.auth.inference.token", keys.inference())));
                    verifyEnvironment(env, database, driver, inferenceOrigin);
                });
                try (var ctx = (ServletWebServerApplicationContext) app.run(appArgs(
                        database, driver, id, inferenceOrigin, args[3], false))) {
                    verifyNode(ctx, id);
                    System.out.printf("DUAL_JVM_READY %s %d %d%n", id, ProcessHandle.current().pid(),
                            ctx.getWebServer().getPort());
                    System.out.flush();
                    input.readLine(); // Parent closes its pipe to stop this process.
                }
            } catch (Exception error) {
                // Never echo Spring property values, JDBC diagnostics, request data or exception messages.
                StringBuilder types = new StringBuilder("DUAL_JVM_STARTUP_FAILED");
                for (Throwable cause = error; cause != null && types.length() < 155; cause = cause.getCause()) {
                    types.append(' ').append(cause.getClass().getSimpleName());
                }
                System.out.println(types);
                System.exit(1);
            }
        }

        static void addSecrets(ConfigurableEnvironment env, NodeDatabase database, FixtureKeys keys) {
            env.getPropertySources().addFirst(new MapPropertySource("private-fixture-input", Map.of(
                    "spring.datasource.password", database.password(), "security.jwt.secret", keys.jwt(),
                    "face.auth.template-key.material", keys.template(), "face.auth.rate-limit.key",
                    keys.rateLimit(), "face.auth.inference.token", keys.inference())));
        }

        static String[] appArgs(NodeDatabase database, String driver, String id, String inferenceOrigin,
                                        String storage, boolean r08) {
            var values = new java.util.ArrayList<>(List.of(
                        "--spring.config.location=classpath:/application.properties", "--spring.main.banner-mode=off",
                        "--logging.config=classpath:org/springframework/boot/logging/log4j2/log4j2.xml",
                        "--logging.level.root=OFF",
                        "--server.address=" + LOOPBACK, "--server.port=0", "--population.instance-id=" + id,
                        "--spring.datasource.url=" + database.url(), "--spring.datasource.driver-class-name=" + driver,
                        "--spring.datasource.username=" + database.username(), "--spring.sql.init.mode=never",
                        "--population.datasource.replica.enabled=false", "--population.redis.enabled=false",
                        "--population.rabbitmq.enabled=false", "--population.ai.precheck.enabled=false",
                        "--population.ai.precheck.rabbit-enabled=false", "--population.scheduling.enabled=false",
                        "--population.s2.remote.enabled=false", "--policy.python.enabled=false", "--policy.rag.enabled=false",
                        "--export.dir=" + storage, "--application.upload.dir=" + storage,
                        "--face.auth.enabled=true", "--face.auth.service-available=true",
                        "--face.auth.consent-version=" + (r08 ? FaceR08DualInstanceConsistencyTest.CONSENT : CONSENT),
                        "--face.auth.template-key.version=r06-test-key",
                        "--face.auth.inference.base-url=" + inferenceOrigin, "--face.auth.inference.read-timeout-ms=16000",
                        "--face.auth.model-bundle-version=" + (r08 ? IsolatedBusinessHarnessMain.MODEL : MODEL),
                        "--face.auth.preprocess-version=" + (r08 ? IsolatedBusinessHarnessMain.PREPROCESS : PREPROCESS),
                        "--face.auth.policy-version=" + (r08 ? IsolatedBusinessHarnessMain.POLICY : POLICY),
                        "--security.jwt.revocation.mode=" + DURABLE_MODE));
            if (r08) {
                values.add("--spring.datasource.hikari.maximum-pool-size=" + FaceR08DualInstanceConsistencyTest.POOL_SIZE);
                values.add("--spring.datasource.hikari.minimum-idle=0");
            }
            return values.toArray(String[]::new);
        }

        static void verifyNode(ServletWebServerApplicationContext ctx, String id) {
            var boundAddress = ((TomcatWebServer) ctx.getWebServer()).getTomcat().getConnector()
                    .getProperty("address");
            if (!(boundAddress instanceof InetAddress ip) || !LOOPBACK.equals(ip.getHostAddress())
                    || !id.equals(S2TraceContext.instanceId())
                    || !id.equals(ctx.getEnvironment().getProperty("population.instance-id"))) {
                throw new IllegalStateException("test app listener or instance identity mismatch");
            }
        }

        private static String readKey(BufferedReader input) throws IOException {
            String value = input.readLine();
            if (!isFixtureKey(value)) {
                throw new IllegalStateException("invalid private fixture input");
            }
            return value;
        }

        private static boolean isFixtureKey(String value) {
            return value != null && value.matches("[A-Za-z0-9+/]{43}=");
        }

        static void verifyEnvironment(ConfigurableEnvironment env, NodeDatabase database, String driver,
                                              String inferenceOrigin) {
            if (!database.url().equals(env.getProperty("spring.datasource.url"))
                    || !driver.equals(env.getProperty("spring.datasource.driver-class-name"))
                    || !database.username().equals(env.getProperty("spring.datasource.username"))
                    || !database.password().equals(env.getProperty("spring.datasource.password"))
                    || !"never".equals(env.getProperty("spring.sql.init.mode"))
                    || !inferenceOrigin.equals(env.getProperty("face.auth.inference.base-url"))
                    || !LOOPBACK.equals(env.getProperty("server.address"))
                    || !"0".equals(env.getProperty("server.port"))
                    || !"false".equals(env.getProperty("population.datasource.replica.enabled"))
                    || !"false".equals(env.getProperty("population.redis.enabled"))
                    || !"true".equals(env.getProperty("face.auth.enabled"))
                    || !"true".equals(env.getProperty("face.auth.service-available"))
                    || !DURABLE_MODE.equals(env.getProperty("security.jwt.revocation.mode"))
                    || env.getActiveProfiles().length != 0) {
                throw new IllegalStateException("refusing unsafe resolved test application environment");
            }
        }
    }

    static final class InferenceFixture implements AutoCloseable {
        private static final Pattern REQUEST_ID = Pattern.compile("name=\"requestId\"\\r\\n[^\\r\\n]+"
                + "\\r\\n\\r\\n([0-9a-f-]{36})\\r\\n");
        private final AtomicInteger calls = new AtomicInteger();
        private final AtomicInteger errors = new AtomicInteger();
        private final AtomicReference<Gate> next = new AtomicReference<>();
        private final ExecutorService executor = Executors.newFixedThreadPool(2, task ->
                new Thread(task, "r06-synthetic-inference"));
        private final HttpServer http;
        private final int port;
        private final boolean r08;

        InferenceFixture(String token) throws IOException {
            this(token, false);
        }

        InferenceFixture(String token, boolean r08) throws IOException {
            this.r08 = r08;
            http = HttpServer.create(new InetSocketAddress(InetAddress.getByName(LOOPBACK), 0), 0);
            port = http.getAddress().getPort();
            http.setExecutor(executor);
            http.createContext("/internal/v1/face/analyze", exchange -> analyze(exchange, token));
            if (r08) {
                http.createContext("/internal/v1/health", exchange -> probe(exchange, token, "UP"));
                http.createContext("/internal/v1/ready", exchange -> probe(exchange, token, "READY"));
            }
            http.start();
        }

        int port() { return port; }

        int calls() { return calls.get(); }

        int errors() { return errors.get(); }

        private static void probe(HttpExchange exchange, String token, String status) throws IOException {
            try (exchange) {
                if (!"GET".equals(exchange.getRequestMethod())
                        || !token.equals(exchange.getRequestHeaders().getFirst("X-Face-Internal-Token"))) {
                    exchange.sendResponseHeaders(401, -1);
                    return;
                }
                byte[] body = JSON.writeValueAsBytes(Map.of("status", status));
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        }

        Gate pauseNext() {
            var gate = new Gate();
            if (!next.compareAndSet(null, gate)) throw new IllegalStateException("inference fixture already paused");
            return gate;
        }

        private void analyze(HttpExchange exchange, String token) throws IOException {
            try (exchange) {
                byte[] post = exchange.getRequestBody().readNBytes(4096);
                var id = REQUEST_ID.matcher(new String(post, StandardCharsets.ISO_8859_1));
                if (!"POST".equals(exchange.getRequestMethod())
                        || !token.equals(exchange.getRequestHeaders().getFirst("X-Face-Internal-Token"))
                        || !id.find() || post.length == 4096) {
                    errors.incrementAndGet();
                    exchange.sendResponseHeaders(500, -1);
                    return;
                }
                calls.incrementAndGet();
                var gate = next.getAndSet(null);
                if (gate != null) {
                    gate.thread = Thread.currentThread().getName();
                    gate.entered.countDown();
                    if (!gate.release.await(14, TimeUnit.SECONDS)) {
                        errors.incrementAndGet();
                        exchange.sendResponseHeaders(500, -1);
                        return;
                    }
                }
                var vector = new float[128];
                vector[0] = 1f;
                byte[] reply = JSON.writeValueAsBytes(Map.of(
                        "status", "PASS", "requestId", id.group(1),
                        "modelVersion", r08 ? IsolatedBusinessHarnessMain.MODEL : MODEL,
                        "preprocessVersion", r08 ? IsolatedBusinessHarnessMain.PREPROCESS : PREPROCESS,
                        "policyVersion", r08 ? IsolatedBusinessHarnessMain.POLICY : POLICY, "selectedFrameIndex", 0,
                        "embedding", vector, "qualitySummary", Map.of("singleFace", true, "qualityGatePassed", true),
                        "livenessSummary", Map.of("activePassed", true, "passivePassed", true, "continuityPassed", true),
                        "elapsedMs", 1));
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, reply.length);
                exchange.getResponseBody().write(reply);
            } catch (InterruptedException interrupted) {
                errors.incrementAndGet();
                Thread.currentThread().interrupt();
            }
        }

        @Override public void close() throws Exception {
            var pending = next.getAndSet(null);
            if (pending != null) pending.close();
            http.stop(0);
            executor.shutdownNow();
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS), "synthetic HTTP workers stopped");
            assertListenerClosed(port);
        }

        static final class Gate implements AutoCloseable {
            private final CountDownLatch entered = new CountDownLatch(1);
            private final CountDownLatch release = new CountDownLatch(1);
            private String thread;

            void awaitEntry() throws InterruptedException {
                assertTrue(entered.await(8, TimeUnit.SECONDS), "synthetic inference reached its pause gate");
            }

            void resume() { release.countDown(); }

            @Override public void close() { release.countDown(); }
        }
    }
}
