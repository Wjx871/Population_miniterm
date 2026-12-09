package com.wjx871.population.faceauth;

import static java.nio.file.StandardWatchEventKinds.ENTRY_CREATE;
import static java.nio.file.StandardWatchEventKinds.OVERFLOW;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.MultipartConfigElement;
import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.WatchService;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;
import java.util.stream.StreamSupport;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;

/** Optional stdin controls for the R07-A1 test subprocess. No HTTP endpoint or production beans. */
final class R07aBusinessHarnessControl implements AutoCloseable {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final Path runDirectory;
    private final Path multipartDirectory;
    private final WatchService watcher;
    private int servletCreates;

    static R07aBusinessHarnessControl fromEnvironment() throws IOException {
        String requested = System.getenv("R07A_HARNESS_RUN_DIR");
        if (requested == null) return null;
        Path directory = Path.of(requested);
        if (!directory.isAbsolute() || !directory.toRealPath().equals(Path.of("").toRealPath())) {
            throw new IllegalArgumentException("R07-A1 harness requires its disposable working directory");
        }
        return new R07aBusinessHarnessControl(directory.toRealPath());
    }

    private R07aBusinessHarnessControl(Path runDirectory) throws IOException {
        this.runDirectory = runDirectory;
        multipartDirectory = Files.createDirectory(runDirectory.resolve("servlet-spill"));
        watcher = multipartDirectory.getFileSystem().newWatchService();
        try {
            multipartDirectory.register(watcher, ENTRY_CREATE);
        } catch (IOException | RuntimeException ex) {
            watcher.close();
            throw ex;
        }
    }

    Map<String, Object> settings(Map<String, Object> base) {
        var pinned = new HashMap<>(base);
        pinned.put("spring.servlet.multipart.location", multipartDirectory.toString());
        pinned.put("spring.servlet.multipart.file-size-threshold", "0B");
        pinned.put("spring.servlet.multipart.max-file-size", "10MB");
        pinned.put("spring.servlet.multipart.max-request-size", "10MB");
        pinned.put("application.upload.dir", runDirectory.resolve("material-storage").toString());
        pinned.put("application.upload.max-size-mb", "10");
        pinned.put("population.ai.precheck.storage-dir", runDirectory.resolve("disabled-ai-stage").toString());
        pinned.put("export.dir", runDirectory.resolve("export-storage").toString());
        pinned.put("server.forward-headers-strategy", "NONE");
        return Map.copyOf(pinned);
    }

    void verifyServletConfig(ServletWebServerApplicationContext context) {
        var servlet = context.getBean(MultipartConfigElement.class);
        if (servlet.getFileSizeThreshold() != 0 || !multipartDirectory.equals(Path.of(servlet.getLocation()))) {
            throw new IllegalStateException("unexpected Servlet multipart test configuration");
        }
    }

    void serve(BufferedReader input, IsolatedBusinessHarnessMain.InferenceFixture inference, JdbcTemplate database)
            throws IOException {
        for (String line; (line = readCommand(input)) != null; ) {
            Map<String, ?> result;
            try {
                result = execute(JSON.readTree(line), inference, database);
            } catch (Exception invalid) {
                // Inputs, fixture identifiers and digests must never be echoed in command responses.
                result = Map.of("ok", false, "code", "CONTROL_REJECTED");
            }
            var envelope = new HashMap<String, Object>(result);
            envelope.put("status", "R07A_CONTROL");
            System.out.println(JSON.writeValueAsString(envelope));
            System.out.flush();
        }
    }

    private static String readCommand(BufferedReader input) throws IOException {
        var line = new StringBuilder();
        for (int ch; (ch = input.read()) != -1; ) {
            if (ch == '\n') return line.toString();
            if (line.length() == 1024) throw new IOException("oversized control message");
            line.append((char) ch);
        }
        return null;
    }

    private Map<String, ?> execute(JsonNode command, IsolatedBusinessHarnessMain.InferenceFixture inference,
            JdbcTemplate database) {
        return switch (command.path("op").asText()) {
            case "observe" -> Map.of("ok", matches(command, inference.takeOrderedObservation()));
            case "quiet" -> Map.of("ok", inference.takeOrderedObservation() == null && inference.invalidRequests() == 0);
            case "failNext" -> {
                inference.failNext(IsolatedBusinessHarnessMain.Fault.valueOf(command.path("fault").asText()));
                yield Map.of("ok", true);
            }
            case "clearExpectedFault" -> Map.of("ok", inference.clearStillPendingFault(
                    IsolatedBusinessHarnessMain.Fault.valueOf(command.path("fault").asText())));
            case "expireLogin" -> Map.of("ok", expireLogin(command.path("id").asText(), database));
            case "spills" -> Map.of("ok", true, "creates", readSpills());
            default -> Map.of("ok", false, "code", "UNKNOWN_CONTROL");
        };
    }

    private static boolean matches(JsonNode command, IsolatedBusinessHarnessMain.OrderedObservation observed) {
        var digests = command.path("digests");
        if (observed == null || !digests.isArray()) return false;
        var expected = StreamSupport.stream(digests.spliterator(), false).map(JsonNode::asText).toList();
        var request = observed.request();
        return expected.stream().distinct().count() == request.frameCount()
                && request.purpose().equals(command.path("purpose").asText())
                && request.expectedAction().equals(command.path("action").asText())
                && request.identity().name().equals(command.path("identity").asText())
                && observed.frameDigests().equals(expected);
    }

    private static boolean expireLogin(String challengeId, JdbcTemplate database) {
        if (!IsolatedBusinessHarnessMain.PROOF_VALUE.matcher(challengeId).matches()) return false;
        byte[] bytes = challengeId.getBytes(StandardCharsets.US_ASCII);
        byte[] hash = sha256(bytes, 0, bytes.length);
        try {
            // Preserve the table's positive lifetime and use the real H2 expiration branch, not a stubbed reply.
            LocalDateTime past = LocalDateTime.now(ZoneOffset.UTC).minusMinutes(1);
            return database.update("""
                    UPDATE face_challenge SET issued_at=?, expires_at=?
                    WHERE challenge_id_hash=? AND purpose='LOGIN' AND status='ISSUED'
                    """, past.minusMinutes(2), past, hash) == 1;
        } finally {
            Arrays.fill(bytes, (byte) 0);
            Arrays.fill(hash, (byte) 0);
        }
    }

    private int readSpills() {
        for (var key = watcher.poll(); key != null; key = watcher.poll()) {
            for (var event : key.pollEvents()) {
                if (event.kind() == OVERFLOW) throw new IllegalStateException("Servlet spill observation overflow");
                if (event.kind() == ENTRY_CREATE) servletCreates += event.count();
            }
            if (!key.reset()) throw new IllegalStateException("Servlet spill observation unavailable");
        }
        return servletCreates;
    }

    static byte[] sha256(byte[] bytes, int offset, int length) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            digest.update(bytes, offset, length);
            return digest.digest();
        } catch (NoSuchAlgorithmException unavailable) {
            throw new IllegalStateException("SHA-256 unavailable");
        }
    }

    @Override public void close() throws IOException {
        watcher.close();
    }
}
