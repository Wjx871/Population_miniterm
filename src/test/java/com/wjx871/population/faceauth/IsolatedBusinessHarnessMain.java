package com.wjx871.population.faceauth;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.wjx871.population.PopulationMinitermApplication;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.faceauth.inference.HttpFaceInferenceClient;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.CharBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.embedded.tomcat.TomcatWebServer;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.web.context.support.StandardServletEnvironment;

/** Test classpath only. No application or transport replacement other than the private inference fixture. */
public final class IsolatedBusinessHarnessMain {
    static final String LOOPBACK = "127.0.0.1";
    static final String MODEL = "r02-bundle-v1";
    static final String PREPROCESS = "r02-bgr112-sface-minifas80-v1";
    static final String POLICY = "r02-policy-v1";
    static final String ANALYZE = "/internal/v1/face/analyze";
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final SecureRandom RANDOM = new SecureRandom();

    private IsolatedBusinessHarnessMain() {}

    public static void main(String[] args) {
        if (args.length != 0 || !noRetry()) {
            System.err.println("P2_D1_HARNESS_REQUIRES_NO_ARGUMENTS_AND_NO_CONNECT_RETRY");
            System.exit(2);
        }
        var console = System.console();
        try (var input = new BufferedReader(console == null
                ? new InputStreamReader(System.in, StandardCharsets.US_ASCII) : console.reader())) {
            String password;
            if (console == null) {
                password = readPassword(input);
            } else {
                char[] entered = console.readPassword("Temporary synthetic fixture password: ");
                try {
                    if (entered == null || !Pattern.matches("[A-Za-z0-9_-]{24,64}", CharBuffer.wrap(entered))) {
                        throw new IllegalArgumentException();
                    }
                    password = new String(entered);
                } finally {
                    if (entered != null) Arrays.fill(entered, '\0');
                }
            }
            try (var fixture = new InferenceFixture(false)) {
                var settings = fixture.settings();
                var env = new StandardServletEnvironment();
                // A caller's environment must not select a datasource, Spring profile or connector.
                env.getPropertySources().remove(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME);
                env.getPropertySources().remove(StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME);
                env.getPropertySources().addFirst(new MapPropertySource("p2-d1-fixture", settings));
                var app = new SpringApplication(PopulationMinitermApplication.class);
                app.setEnvironment(env);
                app.setAddCommandLineProperties(false);
                app.addInitializers(ctx -> verifyEnvironment(ctx.getEnvironment(), settings));
                // Spring closes Tomcat/Hikari on JVM shutdown; this hook owns only the second listener.
                var hook = new Thread(fixture::close, "p2-d1-inference-shutdown");
                Runtime.getRuntime().addShutdownHook(hook);
                try (var context = (ServletWebServerApplicationContext) app.run()) {
                    verifyRuntime(context);
                    seedPasswords(context.getBean(JdbcTemplate.class), context.getBean(PasswordEncoder.class), password);
                    password = null;
                    System.out.printf(
                            "{\"status\":\"READY\",\"port\":%d,\"profile\":\"ISOLATED_H2\",\"inferencePort\":%d}%n",
                            context.getWebServer().getPort(), fixture.port());
                    System.out.flush();
                    while (input.read() != -1) {
                        // The parent holds the pipe open. EOF, not browser traffic, ends this run.
                    }
                } finally {
                    try {
                        Runtime.getRuntime().removeShutdownHook(hook);
                    } catch (IllegalStateException ignored) {
                        // JVM shutdown has already started.
                    }
                }
            }
        } catch (Exception failure) {
            // Do not render Spring property values, request contents or exception messages.
            System.err.println("P2_D1_HARNESS_STARTUP_OR_IO_FAILED " + failure.getClass().getSimpleName());
            System.exit(1);
        }
    }

    private static String readPassword(BufferedReader input) throws IOException {
        // Caller generates one ephemeral fixture password and sends it on stdin, never via args.
        StringBuilder value = new StringBuilder(64);
        for (int next; (next = input.read()) != '\n'; ) {
            if (next == '\r') {
                if (input.read() != '\n') throw new IllegalArgumentException();
                break;
            }
            if (next < 0 || value.length() == 64) throw new IllegalArgumentException();
            value.append((char) next);
        }
        if (!Pattern.matches("[A-Za-z0-9_-]{24,64}", value)) throw new IllegalArgumentException();
        return value.toString();
    }

    static void seedPasswords(JdbcTemplate database, PasswordEncoder encoder, String password) {
        String hash = encoder.encode(password);
        if (database.update("UPDATE sys_user SET password_hash=? WHERE username IN ('viewer','population','admin')",
                hash) != 3) {
            throw new IllegalStateException("synthetic user fixtures missing");
        }
        // Other test schema accounts are outside the supported fixture workflow.
        database.update("UPDATE sys_user SET status='DISABLED' WHERE username NOT IN ('viewer','population','admin')");
    }

    static boolean noRetry() {
        String allMethods = System.getProperty("jdk.httpclient.enableAllMethodRetry");
        return Boolean.getBoolean("jdk.httpclient.disableRetryConnect")
                && (allMethods == null || !allMethods.isEmpty() && !Boolean.parseBoolean(allMethods));
    }

    static String randomSecret(int length, boolean urlSafe) {
        byte[] bytes = new byte[length];
        RANDOM.nextBytes(bytes);
        try {
            return (urlSafe ? Base64.getUrlEncoder().withoutPadding() : Base64.getEncoder()).encodeToString(bytes);
        } finally {
            Arrays.fill(bytes, (byte) 0);
        }
    }

    static void verifyEnvironment(ConfigurableEnvironment environment, Map<String, Object> pinned) {
        if (!noRetry() || environment.getActiveProfiles().length != 0 || pinned.entrySet().stream()
                .anyMatch(e -> !e.getValue().equals(environment.getProperty(e.getKey())))) {
            throw new IllegalStateException("isolated runtime settings differ");
        }
    }

    static void verifyRuntime(ServletWebServerApplicationContext context) {
        Object address = ((TomcatWebServer) context.getWebServer()).getTomcat().getConnector().getProperty("address");
        if (!(address instanceof InetAddress ip) || !LOOPBACK.equals(ip.getHostAddress())
                || !(context.getBean(FaceInferenceClient.class) instanceof HttpFaceInferenceClient client)
                || !client.isConfigured() || context.getBeanProvider(FaceMockShell.class).getIfAvailable() != null) {
            throw new IllegalStateException("isolated runtime did not bind expected listener and real client");
        }
    }

    enum SyntheticIdentity { A, B }
    enum Fault { VERSION_MISMATCH, LIVENESS_FAILED, SERVICE_NOT_READY }

    /** Stores a discrete contract observation only in the integration-test process, never images or credentials. */
    record Observation(String purpose, String expectedAction, int frameCount, SyntheticIdentity identity) {}

    static final class InferenceFixture implements AutoCloseable {
        private static final int MAX_REQUEST = 3_145_728;
        private static final int MAX_JPEG = 204_800;
        private static final Set<String> FIELDS = Set.of("requestId", "purpose", "expectedAction",
                "modelBundleVersion", "preprocessVersion", "policyVersion");
        private static final Pattern BOUNDARY = Pattern.compile("multipart/form-data; boundary=(face-[a-f0-9-]{36})");
        private static final Pattern PART_HEADER = Pattern.compile(
                "Content-Disposition: form-data; name=\"([A-Za-z]+)\"\\r\\n"
                        + "Content-Type: text/plain; charset=UTF-8");
        private static final String FRAME_HEADER =
                "Content-Disposition: form-data; name=\"frames\"; filename=\"frame.jpg\"\r\nContent-Type: image/jpeg";
        private final String token = randomSecret(48, true);
        private final HttpServer server;
        private final int port;
        private final boolean record;
        private final AtomicBoolean closed = new AtomicBoolean();
        private final AtomicReference<Fault> fault = new AtomicReference<>();
        private final ConcurrentLinkedQueue<Observation> observations = new ConcurrentLinkedQueue<>();
        private final AtomicInteger invalidRequests = new AtomicInteger();

        InferenceFixture(boolean record) throws IOException {
            this.record = record;
            server = HttpServer.create(new InetSocketAddress(InetAddress.getByName(LOOPBACK), 0), 8);
            port = server.getAddress().getPort();
            try {
                server.createContext("/internal/v1/", this::serve);
                server.start();
            } catch (RuntimeException failure) {
                server.stop(0);
                throw failure;
            }
        }

        int port() {
            return port;
        }

        Map<String, Object> settings() {
            return Map.ofEntries(
                    Map.entry("spring.config.location", "classpath:/application.properties"),
                    Map.entry("spring.main.banner-mode", "off"),
                    Map.entry("logging.config", "classpath:org/springframework/boot/logging/log4j2/log4j2.xml"),
                    Map.entry("logging.level.root", "OFF"),
                    Map.entry("server.address", LOOPBACK),
                    Map.entry("server.port", "0"),
                    Map.entry("spring.datasource.url",
                            "jdbc:h2:mem:p2_d1_" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE"),
                    Map.entry("spring.datasource.driver-class-name", "org.h2.Driver"),
                    Map.entry("spring.datasource.username", "sa"),
                    Map.entry("spring.datasource.password", randomSecret(24, true)),
                    Map.entry("spring.sql.init.mode", "always"),
                    Map.entry("spring.sql.init.schema-locations", "classpath:/schema.sql"),
                    Map.entry("population.datasource.replica.enabled", "false"),
                    Map.entry("population.redis.enabled", "false"),
                    Map.entry("population.rabbitmq.enabled", "false"),
                    Map.entry("population.ai.precheck.enabled", "false"),
                    Map.entry("population.ai.precheck.rabbit-enabled", "false"),
                    Map.entry("population.s2.remote.enabled", "false"),
                    Map.entry("population.scheduling.enabled", "false"),
                    Map.entry("policy.python.enabled", "false"),
                    Map.entry("policy.rag.enabled", "false"),
                    Map.entry("policy.ai.enabled", "false"),
                    Map.entry("face.auth.mock-shell.enabled", "false"),
                    Map.entry("security.jwt.secret", randomSecret(48, false)),
                    Map.entry("security.jwt.revocation.mode", "SINGLE_INSTANCE_LOCAL"),
                    Map.entry("security.jwt.revocation.production", "false"),
                    Map.entry("face.auth.enabled", "true"),
                    Map.entry("face.auth.service-available", "true"),
                    Map.entry("face.auth.template-key.version", "p2-d1-ephemeral"),
                    Map.entry("face.auth.template-key.material", randomSecret(32, false)),
                    Map.entry("face.auth.template-key.previous", ""),
                    Map.entry("face.auth.rate-limit.key", randomSecret(32, false)),
                    Map.entry("face.auth.model-bundle-version", MODEL),
                    Map.entry("face.auth.preprocess-version", PREPROCESS),
                    Map.entry("face.auth.policy-version", POLICY),
                    Map.entry("face.auth.inference.base-url", "http://" + LOOPBACK + ":" + port),
                    Map.entry("face.auth.inference.token", token),
                    Map.entry("face.auth.inference.read-timeout-ms", "5000"));
        }

        void failNext(Fault failure) {
            if (!record || !fault.compareAndSet(null, failure)) throw new IllegalStateException();
        }

        List<Observation> drainObservations() {
            var results = List.copyOf(observations);
            observations.clear();
            return results;
        }

        int invalidRequests() {
            return invalidRequests.get();
        }

        private void serve(HttpExchange request) throws IOException {
            try (request) {
                var headers = request.getRequestHeaders();
                var supplied = headers.get("X-Face-Internal-Token");
                if (supplied == null || supplied.size() != 1 || !MessageDigest.isEqual(ascii(token), ascii(supplied.get(0)))) {
                    if (record) invalidRequests.incrementAndGet();
                    request.sendResponseHeaders(401, -1);
                    return;
                }
                if (headers.containsKey("Authorization") || request.getRequestURI().getRawQuery() != null) {
                    invalid(request, 400);
                    return;
                }
                String path = request.getRequestURI().getRawPath();
                String method = request.getRequestMethod();
                if (method.equals("GET") && path.equals("/internal/v1/health")) {
                    respond(request, 200, Map.of("status", "UP"));
                } else if (method.equals("GET") && path.equals("/internal/v1/ready")) {
                    respond(request, 200, Map.of("status", "READY"));
                } else if (method.equals("POST") && path.equals(ANALYZE)) {
                    analyze(request);
                } else {
                    if (record) invalidRequests.incrementAndGet();
                    request.sendResponseHeaders(404, -1);
                }
            }
        }

        private void invalid(HttpExchange request, int status) throws IOException {
            if (record) invalidRequests.incrementAndGet();
            respond(request, status, Map.of("status", "REJECT", "errorCode",
                    status == 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST"));
        }

        private void analyze(HttpExchange request) throws IOException {
            var contentTypes = request.getRequestHeaders().getOrDefault("Content-Type", List.of(""));
            var boundary = BOUNDARY.matcher(contentTypes.get(0));
            if (contentTypes.size() != 1 || !boundary.matches()
                    || request.getRequestHeaders().containsKey("Content-Encoding")) {
                invalid(request, 400);
                return;
            }
            byte[] payload = request.getRequestBody().readNBytes(MAX_REQUEST + 1);
            try {
                if (payload.length > MAX_REQUEST) {
                    invalid(request, 413);
                    return;
                }
                ParsedUpload upload;
                try {
                    upload = parse(payload, boundary.group(1));
                } catch (IllegalArgumentException | IOException invalid) {
                    invalid(request, 400);
                    return;
                }
                if (record) observations.add(upload.observation());
                Fault reply = fault.getAndSet(null);
                if (reply == Fault.LIVENESS_FAILED || reply == Fault.SERVICE_NOT_READY) {
                    respond(request, reply == Fault.LIVENESS_FAILED ? 422 : 503, Map.of("status", "REJECT",
                            "errorCode", reply.name(), "requestId", upload.requestId()));
                    return;
                }
                float[] vector = new float[128];
                vector[upload.observation().identity() == SyntheticIdentity.A ? 0 : 1] = 1.0f;
                try {
                    respond(request, 200, Map.of("status", "PASS", "requestId", upload.requestId(),
                            "modelVersion", reply == Fault.VERSION_MISMATCH ? "p2-d1-wrong-model" : MODEL,
                            "preprocessVersion", PREPROCESS, "policyVersion", POLICY, "selectedFrameIndex", 0,
                            "embedding", vector, "qualitySummary", Map.of("singleFace", true, "qualityGatePassed", true),
                            "livenessSummary", Map.of("activePassed", true, "passivePassed", true, "continuityPassed", true),
                            "elapsedMs", 0));
                } finally {
                    Arrays.fill(vector, 0.0f);
                }
            } finally {
                Arrays.fill(payload, (byte) 0);
            }
        }

        private static ParsedUpload parse(byte[] body, String boundary) throws IOException {
            byte[] delimiter = ascii("--" + boundary);
            byte[] separator = ascii("\r\n--" + boundary);
            byte[] newline = ascii("\r\n");
            byte[] endHeaders = ascii("\r\n\r\n");
            Map<String, String> fields = new HashMap<>();
            int frames = 0;
            long chroma = 0;
            int cursor = 0;
            while (true) {
                require(starts(body, cursor, delimiter));
                cursor += delimiter.length;
                if (starts(body, cursor, ascii("--\r\n"))) {
                    require(cursor + 4 == body.length);
                    break;
                }
                require(starts(body, cursor, newline));
                cursor += newline.length;
                int headerEnd = find(body, cursor, endHeaders);
                require(headerEnd >= cursor && headerEnd - cursor <= 196);
                String head = new String(body, cursor, headerEnd - cursor, StandardCharsets.US_ASCII);
                cursor = headerEnd + endHeaders.length;
                int partEnd = find(body, cursor, separator);
                require(partEnd >= cursor);
                int length = partEnd - cursor;
                var field = PART_HEADER.matcher(head);
                if (field.matches()) {
                    String name = field.group(1);
                    require(FIELDS.contains(name) && length <= 96);
                    String value = new String(body, cursor, length, StandardCharsets.US_ASCII);
                    require(fields.putIfAbsent(name, value) == null);
                } else {
                    require(head.equals(FRAME_HEADER) && ++frames <= 8 && length >= 3 && length <= MAX_JPEG);
                    chroma += jpegChroma(body, cursor, length);
                }
                cursor = partEnd + newline.length;
            }
            require(fields.keySet().equals(FIELDS) && frames >= 3);
            require(fields.get("requestId").matches("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"));
            String purpose = fields.get("purpose");
            String action = fields.get("expectedAction");
            require(Set.of("ENROLL", "UPDATE", "LOGIN").contains(purpose) && Set.of("TURN_LEFT", "TURN_RIGHT").contains(action));
            require(MODEL.equals(fields.get("modelBundleVersion")) && PREPROCESS.equals(fields.get("preprocessVersion"))
                    && POLICY.equals(fields.get("policyVersion")));
            return new ParsedUpload(fields.get("requestId"),
                    new Observation(purpose, action, frames, chroma > 12L * frames ? SyntheticIdentity.B : SyntheticIdentity.A));
        }

        private static long jpegChroma(byte[] body, int start, int length) throws IOException {
            require(starts(body, start, new byte[]{(byte) 0xff, (byte) 0xd8, (byte) 0xff}));
            var reader = ImageIO.getImageReadersByFormatName("JPEG").next();
            try (var stream = new MemoryCacheImageInputStream(new ByteArrayInputStream(body, start, length))) {
                reader.setInput(stream, true, true);
                int width = reader.getWidth(0);
                int height = reader.getHeight(0);
                require(width >= 1 && width <= 640 && height >= 1 && height <= 480);
                var frame = reader.read(0);
                long chroma = 0;
                try {
                    for (int y = 0; y < height; y++) {
                        for (int x = 0; x < width; x++) {
                            int rgb = frame.getRGB(x, y);
                            chroma += (rgb & 255) - ((rgb >>> 16) & 255);
                        }
                    }
                    return chroma / (width * height);
                } finally {
                    frame.flush();
                }
            } finally {
                reader.dispose();
            }
        }

        private record ParsedUpload(String requestId, Observation observation) {}

        private static void require(boolean valid) {
            if (!valid) throw new IllegalArgumentException("invalid synthetic inference request");
        }

        private static boolean starts(byte[] bytes, int offset, byte[] expected) {
            if (offset < 0 || offset + expected.length > bytes.length) return false;
            return Arrays.equals(bytes, offset, offset + expected.length, expected, 0, expected.length);
        }

        private static int find(byte[] bytes, int offset, byte[] expected) {
            for (int i = offset; i <= bytes.length - expected.length; i++) {
                if (bytes[i] == expected[0] && starts(bytes, i, expected)) return i;
            }
            return -1;
        }

        private static byte[] ascii(String value) {
            return value.getBytes(StandardCharsets.US_ASCII);
        }

        private static void respond(HttpExchange exchange, int status, Map<String, ?> result) throws IOException {
            byte[] bytes = JSON.writeValueAsBytes(new LinkedHashMap<>(result));
            try {
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.sendResponseHeaders(status, bytes.length);
                exchange.getResponseBody().write(bytes);
            } finally {
                Arrays.fill(bytes, (byte) 0);
            }
        }

        @Override public void close() {
            if (closed.compareAndSet(false, true)) server.stop(0);
        }
    }
}
