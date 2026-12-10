package com.wjx871.population.faceauth;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.io.StringReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.StandardEnvironment;

/** Offline guard tests: JDBC settings are parsed, but only an in-memory H2 pool is opened. */
class FaceR08IsolationGuardTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String SCHEMA = IsolatedMySqlBusinessHarnessMain.R08_SCHEMA;
    private static final String UUID = "da6700e2-f388-11f1-8000-080058000005";
    private static final String DATADIR = "D:\\tmp\\yixun-d2-mysql84\\data\\";
    private static final String OPTIONS = "createDatabaseIfNotExist=false&connectionTimeZone=UTC"
            + "&forceConnectionTimeZoneToSession=true";

    @Test
    void requiresExplicitOptInAndExactDedicatedSchemaBeforeDriver() {
        var permitted = database(13328, SCHEMA);
        assertSame(permitted, IsolatedMySqlBusinessHarnessMain.requireR08Database(true, permitted));
        assertThrows(IllegalStateException.class, () -> IsolatedMySqlBusinessHarnessMain.requireR08Database(false, permitted));
        for (String schema : List.of("face_d2_app", "FACE_D2_APP_R08", SCHEMA + "_other")) {
            assertThrows(IllegalStateException.class,
                    () -> IsolatedMySqlBusinessHarnessMain.requireR08Database(true, database(13328, schema)));
        }
        for (int protectedPort : List.of(3306, 13308)) {
            assertThrows(IllegalStateException.class,
                    () -> IsolatedMySqlBusinessHarnessMain.requireR08Database(true, database(protectedPort, SCHEMA)));
        }
    }

    @Test
    void pairedConfigurationRequiresExplicitSharedKeysAndIndependentNodeProofs() throws Exception {
        var a = bootstrap(SCHEMA).put("nodeId", "r08-a");
        var b = a.deepCopy().put("nodeId", "r08-b")
                .put("proofKey", IsolatedBusinessHarnessMain.randomSecret(32, true));
        var parsedA = read(a);
        var parsedB = read(b);
        IsolatedMySqlBusinessHarnessMain.verifyR08Pair(parsedA, parsedB);
        assertEquals(IsolatedMySqlBusinessHarnessMain.configDigest(parsedA),
                IsolatedMySqlBusinessHarnessMain.configDigest(parsedB));

        for (String field : List.of("nodeId", "jwtSecret", "templateKeyVersion", "templateMasterKey",
                "templatePreviousKeys", "rateLimitKey", "consentVersion")) {
            var missing = b.deepCopy();
            missing.remove(field);
            assertThrows(IllegalArgumentException.class, () -> read(missing), field);
        }
        for (var mismatched : List.of(
                b.deepCopy().put("jwtSecret", IsolatedBusinessHarnessMain.randomSecret(48, false)),
                b.deepCopy().put("templateKeyVersion", "other-key-version"),
                b.deepCopy().put("templateMasterKey", IsolatedBusinessHarnessMain.randomSecret(32, false)),
                b.deepCopy().put("templatePreviousKeys", "old=" + IsolatedBusinessHarnessMain.randomSecret(32, false)),
                b.deepCopy().put("rateLimitKey", IsolatedBusinessHarnessMain.randomSecret(32, false)),
                b.deepCopy().put("consentVersion", "other-consent"),
                b.deepCopy().put("expectedServerUuid", "aa6700e2-f388-11f1-8000-080058000005"),
                b.deepCopy().put("nodeId", a.path("nodeId").asText()),
                b.deepCopy().put("proofKey", a.path("proofKey").asText()))) {
            var config = read(mismatched);
            assertThrows(IllegalStateException.class, () -> IsolatedMySqlBusinessHarnessMain.verifyR08Pair(parsedA, config));
        }
        var samePortA = read(a.deepCopy().put("businessPort", 20881));
        var samePortB = read(b.deepCopy().put("businessPort", 20881));
        assertThrows(IllegalStateException.class,
                () -> IsolatedMySqlBusinessHarnessMain.verifyR08Pair(samePortA, samePortB));
    }

    @Test
    void pinsNodeIdBeforeTraceInitializationAndPreservesHistoricalD2Digest() throws Exception {
        var d2 = bootstrap("face_d2_app");
        var legacy = read(d2);
        String digest = "a4a593fe85c13c717db149fd5b4a46c0a4c6cd363dcb535f3378619f072b3c02";
        assertFalse(IsolatedMySqlBusinessHarnessMain.settings(legacy).containsKey("population.instance-id"));
        assertEquals(digest, IsolatedMySqlBusinessHarnessMain.configDigest(legacy));
        var withId = read(d2.deepCopy().put("nodeId", "_node-1.example"));
        assertEquals("_node-1.example", IsolatedMySqlBusinessHarnessMain.settings(withId).get("population.instance-id"));
        assertEquals(digest, IsolatedMySqlBusinessHarnessMain.configDigest(withId));
        for (String invalid : List.of("", "node/id", "node:id", "not a node", "a".repeat(65))) {
            assertThrows(IllegalArgumentException.class, () -> read(d2.deepCopy().put("nodeId", invalid)));
        }
        runIdentityProbe("bound", null, null);
        runIdentityProbe("bound", "_node-1.example", "_node-1.example");
        runIdentityProbe("external-conflict", "competing-jvm", null);
        runIdentityProbe("external-conflict", "_node-1.example", "competing-environment");
        runIdentityProbe("late-conflict", null, null);
    }

    @Test
    void readonlyStdinExposesOnlyPoolMetricsAfterBindingAndRetainsSpills(@TempDir Path run) throws Exception {
        var settings = new HikariConfig();
        settings.setJdbcUrl("jdbc:h2:mem:r08_pool_guard");
        settings.setMaximumPoolSize(12);
        settings.setMinimumIdle(0);
        try (var control = R07aBusinessHarnessControl.fromRunDirectory(run.toString(), run);
                var source = new HikariDataSource(settings); var connection = source.getConnection();
                var bytes = new ByteArrayOutputStream();
                var output = new PrintStream(bytes, false, StandardCharsets.UTF_8)) {
            try (var input = new BufferedReader(new StringReader("{\"op\":\"pool\"}\n"))) {
                control.serveReadOnly(input, output);
            }
            try (var input = new BufferedReader(new StringReader("""
                    {"op":"pool"}
                    {"op":"pool","jdbcUrl":"must-not-echo"}
                    {"op":"pool","op":"spills"}
                    {"op":"pool"} {}
                    {"op":"failNext","fault":"SERVICE_NOT_READY"}
                    {"op":"spills"}
                    """))) {
                control.serveReadOnly(input, output, source);
            }
            var lines = bytes.toString(StandardCharsets.UTF_8).lines().toList();
            assertEquals(7, lines.size());
            assertFalse(lines.stream().anyMatch(line -> line.contains("jdbc:") || line.contains("must-not-echo")));
            assertEquals("UNKNOWN_CONTROL", JSON.readTree(lines.get(0)).path("code").textValue());
            JsonNode pool = JSON.readTree(lines.get(1));
            var fields = new HashSet<String>();
            pool.fieldNames().forEachRemaining(fields::add);
            assertEquals(Set.of("status", "ok", "active", "idle", "pending", "total", "max"), fields);
            assertEquals("R07A_CONTROL", pool.path("status").textValue());
            assertTrue(pool.path("ok").booleanValue());
            assertEquals(1, pool.path("active").intValue());
            assertEquals(0, pool.path("pending").intValue());
            assertEquals(12, pool.path("max").intValue());
            assertTrue(pool.path("total").intValue() >= 1);
            assertTrue(pool.path("idle").isIntegralNumber());
            for (int i = 2; i <= 4; i++) {
                assertEquals("CONTROL_REJECTED", JSON.readTree(lines.get(i)).path("code").textValue());
            }
            assertEquals("UNKNOWN_CONTROL", JSON.readTree(lines.get(5)).path("code").textValue());
            assertEquals(0, JSON.readTree(lines.get(6)).path("creates").intValue());
            assertFalse(connection.isClosed());
        }
    }

    private static String url(int port, String schema) {
        return "jdbc:mysql://127.0.0.1:" + port + "/" + schema + "?" + OPTIONS;
    }

    private static FaceP1MySql84TestDb.D2Settings database(int port, String schema) {
        return new FaceP1MySql84TestDb.D2Settings(url(port, schema), "face_d2_r08", "offline-r08-fixture",
                schema, UUID, DATADIR);
    }

    private static ObjectNode bootstrap(String schema) {
        return JSON.createObjectNode().put("dbUrl", url(13328, schema))
                .put("dbUsername", "face_d2_r08").put("dbPassword", "offline-r08-fixture")
                .put("expectedSchema", schema).put("expectedServerUuid", UUID).put("expectedDatadir", DATADIR)
                .put("inferenceBaseUrl", "http://127.0.0.1:18870").put("inferenceToken", "offline-inference-fixture")
                .put("modelBundleVersion", "r02-bundle-v1").put("preprocessVersion", "r02-bgr112-sface-minifas80-v1")
                .put("policyVersion", "r02-policy-v1").put("proofKey", IsolatedBusinessHarnessMain.randomSecret(32, true))
                .put("hikariMaxPoolSize", 12).put("consentVersion", "face-consent-v0.2")
                .put("templateKeyVersion", "r08-fixture").put("templateMasterKey", IsolatedBusinessHarnessMain.randomSecret(32, false))
                .put("templatePreviousKeys", "").put("rateLimitKey", IsolatedBusinessHarnessMain.randomSecret(32, false))
                .put("jwtSecret", IsolatedBusinessHarnessMain.randomSecret(48, false));
    }

    private static IsolatedMySqlBusinessHarnessMain.Config read(ObjectNode bootstrap) throws Exception {
        return IsolatedMySqlBusinessHarnessMain.readConfig(
                new ByteArrayInputStream((bootstrap.toString() + "\n").getBytes(StandardCharsets.UTF_8)));
    }

    private static void runIdentityProbe(String mode, String systemId, String environmentId) throws Exception {
        String executable = System.getProperty("os.name").startsWith("Windows") ? "java.exe" : "java";
        var java = Path.of(System.getProperty("java.home"), "bin", executable);
        String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
        var builder = new ProcessBuilder(java.toString(), "-cp", classpath, EarlyIdentityProbe.class.getName(), mode)
                .redirectErrorStream(true);
        if (systemId != null) builder.command().add(1, "-Ds2.instanceId=" + systemId);
        for (String inherited : List.of("JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS", "INSTANCE_ID")) {
            builder.environment().remove(inherited);
        }
        if (environmentId != null) builder.environment().put("INSTANCE_ID", environmentId);
        var child = builder.start();
        try {
            assertTrue(child.waitFor(20, TimeUnit.SECONDS), "offline identity probe did not exit");
            var reply = new String(child.getInputStream().readAllBytes(), StandardCharsets.UTF_8).strip();
            assertEquals(0, child.exitValue(), "offline identity probe rejected expected mode");
            assertEquals("R08_IDENTITY_OK", reply);
        } finally {
            if (child.isAlive()) {
                child.destroyForcibly();
                assertTrue(child.waitFor(5, TimeUnit.SECONDS), "offline identity probe did not terminate");
            }
        }
    }

    /** Use a fresh JVM because S2TraceContext permanently captures its initial identity. */
    public static final class EarlyIdentityProbe {
        public static void main(String[] args) throws Exception {
            String nodeId = "_node-1.example";
            var config = read(bootstrap("face_d2_app").put("nodeId", nodeId));
            var environment = new StandardEnvironment();
            environment.getPropertySources().addFirst(new MapPropertySource("r08-test",
                    IsolatedMySqlBusinessHarnessMain.settings(config)));
            switch (args[0]) {
                case "bound" -> {
                    IsolatedMySqlBusinessHarnessMain.configureNodeId(nodeId);
                    IsolatedMySqlBusinessHarnessMain.verifyNodeId(nodeId, environment);
                    if (!nodeId.equals(System.getProperty("s2.instanceId"))) throw new AssertionError("node identity not pinned");
                    environment.getPropertySources().remove("r08-test");
                    rejects(() -> IsolatedMySqlBusinessHarnessMain.verifyNodeId(nodeId, environment));
                }
                case "external-conflict" -> rejects(() -> IsolatedMySqlBusinessHarnessMain.configureNodeId(nodeId));
                case "late-conflict" -> {
                    com.wjx871.population.s2.trace.S2TraceContext.instanceId();
                    IsolatedMySqlBusinessHarnessMain.configureNodeId(nodeId);
                    rejects(() -> IsolatedMySqlBusinessHarnessMain.verifyNodeId(nodeId, environment));
                }
                default -> throw new AssertionError("unexpected identity probe mode");
            }
            System.out.println("R08_IDENTITY_OK");
        }

        private static void rejects(Runnable check) {
            try {
                check.run();
            } catch (IllegalStateException expected) {
                return;
            }
            throw new AssertionError("identity guard unexpectedly passed");
        }
    }
}
