package com.wjx871.population.faceauth.inference;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.wjx871.population.faceauth.FaceAuthException;
import com.wjx871.population.faceauth.FaceErrorCode;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;
import org.junit.jupiter.api.parallel.ResourceLock;
import org.junit.jupiter.api.parallel.Resources;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.MethodSource;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageOutputStream;
import java.awt.Color;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import java.util.stream.Stream;

import static com.wjx871.population.faceauth.FaceErrorCode.FACE_SERVICE_UNAVAILABLE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

@ResourceLock(Resources.SYSTEM_PROPERTIES)
class HttpFaceInferenceClientTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final JsonNode CONTRACT = readContract();
    private static final JsonNode PROTOCOL = CONTRACT.required("protocol");
    private static final JsonNode ANALYZE = PROTOCOL.required("endpoints").required("analyze");
    private static final String ANALYZE_PATH = ANALYZE.required("path").asText();
    private static final String TOKEN_HEADER = PROTOCOL.required("internalAuthHeader").asText();
    private static final String TEST_TOKEN = "fixture-loopback-service-only";
    private static final String DISABLE_RETRY_CONNECT = "jdk.httpclient.disableRetryConnect";
    private static final JsonNode LOGIN = CONTRACT.required("negativeControl").required("request");
    private static final JsonNode PASS = CONTRACT.required("analyzePass").required(0).required("body");
    private static final Pattern PART_NAME = Pattern.compile("(?:^|;)\\s*name=\"([^\"]+)\"(?=;|$)");
    private static boolean addedRetryFlag;

    private final AtomicInteger calls = new AtomicInteger();
    private final AtomicInteger redirectCalls = new AtomicInteger();
    private final AtomicReference<Received> received = new AtomicReference<>();
    private final AtomicReference<Throwable> stubFailure = new AtomicReference<>();
    private HttpServer server;
    private ExecutorService workers;
    private String origin;
    private volatile Reply reply;

    @BeforeAll
    static void configureLoopbackTestJvm() {
        String allMethods = System.getProperty("jdk.httpclient.enableAllMethodRetry");
        assumeTrue(allMethods == null || (!allMethods.isEmpty() && !Boolean.parseBoolean(allMethods)),
                "The supplied JVM flag explicitly enables retries for all methods");
        if (System.getProperty(DISABLE_RETRY_CONNECT) == null) {
            // Allow plain Maven test runs. Acceptance also supplies this flag at JVM startup.
            System.setProperty(DISABLE_RETRY_CONNECT, "true");
            addedRetryFlag = true;
        }
        assumeTrue(Boolean.getBoolean(DISABLE_RETRY_CONNECT),
                "The supplied JVM flag does not disable connection retries");
    }

    @AfterAll
    static void restoreLoopbackTestJvm() {
        if (addedRetryFlag) {
            System.clearProperty(DISABLE_RETRY_CONNECT);
            addedRetryFlag = false;
        }
    }

    @BeforeEach
    void startLoopback() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        workers = Executors.newCachedThreadPool();
        server.setExecutor(workers);
        server.createContext(ANALYZE_PATH, exchange -> {
            calls.incrementAndGet();
            try (exchange) {
                var request = new Received(exchange.getRequestMethod(), exchange.getRequestURI(),
                        exchange.getRequestHeaders(), exchange.getRequestBody().readAllBytes());
                received.set(request);
                reply.send(exchange, request);
            } catch (Exception | AssertionError e) {
                stubFailure.compareAndSet(null, e);
            }
        });
        server.createContext("/redirect-target", exchange -> {
            redirectCalls.incrementAndGet();
            try (exchange) {
                exchange.sendResponseHeaders(401, -1);
            }
        });
        server.start();
        origin = "http://127.0.0.1:" + server.getAddress().getPort();
    }

    @AfterEach
    void stopLoopback() {
        if (server != null) {
            server.stop(0);
        }
        if (workers != null) {
            workers.shutdownNow();
        }
    }

    @Test
    void readinessRequiresAuthenticatedExactReadyAndDetectsLostTunnel() {
        var client = new HttpFaceInferenceClient(origin, TEST_TOKEN, "1500", "8000", "model", "prep", "policy");
        var replies = new java.util.ArrayDeque<>(List.of(
                "{\"status\":\"NOT_READY\"}", "{\"status\":\"READY\",\"mode\":\"diag\"}",
                "{\"status\":\"READY\"} {}", "{\"status\":\"READY\"}"));
        server.createContext("/internal/v1/ready", x -> {
            try (x) {
                if (!"GET".equals(x.getRequestMethod()) || !TEST_TOKEN.equals(x.getRequestHeaders().getFirst(TOKEN_HEADER))
                        || x.getRequestHeaders().containsKey("Authorization") || x.getRequestBody().read() != -1) {
                    x.sendResponseHeaders(401, -1);
                    return;
                }
                respondJson(x, 200, replies.remove());
            }
        });
        for (int i = 0; i < 3; i++) assertThat(client.isReady()).isFalse();
        assertThat(client.isReady()).isTrue();
        server.stop(0);
        server = null;
        assertThat(client.isReady()).isFalse();
    }

    @Test
    void stalledReadyBodyCannotHoldAdmissionOpen() {
        var client = new HttpFaceInferenceClient(origin, TEST_TOKEN, "1500", "500", "model", "prep", "policy");
        var release = new java.util.concurrent.CountDownLatch(1);
        server.createContext("/internal/v1/ready", x -> {
            try (x) {
                x.getResponseHeaders().set("Content-Type", "application/json");
                x.sendResponseHeaders(200, 0);
                release.await(5, java.util.concurrent.TimeUnit.SECONDS);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
            }
        });
        long start = System.nanoTime();
        try {
            assertThat(client.isReady()).isFalse();
            assertThat(System.nanoTime() - start).isLessThan(3_000_000_000L);
        } finally {
            release.countDown();
        }
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("fixtureCases")
    void enforcesR00FixturesOverHttp(WireCase fixture) throws IOException {
        JsonNode metadata = fixture.request().required("metadata");
        List<byte[]> frames = jpegFrames(fixture.request().required("frames").size());
        reply = (exchange, request) -> {
            ObjectNode body = ((ObjectNode) fixture.body()).deepCopy();
            // Replace only the fixture's legitimate echo. A forged ID must remain forged on the wire.
            if (body.path("requestId").asText().equals(metadata.required("requestId").asText())) {
                body.put("requestId", request.requestId());
            }
            String json = body.toString();
            if (fixture.rawLiteral() != null) {
                JsonNode literal = body.at(fixture.rawLiteral().required("jsonPointer").asText());
                String token = fixture.rawLiteral().required("unquotedToken").asText();
                assertThat(literal.asText()).isEqualTo(token);
                json = json.replace(literal.toString(), token);
            }
            respondJson(exchange, fixture.httpStatus(), json);
        };

        FaceInferenceClient client = client(metadata, "5000");
        assertThat(client.isConfigured()).isTrue();
        if (fixture.expectedError() == null) {
            var result = analyze(client, metadata, frames);
            assertThat(result.modelVersion()).isEqualTo(fixture.body().required("modelVersion").asText());
            assertThat(result.preprocessVersion()).isEqualTo(fixture.body().required("preprocessVersion").asText());
            assertThat(result.policyVersion()).isEqualTo(fixture.body().required("policyVersion").asText());
            var embedding = result.embedding();
            JsonNode expectedEmbedding = fixture.body().required("embedding");
            assertThat(embedding).hasSize(expectedEmbedding.size());
            for (int i = 0; i < embedding.length; i++) {
                assertThat((double) embedding[i]).isEqualTo(expectedEmbedding.get(i).asDouble());
            }
        } else {
            var error = assertThrows(FaceAuthException.class, () -> analyze(client, metadata, frames));
            assertPublicError(error, fixture.expectedError(), fixture.publicStatus());
        }
        assertWireRequest(metadata, frames);
    }

    @ParameterizedTest(name = "{0}")
    @CsvSource({
            "lower-endpoint, 0.999, 0, true",
            "upper-endpoint, 0.05825242718446602, 0.99930358486654, true",
            "outside-wire-rounds-inside-float, 0.99899999, 0, false",
            "inside-wire-rounds-outside-float, 1.001, 0, false"
    })
    void requiresValidNormBothOnWireAndInReturnedVector(String description, double first, double second,
                                                       boolean accepted) throws IOException {
        JsonNode metadata = LOGIN.required("metadata");
        List<byte[]> frames = jpegFrames(LOGIN.required("frames").size());
        reply = (exchange, request) -> {
            ObjectNode body = passBody(request);
            ArrayNode embedding = (ArrayNode) body.required("embedding");
            embedding.set(0, first);
            embedding.set(1, second);
            respondJson(exchange, 200, body.toString());
        };
        FaceInferenceClient client = client(metadata, "5000");
        if (accepted) {
            var embedding = analyze(client, metadata, frames).embedding();
            assertThat(embedding[0]).as(description).isEqualTo((float) first);
            assertThat(embedding[1]).as(description).isEqualTo((float) second);
        } else {
            assertUnavailable(() -> analyze(client, metadata, frames));
        }
        assertWireRequest(metadata, frames);
    }

    @Test
    void rejectsDuplicateKeysAndTrailingObjectsEvenWhenTheLastValueIsValid() throws IOException {
        JsonNode metadata = LOGIN.required("metadata");
        List<byte[]> frames = jpegFrames(LOGIN.required("frames").size());
        List<BodyTransform> invalidBodies = List.of(
                json -> "{\"requestId\":\"fixture-forged\"," + json.substring(1),
                // Preserve the property count while replacing one required gate with a duplicate.
                json -> json.replace("\"qualityGatePassed\":true", "\"singleFace\":true"),
                json -> json + "\n{}");
        for (BodyTransform invalidBody : invalidBodies) {
            int before = calls.get();
            reply = (exchange, request) -> {
                String valid = passJson(request);
                String invalid = invalidBody.apply(valid);
                assertThat(invalid).isNotEqualTo(valid);
                respondJson(exchange, 200, invalid);
            };
            assertUnavailable(() -> analyze(client(metadata, "5000"), metadata, frames));
            assertThat(stubFailure.get()).isNull();
            assertThat(calls.get() - before).isOne();
        }
    }

    @Test
    void rejectsMalformedUtf8EvenIfTreatedAsAnAsciiCharacterItWouldBeAValidResponse() throws IOException {
        JsonNode metadata = LOGIN.required("metadata");
        List<byte[]> frames = jpegFrames(LOGIN.required("frames").size());
        reply = (exchange, request) -> {
            String valid = passJson(request);
            int p = valid.indexOf("\"PASS\"") + 1;
            assertThat(p).isPositive();
            var raw = new ByteArrayOutputStream();
            raw.writeBytes(valid.substring(0, p).getBytes(StandardCharsets.UTF_8));
            // C1 90 is the forbidden two-byte overlong spelling of the ASCII 'P'.
            raw.write(0xC1);
            raw.write(0x90);
            raw.writeBytes(valid.substring(p + 1).getBytes(StandardCharsets.UTF_8));
            respondBytes(exchange, 200, raw.toByteArray());
        };
        assertUnavailable(() -> analyze(client(metadata, "5000"), metadata, frames));
        assertWireRequest(metadata, frames);
    }

    @Test
    void rejectsUnauthorizedUnknownAndUncorrelatedResponsesWithoutRetry() throws IOException {
        JsonNode metadata = LOGIN.required("metadata");
        List<byte[]> frames = jpegFrames(LOGIN.required("frames").size());
        var failureReplies = List.<Reply>of(
                (exchange, request) -> exchange.sendResponseHeaders(401, -1),
                (exchange, request) -> exchange.close(),
                (exchange, request) -> respondJson(exchange, 422, rejectJson(request.requestId(), "UNKNOWN_ERROR")),
                (exchange, request) -> respondJson(exchange, 422, rejectJson("fixture-forged", "NO_FACE")),
                (exchange, request) -> respondJson(exchange, 503, rejectJson("srv-synthetic", "SERVICE_NOT_READY")));
        for (Reply failureReply : failureReplies) {
            int before = calls.get();
            reply = failureReply;
            assertUnavailable(() -> analyze(client(metadata, "5000"), metadata, frames));
            assertThat(stubFailure.get()).isNull();
            assertThat(calls.get() - before).isOne();
        }
    }

    @Test
    void neverFollowsRedirectOrForwardsBrowserCredentials() throws IOException {
        JsonNode metadata = LOGIN.required("metadata");
        List<byte[]> frames = jpegFrames(LOGIN.required("frames").size());
        reply = (exchange, request) -> {
            exchange.getResponseHeaders().set("Location", origin + "/redirect-target");
            exchange.sendResponseHeaders(307, -1);
        };
        var browser = new MockHttpServletRequest();
        browser.addHeader("Authorization", "Bearer fixture-browser-only");
        browser.addHeader(TOKEN_HEADER, "fixture-spoofed-client-token");
        browser.addHeader("Cookie", "fixture-browser-only=true");
        var context = new ServletRequestAttributes(browser);
        RequestContextHolder.setRequestAttributes(context);
        try {
            assertUnavailable(() -> analyze(client(metadata, "5000"), metadata, frames));
        } finally {
            RequestContextHolder.resetRequestAttributes();
            context.requestCompleted();
        }
        assertWireRequest(metadata, frames);
        assertThat(redirectCalls.get()).isZero();
    }

    @Test
    void responseDeadlineIncludesWaitingForHeadersAndDoesNotRetry() throws IOException {
        JsonNode metadata = LOGIN.required("metadata");
        List<byte[]> frames = jpegFrames(LOGIN.required("frames").size());
        var release = new CountDownLatch(1);
        reply = (exchange, request) -> release.await(5, TimeUnit.SECONDS);
        try {
            FaceInferenceClient client = client(metadata, "500");
            assertTimeoutPreemptively(Duration.ofSeconds(3),
                    () -> assertUnavailable(() -> analyze(client, metadata, frames)));
            assertWireRequest(metadata, frames);
        } finally {
            release.countDown();
        }
    }

    @Test
    void responseDeadlineAlsoCapsContinuousChunkedBodyAndDoesNotRetry() throws IOException {
        JsonNode metadata = LOGIN.required("metadata");
        List<byte[]> frames = jpegFrames(LOGIN.required("frames").size());
        var firstChunk = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        reply = (exchange, request) -> {
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, 0);
            try (var output = exchange.getResponseBody()) {
                output.write('{');
                output.flush();
                firstChunk.countDown();
                for (int i = 0; i < 250 && !release.await(20, TimeUnit.MILLISECONDS); i++) {
                    // Keep the stream active without completing the otherwise valid JSON document.
                    output.write(' ');
                    output.flush();
                }
                output.write(passJson(request).substring(1).getBytes(StandardCharsets.UTF_8));
            } catch (IOException clientClosedOnDeadline) {
                if (firstChunk.getCount() != 0) {
                    throw clientClosedOnDeadline;
                }
            }
        };
        try {
            FaceInferenceClient client = client(metadata, "500");
            assertTimeoutPreemptively(Duration.ofSeconds(3),
                    () -> assertUnavailable(() -> analyze(client, metadata, frames)));
            assertThat(firstChunk.getCount()).isZero();
            assertWireRequest(metadata, frames);
        } finally {
            release.countDown();
        }
    }

    private void assertWireRequest(JsonNode metadata, List<byte[]> expectedFrames) {
        assertThat(stubFailure.get()).isNull();
        assertThat(calls.get()).isOne();
        Received request = received.get();
        assertThat(request).isNotNull();
        assertThat(request.method()).isEqualTo(ANALYZE.required("method").asText());
        assertThat(request.uri()).isEqualTo(URI.create(ANALYZE_PATH));
        assertThat(request.headers().get(TOKEN_HEADER)).containsExactly(TEST_TOKEN);
        assertThat(request.headers().getFirst("Authorization")).isNull();
        assertThat(request.headers().getFirst("Cookie")).isNull();
        assertThat(request.body().length).isLessThanOrEqualTo(PROTOCOL.at("/limits/maxRequestBytes").asInt());

        List<Part> parts = request.parts();
        List<String> textNames = new ArrayList<>();
        PROTOCOL.at("/fields/text").forEach(name -> textNames.add(name.asText()));
        String frameName = PROTOCOL.at("/fields/file").asText();
        var textParts = parts.stream().filter(part -> !part.name().equals(frameName)).toList();
        assertThat(textParts).extracting(Part::name).containsExactlyInAnyOrderElementsOf(textNames);
        for (Part part : textParts) {
            assertThat(part.disposition()).doesNotContain("filename=");
            if (part.name().equals("requestId")) {
                assertThat(part.text()).matches("[A-Za-z0-9][A-Za-z0-9._:-]{0,63}");
            } else {
                assertThat(part.text()).isEqualTo(metadata.required(part.name()).asText());
            }
        }
        var frameParts = parts.stream().filter(part -> part.name().equals(frameName)).toList();
        assertThat(frameParts).hasSize(expectedFrames.size());
        for (int i = 0; i < frameParts.size(); i++) {
            Part part = frameParts.get(i);
            assertThat(part.disposition()).contains("filename=\"");
            assertThat(part.mediaType()).isEqualTo("image/jpeg");
            assertThat(part.bytes()).containsExactly(expectedFrames.get(i));
        }
    }

    private static Stream<WireCase> fixtureCases() {
        var cases = new ArrayList<WireCase>();
        CONTRACT.required("analyzePass").forEach(fixture -> cases.add(new WireCase(
                fixture.required("id").asText(), fixture.required("request"), fixture.required("httpStatus").asInt(),
                fixture.required("body"), null, null, 0)));
        CONTRACT.required("analyzeReject").forEach(fixture -> {
            JsonNode body = fixture.required("body");
            JsonNode mapping = PROTOCOL.required("pythonToJavaErrorMap").required(body.required("errorCode").asText());
            int privateStatus = fixture.required("httpStatus").asInt();
            assertThat(privateStatus).isEqualTo(mapping.required("pythonHttpStatus").asInt());
            var error = FaceErrorCode.valueOf(mapping.required("javaFaceError").asText());
            int publicStatus = mapping.required("javaHttpStatus").asInt();
            String id = fixture.required("id").asText();
            cases.add(new WireCase(id, LOGIN, privateStatus, body, null, error, publicStatus));
            if (fixture.has("alsoValidBeforeRequestId")) {
                cases.add(new WireCase(id + "-before-id", LOGIN, privateStatus,
                        fixture.required("alsoValidBeforeRequestId"), null, error, publicStatus));
            }
        });
        CONTRACT.required("invalidResponse").forEach(fixture -> {
            String id = fixture.required("id").asText();
            int status = fixture.required("httpStatus").asInt();
            JsonNode body = fixture.required("body");
            cases.add(new WireCase(id, LOGIN, status, body, null, FACE_SERVICE_UNAVAILABLE, 503));
            if (fixture.has("rawJsonParserCase")) {
                cases.add(new WireCase(id + "-raw", LOGIN, status, body, fixture.required("rawJsonParserCase"),
                        FACE_SERVICE_UNAVAILABLE, 503));
            }
        });
        return cases.stream();
    }

    private FaceInferenceClient client(JsonNode metadata, String deadlineMs) {
        return new HttpFaceInferenceClient(origin, TEST_TOKEN, "1500", deadlineMs,
                metadata.required("modelBundleVersion").asText(), metadata.required("preprocessVersion").asText(),
                metadata.required("policyVersion").asText());
    }

    private static FaceInferenceResult analyze(FaceInferenceClient client, JsonNode metadata, List<byte[]> frames) {
        return client.analyze(metadata.required("purpose").asText(), metadata.required("expectedAction").asText(), frames);
    }

    private static void assertUnavailable(Executable analyze) {
        assertPublicError(assertThrows(FaceAuthException.class, analyze), FACE_SERVICE_UNAVAILABLE, 503);
    }

    private static void assertPublicError(FaceAuthException error, FaceErrorCode expectedError, int expectedStatus) {
        assertThat(error.code()).isEqualTo(expectedError);
        assertThat(error.code().status().value()).isEqualTo(expectedStatus);
        assertThat(error).hasMessage(expectedError.message()).hasNoCause();
    }

    private static String passJson(Received request) {
        return passBody(request).toString();
    }

    private static ObjectNode passBody(Received request) {
        return ((ObjectNode) PASS).deepCopy().put("requestId", request.requestId());
    }

    private static String rejectJson(String requestId, String code) {
        return JSON.createObjectNode().put("status", "REJECT").put("requestId", requestId)
                .put("errorCode", code).toString();
    }

    private static void respondJson(HttpExchange exchange, int status, String json) throws IOException {
        respondBytes(exchange, status, json.getBytes(StandardCharsets.UTF_8));
    }

    private static void respondBytes(HttpExchange exchange, int status, byte[] bytes) throws IOException {
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=UTF-8");
        exchange.sendResponseHeaders(status, bytes.length);
        try (var output = exchange.getResponseBody()) {
            output.write(bytes);
        }
    }

    private static JsonNode readContract() {
        try {
            return JSON.readTree(Path.of("doc", "course", "face-auth", "fixtures",
                    "internal-face-analyze-contract.json").toFile());
        } catch (IOException e) {
            throw new IllegalStateException("Unable to read the shared R00 fixtures", e);
        }
    }

    private static List<byte[]> jpegFrames(int count) throws IOException {
        var frames = new ArrayList<byte[]>();
        for (int frame = 0; frame < count; frame++) {
            var image = new BufferedImage(8, 8, BufferedImage.TYPE_INT_RGB);
            int color = Color.HSBtoRGB(frame / 8f, 1.0f, 1.0f);
            for (int y = 0; y < image.getHeight(); y++) {
                for (int x = 0; x < image.getWidth(); x++) {
                    image.setRGB(x, y, color);
                }
            }
            var output = new ByteArrayOutputStream();
            // Use an explicitly memory-backed JPEG writer so even synthetic frames never spill to disk.
            var jpegWriter = ImageIO.getImageWritersByFormatName("jpeg").next();
            try (var pixels = new MemoryCacheImageOutputStream(output)) {
                jpegWriter.setOutput(pixels);
                jpegWriter.write(image);
            } finally {
                jpegWriter.dispose();
            }
            frames.add(output.toByteArray());
        }
        return frames;
    }

    private record WireCase(String id, JsonNode request, int httpStatus, JsonNode body, JsonNode rawLiteral,
                            FaceErrorCode expectedError, int publicStatus) {
        @Override
        public String toString() {
            return id;
        }
    }

    private record Part(String name, String disposition, String mediaType, byte[] bytes) {
        String text() {
            return new String(bytes, StandardCharsets.UTF_8);
        }
    }

    private record Received(String method, URI uri, Headers headers, byte[] body) {
        List<Part> parts() {
            MediaType type = MediaType.parseMediaType(headers.getFirst("Content-Type"));
            assertThat(type.isCompatibleWith(MediaType.MULTIPART_FORM_DATA)).isTrue();
            String boundary = type.getParameter("boundary");
            assertThat(boundary).isNotBlank();
            if (boundary.startsWith("\"") && boundary.endsWith("\"")) {
                boundary = boundary.substring(1, boundary.length() - 1);
            }
            String delimiter = "--" + boundary;
            // ISO-8859-1 round-trips every byte while parsing MIME boundaries and headers.
            String wire = new String(body, StandardCharsets.ISO_8859_1);
            assertThat(wire).startsWith(delimiter + "\r\n");
            String[] blocks = wire.substring(delimiter.length()).split(Pattern.quote("\r\n" + delimiter), -1);
            assertThat(blocks[blocks.length - 1]).isIn("--", "--\r\n");
            var parts = new ArrayList<Part>();
            for (int i = 0; i < blocks.length - 1; i++) {
                String block = blocks[i];
                int separator = block.indexOf("\r\n\r\n");
                assertThat(separator).isGreaterThan(2);
                var partHeaders = new Headers();
                for (String line : block.substring(2, separator).split("\r\n")) {
                    int colon = line.indexOf(':');
                    assertThat(colon).isGreaterThan(0);
                    partHeaders.add(line.substring(0, colon), line.substring(colon + 1).strip());
                }
                String disposition = partHeaders.getFirst("Content-Disposition");
                assertThat(disposition).startsWith("form-data;");
                var name = PART_NAME.matcher(disposition);
                assertThat(name.find()).isTrue();
                parts.add(new Part(name.group(1), disposition, partHeaders.getFirst("Content-Type"),
                        block.substring(separator + 4).getBytes(StandardCharsets.ISO_8859_1)));
            }
            return parts;
        }

        String requestId() {
            return parts().stream().filter(part -> part.name().equals("requestId")).findFirst().orElseThrow().text();
        }
    }

    @FunctionalInterface
    private interface Reply {
        void send(HttpExchange exchange, Received request) throws Exception;
    }

    @FunctionalInterface
    private interface BodyTransform {
        String apply(String body);
    }
}
