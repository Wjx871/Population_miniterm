package com.wjx871.population.faceauth.ingress;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.wjx871.population.common.PaginationParameterInterceptor;
import com.wjx871.population.common.WebMvcConfiguration;
import com.wjx871.population.faceauth.FaceAuthException;
import com.wjx871.population.faceauth.FaceAuthExceptionHandler;
import com.wjx871.population.faceauth.FaceCapturePolicy;
import com.wjx871.population.faceauth.FaceErrorCode;
import jakarta.servlet.http.HttpServletRequest;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardWatchEventKinds;
import java.time.Duration;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.autoconfigure.ImportAutoConfiguration;
import org.springframework.boot.autoconfigure.http.HttpMessageConvertersAutoConfiguration;
import org.springframework.boot.autoconfigure.jackson.JacksonAutoConfiguration;
import org.springframework.boot.autoconfigure.web.servlet.DispatcherServletAutoConfiguration;
import org.springframework.boot.autoconfigure.web.servlet.MultipartAutoConfiguration;
import org.springframework.boot.autoconfigure.web.servlet.ServletWebServerFactoryAutoConfiguration;
import org.springframework.boot.autoconfigure.web.servlet.WebMvcAutoConfiguration;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.test.context.TestComponent;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpHeaders;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;

/** Real HTTP bytes through Tomcat, DispatcherServlet, and the existing pagination interceptor. */
class FaceMultipartServletTest {
    private static final String LOGIN = "/api/auth/face/login";
    private static final String ENROLL = "/api/me/face/enroll";
    private static final String UPDATE = "/api/me/face/template/update";
    private static final String BOUNDARY = "----SyntheticBrowserBoundary";
    private static final String MEDIA_TYPE = "multipart/form-data; boundary=\"" + BOUNDARY + "\"";
    private static final FaceCapturePolicy POLICY = new FaceCapturePolicy(6, 500, 8);
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofSeconds(5)).build();
    private static final FormPart CHALLENGE = text("challengeId", "synthetic-challenge");
    private static final FormPart USERNAME = text("username", "synthetic-user");
    private static final FormPart FRAME = frame(0, 4);
    private static ServletWebServerApplicationContext context;
    private static String server;

    @TempDir
    static Path spillLocation;

    @BeforeAll
    static void start() {
        context = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ServletFixture.class)
                .web(WebApplicationType.SERVLET)
                .run("--spring.config.name=isolated-face-ingress-test",
                        "--server.port=0", "--server.address=127.0.0.1", "--server.servlet.context-path=/test",
                        "--spring.servlet.multipart.file-size-threshold=0B",
                        "--spring.servlet.multipart.location=" + spillLocation);
        server = "http://127.0.0.1:" + context.getWebServer().getPort() + "/test";
    }

    @AfterAll
    static void stop() {
        if (context != null) {
            context.close();
        }
    }

    @Test
    void streamsAllThreeExactRoutesInWireOrderWithoutNativeSpooling() throws Exception {
        try (var files = spillLocation.getFileSystem().newWatchService()) {
            spillLocation.register(files, StandardWatchEventKinds.ENTRY_CREATE);
            for (String path : List.of(ENROLL, UPDATE, LOGIN, "/api/auth/face/%6cogin")) {
                boolean login = path.startsWith("/api/auth/");
                var body = login ? body(frame(7, 4), USERNAME, frame(3, 4), CHALLENGE, frame(1, 4))
                        : body(frame(7, 4), CHALLENGE, frame(3, 4), frame(1, 4));
                var response = post(path, MEDIA_TYPE, body, login);
                assertThat(response.statusCode()).isEqualTo(200);
                assertThat(JSON.readTree(response.body()).path("wireOrder").toString()).isEqualTo("[7,3,1]");
            }
            assertThat(files.poll()).isNull();
        }
    }

    @Test
    void rejectsAmbiguousOrMalformedFormDataWithoutNativeSpooling() throws Exception {
        byte[] valid = body(CHALLENGE, FRAME, FRAME, FRAME);
        var cases = List.of(
                body(CHALLENGE, CHALLENGE, FRAME, FRAME, FRAME),
                body(CHALLENGE, USERNAME, FRAME, FRAME, FRAME),
                body(CHALLENGE, FRAME, FRAME),
                body(CHALLENGE, FRAME, FRAME, FRAME, text("frames[]", "x")),
                body(CHALLENGE, text("frames", "x"), FRAME, FRAME, FRAME),
                body(new FormPart("form-data; name=\"challengeId\"; filename=\"f\"", null, new byte[] {1}),
                        FRAME, FRAME, FRAME),
                body(new FormPart("form-data; name=\"challengeId\"; name=\"username\"", null, new byte[] {1}),
                        FRAME, FRAME, FRAME),
                body(CHALLENGE, FRAME, FRAME, new FormPart(FRAME.disposition(), "image/png", FRAME.bytes())),
                body(CHALLENGE, FRAME, FRAME, new FormPart(FRAME.disposition(), "image/jpeg", new byte[] {1, 2, 3})),
                body(CHALLENGE, FRAME, FRAME, new FormPart(FRAME.disposition(), "multipart/mixed; boundary=nested", FRAME.bytes())),
                Arrays.copyOf(valid, valid.length - 3),
                Arrays.copyOf(valid, valid.length + 1));
        try (var files = spillLocation.getFileSystem().newWatchService()) {
            spillLocation.register(files, StandardWatchEventKinds.ENTRY_CREATE);
            for (byte[] candidate : cases) {
                assertError(post(ENROLL, MEDIA_TYPE, candidate, true), 400, "INVALID_REQUEST");
            }
            assertError(post(LOGIN, MEDIA_TYPE, valid, false), 400, "INVALID_REQUEST");
            assertError(post(LOGIN, MEDIA_TYPE, body(CHALLENGE, text("username", "  "), FRAME, FRAME, FRAME), false),
                    400, "INVALID_REQUEST");
            assertError(post(ENROLL, "multipart/form-data", valid, false), 400, "INVALID_REQUEST");
            assertError(post(ENROLL, MEDIA_TYPE + "; boundary=duplicate", valid, false), 400, "INVALID_REQUEST");
            assertError(post(ENROLL + "?challengeId=other", MEDIA_TYPE, valid, false), 400, "INVALID_REQUEST");
            assertThat(files.poll()).isNull();
        }
    }

    @Test
    void capsActualChunkedBytesFrameSizeAndFrameCount() throws Exception {
        assertError(post(ENROLL, MEDIA_TYPE, new byte[POLICY.maxRequestBytes() + 1], true),
                413, "PAYLOAD_TOO_LARGE");
        assertError(post(ENROLL, MEDIA_TYPE, body(CHALLENGE, FRAME, FRAME, frame(1, POLICY.maxFrameBytes() + 1)), false),
                413, "PAYLOAD_TOO_LARGE");
        assertError(post(ENROLL, MEDIA_TYPE,
                body(CHALLENGE, FRAME, FRAME, FRAME, FRAME, FRAME, FRAME, FRAME, FRAME, FRAME), false),
                413, "PAYLOAD_TOO_LARGE");
        assertThat(post(ENROLL, MEDIA_TYPE,
                body(CHALLENGE, frame(1, POLICY.maxFrameBytes()), FRAME, FRAME, FRAME, FRAME, FRAME, FRAME, FRAME), false)
                .statusCode()).isEqualTo(200);
    }

    @Test
    void keepsLegacyMultipartResolverAndPaginationInPlaceForOtherRoutes() throws Exception {
        var part = new FormPart("form-data; name=\"file\"; filename=\"ordinary.bin\"",
                "application/octet-stream", new byte[] {1, 2, 3, 4});
        var response = post("/api/legacy-upload?page=2", MEDIA_TYPE, body(part), false);
        assertThat(response.statusCode()).isEqualTo(200);
        var json = JSON.readTree(response.body());
        assertThat(json.path("bytes").asLong()).isEqualTo(4);
        assertThat(json.path("page").asText()).isEqualTo("2");
        assertThat(json.path("openTempFiles").asLong()).isPositive();
    }

    @Test
    void returnsRetryAfterForLocalRateLimit() throws Exception {
        var response = post("/api/ingress-fixture/rate-limit", "application/json", new byte[0], false);
        var json = assertError(response, 429, "RATE_LIMITED");
        assertThat(response.headers().firstValue(HttpHeaders.RETRY_AFTER)).contains("9");
        assertThat(json.path("data").path("retryAfterSeconds").asLong()).isEqualTo(9);
    }

    private static JsonNode assertError(HttpResponse<String> response, int status, String code) throws IOException {
        assertThat(response.statusCode()).isEqualTo(status);
        var json = JSON.readTree(response.body());
        assertThat(json.path("code").isInt()).isTrue();
        assertThat(json.path("code").asInt()).isEqualTo(status);
        assertThat(json.path("data").path("errorCode").asText()).isEqualTo(code);
        assertThat(json.path("timestamp").asLong()).isPositive();
        return json;
    }

    private static HttpResponse<String> post(String path, String mediaType, byte[] body, boolean chunked)
            throws IOException, InterruptedException {
        var publisher = chunked ? HttpRequest.BodyPublishers.ofInputStream(() -> new ByteArrayInputStream(body))
                : HttpRequest.BodyPublishers.ofByteArray(body);
        return HTTP.send(HttpRequest.newBuilder(URI.create(server + path)).timeout(Duration.ofSeconds(15))
                .header(HttpHeaders.CONTENT_TYPE, mediaType).POST(publisher).build(), HttpResponse.BodyHandlers.ofString());
    }

    private static byte[] body(FormPart... parts) {
        var output = new ByteArrayOutputStream();
        for (FormPart part : parts) {
            output.writeBytes(bytes("--" + BOUNDARY + "\r\nContent-Disposition: " + part.disposition() + "\r\n"));
            if (part.contentType() != null) {
                output.writeBytes(bytes("Content-Type: " + part.contentType() + "\r\n"));
            }
            output.writeBytes(bytes("\r\n"));
            output.writeBytes(part.bytes());
            output.writeBytes(bytes("\r\n"));
        }
        output.writeBytes(bytes("--" + BOUNDARY + "--\r\n"));
        return output.toByteArray();
    }

    private static FormPart text(String name, String value) {
        return new FormPart("form-data; name=\"" + name + "\"", null, bytes(value));
    }

    private static FormPart frame(int marker, int size) {
        // Synthetic byte sequence with JPEG signature; this test only exercises the transport boundary.
        byte[] pixels = new byte[size];
        pixels[0] = (byte) 0xff;
        pixels[1] = (byte) 0xd8;
        pixels[2] = (byte) 0xff;
        pixels[3] = (byte) marker;
        return new FormPart("form-data; name=\"frames\"; filename=\"arbitrary.jpg\"", "image/jpeg", pixels);
    }

    private static byte[] bytes(String value) {
        return value.getBytes(StandardCharsets.UTF_8);
    }

    private record FormPart(String disposition, String contentType, byte[] bytes) {
    }

    @TestConfiguration(proxyBeanMethods = false)
    @ImportAutoConfiguration({ServletWebServerFactoryAutoConfiguration.class, DispatcherServletAutoConfiguration.class,
            MultipartAutoConfiguration.class, JacksonAutoConfiguration.class, HttpMessageConvertersAutoConfiguration.class,
            WebMvcAutoConfiguration.class})
    @Import({FaceMultipartValidator.class, FaceMultipartConfiguration.class, FaceMultipartFilter.class,
            FaceAuthExceptionHandler.class, WebMvcConfiguration.class, PaginationParameterInterceptor.class,
            FixtureController.class})
    static class ServletFixture {
    }

    @TestComponent
    @RestController
    static class FixtureController {
        private final FaceMultipartValidator validator;

        FixtureController(FaceMultipartValidator validator) {
            this.validator = validator;
        }

        @PostMapping({ENROLL, UPDATE})
        Map<String, List<Integer>> enroll(HttpServletRequest request) {
            return frames(request, false);
        }

        @PostMapping(LOGIN)
        Map<String, List<Integer>> login(HttpServletRequest request) {
            return frames(request, true);
        }

        @PostMapping("/api/legacy-upload")
        Map<String, Object> legacy(@RequestParam("file") MultipartFile file, HttpServletRequest request) throws IOException {
            try (var paths = Files.list(spillLocation)) {
                return Map.of("bytes", file.getSize(), "page", request.getParameter("page"), "openTempFiles", paths.count());
            }
        }

        @PostMapping("/api/ingress-fixture/rate-limit")
        void rateLimit() {
            throw new FaceAuthException(FaceErrorCode.RATE_LIMITED, 9);
        }

        private Map<String, List<Integer>> frames(HttpServletRequest request, boolean login) {
            var upload = validator.read(request, login, POLICY);
            return Map.of("wireOrder", upload.frames().stream().map(frame -> Byte.toUnsignedInt(frame[3])).toList());
        }
    }
}
