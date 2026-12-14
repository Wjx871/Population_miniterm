package com.wjx871.population.faceauth.inference;

import com.wjx871.population.faceauth.FaceAuthException;
import com.wjx871.population.faceauth.FaceErrorCode;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

@Component
public final class HttpFaceInferenceClient implements FaceInferenceClient {
    private static final String ANALYZE_PATH = "/internal/v1/face/analyze";
    private static final Pattern IDENTIFIER = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._:-]{0,63}");
    private static final Pattern TOKEN = Pattern.compile("[!-~]{1,512}");
    private static final Pattern TIMEOUT = Pattern.compile("[0-9]{1,5}");
    private static final Set<String> PURPOSES = Set.of("ENROLL", "UPDATE", "LOGIN");
    private static final Set<String> ACTIONS = Set.of("TURN_LEFT", "TURN_RIGHT");
    private static final int MAX_FRAME_BYTES = 204800;
    private static final int MAX_REQUEST_BYTES = 3145728;

    private final URI endpoint;
    private final HttpClient http;
    private final String token;
    private final Duration readTimeout;
    private final String modelBundleVersion;
    private final String preprocessVersion;
    private final String policyVersion;

    public HttpFaceInferenceClient(
            @Value("${face.auth.inference.base-url:}") String baseUrl,
            @Value("${face.auth.inference.token:}") String token,
            @Value("${face.auth.inference.connect-timeout-ms:1500}") String connectTimeoutMs,
            @Value("${face.auth.inference.read-timeout-ms:8000}") String readTimeoutMs,
            @Value("${face.auth.model-bundle-version:}") String modelBundleVersion,
            @Value("${face.auth.preprocess-version:}") String preprocessVersion,
            @Value("${face.auth.policy-version:}") String policyVersion) {
        this.endpoint = analyzeEndpoint(baseUrl);
        this.token = matches(TOKEN, token) ? token : null;
        Duration connectTimeout = timeout(connectTimeoutMs);
        this.readTimeout = timeout(readTimeoutMs);
        this.modelBundleVersion = modelBundleVersion;
        this.preprocessVersion = preprocessVersion;
        this.policyVersion = policyVersion;
        // Missing or malformed settings disable only the face path. Keep the password login independent.
        this.http = endpoint != null && this.token != null && connectTimeout != null && readTimeout != null
                && matches(IDENTIFIER, modelBundleVersion) && matches(IDENTIFIER, preprocessVersion)
                && matches(IDENTIFIER, policyVersion) && noTransportRetriesConfigured()
                ? HttpClient.newBuilder().connectTimeout(connectTimeout).followRedirects(HttpClient.Redirect.NEVER)
                        .proxy(ProxySelector.of(null)).version(HttpClient.Version.HTTP_1_1).build()
                : null;
    }

    @Override
    public boolean isConfigured() {
        return http != null;
    }

    @Override
    public boolean isReady() {
        if (!isConfigured()) return false;
        // A listening SSH socket alone does not establish that its remote target is ready.
        long budget = Math.min(readTimeout.toNanos(), TimeUnit.SECONDS.toNanos(2));
        long deadline = System.nanoTime() + budget;
        BoundedInferenceResponse body = new BoundedInferenceResponse();
        CompletableFuture<HttpResponse<BoundedInferenceResponse>> exchange = null;
        try {
            HttpRequest probe = HttpRequest.newBuilder(endpoint.resolve("/internal/v1/ready"))
                    .timeout(Duration.ofNanos(budget))
                    .header("X-Face-Internal-Token", token).GET().build();
            exchange = http.sendAsync(probe, body::handle);
            var response = exchange.get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS);
            return response.statusCode() == 200 && System.nanoTime() - deadline < 0
                    && InferenceResponseParser.ready(body.bytes(), body.size());
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            return false;
        } catch (IOException | ExecutionException | TimeoutException | RuntimeException ex) {
            return false;
        } finally {
            if (exchange != null && !exchange.isDone()) exchange.cancel(true);
            body.close();
        }
    }

    @Override
    public FaceInferenceResult analyze(String purpose, String expectedAction, List<byte[]> frames) {
        if (!isConfigured()) {
            throw unavailable();
        }
        if (purpose == null || !PURPOSES.contains(purpose) || expectedAction == null || !ACTIONS.contains(expectedAction)
                || frames == null || frames.size() < 3) {
            throw invalid();
        }
        int frameCount = frames.size();
        if (frameCount > 8) {
            throw tooLarge();
        }
        String requestId = UUID.randomUUID().toString();
        String boundary = "face-" + UUID.randomUUID();
        HttpRequest.BodyPublisher payload = multipart(boundary, requestId, purpose, expectedAction, frames);
        HttpRequest request = HttpRequest.newBuilder(endpoint)
                .timeout(readTimeout)
                .header("X-Face-Internal-Token", token)
                .header("Content-Type", "multipart/form-data; boundary=" + boundary)
                .POST(payload)
                .build();

        BoundedInferenceResponse responseBody = new BoundedInferenceResponse();
        CompletableFuture<HttpResponse<BoundedInferenceResponse>> exchange = null;
        long deadline = System.nanoTime() + readTimeout.toNanos();
        try {
            exchange = http.sendAsync(request, responseBody::handle);
            // JDK 17's request timeout can end when headers arrive. Wait on body completion too.
            HttpResponse<BoundedInferenceResponse> response = exchange.get(deadline - System.nanoTime(),
                    TimeUnit.NANOSECONDS);
            if (System.nanoTime() - deadline >= 0) {
                throw unavailable();
            }
            return InferenceResponseParser.parse(response.statusCode(), response.body().bytes(),
                    response.body().size(), requestId, frameCount, modelBundleVersion, preprocessVersion, policyVersion);
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw unavailable();
        } catch (IOException | ExecutionException | TimeoutException | CancellationException | IllegalArgumentException ex) {
            // Neither the transport exception nor the invalid provider response is retained or rendered.
            throw unavailable();
        } finally {
            if (exchange != null && !exchange.isDone()) {
                exchange.cancel(true);
            }
            responseBody.close();
        }
    }

    private HttpRequest.BodyPublisher multipart(String boundary, String requestId, String purpose, String action,
                                                List<byte[]> frames) {
        List<byte[]> parts = new ArrayList<>();
        parts.add(textPart(boundary, "requestId", requestId));
        parts.add(textPart(boundary, "purpose", purpose));
        parts.add(textPart(boundary, "expectedAction", action));
        parts.add(textPart(boundary, "policyVersion", policyVersion));
        parts.add(textPart(boundary, "modelBundleVersion", modelBundleVersion));
        parts.add(textPart(boundary, "preprocessVersion", preprocessVersion));
        byte[] frameHeader = ascii("--" + boundary + "\r\n"
                + "Content-Disposition: form-data; name=\"frames\"; filename=\"frame.jpg\"\r\n"
                + "Content-Type: image/jpeg\r\n\r\n");
        byte[] lineEnd = ascii("\r\n");
        for (byte[] frame : frames) {
            if (frame == null || frame.length < 3) {
                throw invalid();
            }
            if (frame.length > MAX_FRAME_BYTES) {
                throw tooLarge();
            }
            if (frame[0] != (byte) 0xff || frame[1] != (byte) 0xd8 || frame[2] != (byte) 0xff) {
                throw invalid();
            }
            // The authenticated inference service performs the bounded JPEG header check and decoding.
            parts.add(frameHeader);
            parts.add(frame);
            parts.add(lineEnd);
        }
        parts.add(ascii("--" + boundary + "--\r\n"));
        int size = parts.stream().mapToInt(part -> part.length).sum();
        if (size > MAX_REQUEST_BYTES) {
            throw tooLarge();
        }
        return new OneShotUpload(HttpRequest.BodyPublishers.ofByteArrays(parts), size);
    }

    private static byte[] textPart(String boundary, String name, String value) {
        return ascii("--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + name
                + "\"\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n" + value + "\r\n");
    }

    private static byte[] ascii(String value) {
        return value.getBytes(StandardCharsets.US_ASCII);
    }

    private static URI analyzeEndpoint(String baseUrl) {
        if (baseUrl == null || baseUrl.isEmpty()) {
            return null;
        }
        try {
            URI base = URI.create(baseUrl);
            int port = base.getPort();
            if (!("http".equalsIgnoreCase(base.getScheme()) || "https".equalsIgnoreCase(base.getScheme()))
                    || base.getHost() == null || base.getRawUserInfo() != null || base.getRawQuery() != null
                    || base.getRawFragment() != null || port == 0 || port > 65535
                    || !base.getRawAuthority().equals(base.getHost() + (port == -1 ? "" : ":" + port))
                    || !(base.getRawPath().isEmpty() || "/".equals(base.getRawPath()))) {
                return null;
            }
            return base.resolve(ANALYZE_PATH);
        } catch (IllegalArgumentException ex) {
            return null;
        }
    }

    private static Duration timeout(String value) {
        if (!matches(TIMEOUT, value)) {
            return null;
        }
        int ms = Integer.parseInt(value);
        return ms > 0 && ms <= 30000 ? Duration.ofMillis(ms) : null;
    }

    private static boolean noTransportRetriesConfigured() {
        // OpenJDK reads these at HttpClient transport initialization, not on each request.
        // The isolated JVM must set disableRetryConnect at startup; leave JVM settings untouched here.
        String allMethods = System.getProperty("jdk.httpclient.enableAllMethodRetry");
        return Boolean.getBoolean("jdk.httpclient.disableRetryConnect")
                && (allMethods == null || !(allMethods.isEmpty() || Boolean.parseBoolean(allMethods)));
    }

    private static boolean matches(Pattern pattern, String value) {
        return value != null && pattern.matcher(value).matches();
    }

    private static FaceAuthException invalid() {
        return new FaceAuthException(FaceErrorCode.INVALID_REQUEST);
    }

    private static FaceAuthException tooLarge() {
        return new FaceAuthException(FaceErrorCode.PAYLOAD_TOO_LARGE);
    }

    static FaceAuthException unavailable() {
        return new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
    }

    /** Prevent replay of frames even if the JVM has enabled retries for all methods. */
    private static final class OneShotUpload implements HttpRequest.BodyPublisher {
        private final HttpRequest.BodyPublisher payload;
        private final long length;
        private final AtomicBoolean subscribed = new AtomicBoolean();

        private OneShotUpload(HttpRequest.BodyPublisher payload, long length) {
            this.payload = payload;
            this.length = length;
        }

        @Override
        public long contentLength() {
            return length;
        }

        @Override
        public void subscribe(Flow.Subscriber<? super ByteBuffer> subscriber) {
            if (subscribed.compareAndSet(false, true)) {
                payload.subscribe(subscriber);
            } else {
                subscriber.onSubscribe(new Flow.Subscription() {
                    @Override
                    public void request(long size) {
                        // No bytes are delivered on a second subscription.
                    }

                    @Override
                    public void cancel() {
                    }
                });
                subscriber.onError(unavailable());
            }
        }
    }
}
