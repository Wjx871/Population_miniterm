package com.wjx871.population.faceauth;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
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
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.AnnotatedElementContext;
import org.junit.jupiter.api.extension.ExtensionContext;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.api.io.TempDirFactory;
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
                b.deepCopy().put("hikariMaxPoolSize", 13),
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
    void sharedDigestBindsResolvedSettingsWithoutBindingIndependentNodeCoordinates() throws Exception {
        var a = bootstrap(SCHEMA).put("nodeId", "r08-a").put("businessPort", 20881);
        var b = a.deepCopy().put("nodeId", "r08-b").put("businessPort", 20882)
                .put("proofKey", IsolatedBusinessHarnessMain.randomSecret(32, true));
        var settings = IsolatedMySqlBusinessHarnessMain.settings(read(a));
        String expected = sharedDigest(settings, Map.of());
        assertTrue(expected.matches("[a-f0-9]{64}"));
        assertEquals(expected, sharedDigest(IsolatedMySqlBusinessHarnessMain.settings(read(b)), Map.of()));
        var replacements = Map.ofEntries(
                Map.entry("face.auth.consent-version", "r08-consent-changed"),
                Map.entry("face.auth.template-key.version", "r08-key-changed"),
                Map.entry("security.jwt.secret", IsolatedBusinessHarnessMain.randomSecret(48, false)),
                Map.entry("face.auth.template-key.material", IsolatedBusinessHarnessMain.randomSecret(32, false)),
                Map.entry("face.auth.template-key.previous", "old=" + IsolatedBusinessHarnessMain.randomSecret(32, false)),
                Map.entry("face.auth.rate-limit.key", IsolatedBusinessHarnessMain.randomSecret(32, false)),
                Map.entry("face.auth.inference.token", "offline-different-token"),
                Map.entry("face.auth.inference.base-url", "http://127.0.0.1:18871"),
                Map.entry("spring.datasource.hikari.maximum-pool-size", "13"),
                Map.entry("population.redis.enabled", "true"),
                Map.entry("population.datasource.replica.enabled", "true"),
                Map.entry("face.auth.model-bundle-version", "r08-model-changed"),
                Map.entry("face.auth.preprocess-version", "r08-preprocess-changed"),
                Map.entry("face.auth.policy-version", "r08-policy-changed"),
                Map.entry("security.jwt.revocation.mode", "LOCAL_H2_TEST"));
        replacements.forEach((key, value) -> assertNotEquals(expected, sharedDigest(settings, Map.of(key, value)), key));
        var missing = new LinkedHashMap<>(settings);
        missing.remove("face.auth.template-key.previous");
        assertThrows(IllegalStateException.class, () -> sharedDigest(missing, Map.of()));
    }

    @Test
    void stageAAbnormalMarkerBlocksRerunAndCleanupUntilAllFourChecksPass(
            @TempDir(factory = StageAFixture.class) Path directory) throws Exception {
        var journal = FaceR08StageARecovery.openFixture(directory);
        assertNull(journal.state());
        String run = "a".repeat(32);
        journal.begin(run, "R08_" + run, 100000000L);
        var concurrent = FaceR08StageARecovery.openFixture(directory);
        assertEquals(FaceR08StageARecovery.REQUIRED,
                assertThrows(IllegalStateException.class, concurrent::requireStartPermitted).getMessage());
        journal.phase("FIXTURE");
        journal.abnormal(new AssertionError("must-not-persist-jwt-or-sql"));
        assertFalse(Files.readString(directory.resolve(FaceR08StageARecovery.FILE)).contains("must-not-persist"));
        var reopened = FaceR08StageARecovery.openFixture(directory);
        assertEquals(FaceR08StageARecovery.Status.ABNORMAL_PENDING_RECONCILE, reopened.state().status());
        assertEquals("FIXTURE", reopened.state().failurePhase());
        assertEquals("java.lang.AssertionError", reopened.state().failureClass());
        assertEquals(FaceR08StageARecovery.REQUIRED,
                assertThrows(IllegalStateException.class, reopened::requireStartPermitted).getMessage());
        var deletes = new AtomicInteger();
        assertThrows(IllegalStateException.class, () -> reopened.complete(true, 0, 0, deletes::incrementAndGet));
        assertEquals(0, deletes.get());
        assertThrows(IllegalStateException.class, () -> reopened.reconcile(false, 0, 0, true));
        assertThrows(IllegalStateException.class, () -> reopened.reconcile(true, 1, 0, true));
        assertThrows(IllegalStateException.class, () -> reopened.reconcile(true, 0, 1, true));
        assertThrows(IllegalStateException.class, () -> reopened.reconcile(true, 0, 0, false));
        reopened.reconcile(true, 0, 0, true);
        assertEquals(0, deletes.get());
        var reconciled = FaceR08StageARecovery.openFixture(directory);
        assertEquals(FaceR08StageARecovery.Status.RECONCILED, reconciled.state().status());
        reconciled.requireStartPermitted();
    }

    @Test
    void stageAOnlyCompletesAfterAllTwelvePhasesAndZeroObservation(
            @TempDir(factory = StageAFixture.class) Path directory) throws Exception {
        var journal = FaceR08StageARecovery.openFixture(directory);
        String run = "b".repeat(32);
        journal.begin(run, "R08_" + run, 100000010L);
        journal.phase("FIXTURE");
        journal.phase("NODES");
        var a = new FaceR08StageARecovery.Node("r08-" + run + "-A", "11111111-1111-1111-1111-111111111111",
                2147483646L, 20881, "a".repeat(64), "c".repeat(64));
        journal.node(new FaceR08StageARecovery.Node(a.nodeId(), null, a.pid(), 0, null, null));
        journal.node(a);
        journal.node(new FaceR08StageARecovery.Node("r08-" + run + "-B", "22222222-2222-2222-2222-222222222222",
                2147483647L, 20882, "a".repeat(64), "c".repeat(64)));
        assertThrows(IllegalStateException.class, () -> journal.phase("02"));
        var deletes = new AtomicInteger();
        for (String phase : FaceR08StageARecovery.PHASES) {
            journal.phase(phase);
            if (phase.equals("12")) {
                assertThrows(IllegalStateException.class, () -> journal.complete(true, 0, 0, deletes::incrementAndGet));
            }
            journal.pass(phase);
        }
        journal.phase("TEARDOWN");
        assertThrows(IllegalStateException.class, () -> journal.complete(false, 0, 0, deletes::incrementAndGet));
        assertThrows(IllegalStateException.class, () -> journal.complete(true, 1, 0, deletes::incrementAndGet));
        assertThrows(IllegalStateException.class, () -> journal.complete(true, 0, 1, deletes::incrementAndGet));
        assertEquals(0, deletes.get());
        journal.complete(true, 0, 0, () -> {
            assertEquals(FaceR08StageARecovery.Status.RUNNING, journal.state().status());
            assertEquals("CLEANUP", journal.state().currentPhase());
            assertTrue(journal.state().verifiedZeroTransactions() && journal.state().verifiedZeroAppSessions());
            deletes.incrementAndGet();
        });
        var reopened = FaceR08StageARecovery.openFixture(directory);
        assertEquals(1, deletes.get());
        assertEquals(FaceR08StageARecovery.Status.COMPLETED, reopened.state().status());
        assertEquals(FaceR08StageARecovery.PHASES, reopened.state().phasesCompleted());
        assertTrue(reopened.state().verifiedZeroTransactions() && reopened.state().verifiedZeroAppSessions());
        reopened.requireStartPermitted();
        Files.writeString(directory.resolve(FaceR08StageARecovery.FILE + ".pending"), "interrupted synthetic transition");
        assertEquals(FaceR08StageARecovery.REQUIRED,
                assertThrows(IllegalStateException.class, () -> FaceR08StageARecovery.openFixture(directory)).getMessage());
    }

    private static String sharedDigest(Map<String, Object> settings, Map<String, Object> override) {
        var environment = new StandardEnvironment();
        environment.getPropertySources().remove(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME);
        environment.getPropertySources().remove(StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME);
        environment.getPropertySources().addFirst(new MapPropertySource("bootstrap", settings));
        environment.getPropertySources().addFirst(new MapPropertySource("overrides", override));
        return IsolatedMySqlBusinessHarnessMain.sharedConfigDigest(environment);
    }

    public static final class StageAFixture implements TempDirFactory {
        @Override public Path createTempDirectory(AnnotatedElementContext context, ExtensionContext extension) throws java.io.IOException {
            return Files.createTempDirectory(Path.of(System.getProperty("java.io.tmpdir")).toRealPath(), FaceR08StageARecovery.FIXTURE_PREFIX);
        }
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
