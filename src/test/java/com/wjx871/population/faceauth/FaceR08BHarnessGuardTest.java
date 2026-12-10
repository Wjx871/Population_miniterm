package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.IsolatedMySqlBusinessHarnessMain.configDigest;
import static com.wjx871.population.faceauth.IsolatedMySqlBusinessHarnessMain.heapDumpDisabled;
import static com.wjx871.population.faceauth.IsolatedMySqlBusinessHarnessMain.settings;
import static com.wjx871.population.faceauth.IsolatedMySqlBusinessHarnessMain.sharedConfigDigest;
import static com.wjx871.population.faceauth.IsolatedMySqlBusinessHarnessMain.verifyR08Pair;
import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.StandardEnvironment;

/** Bootstrap and JVM checks without starting Tomcat, connecting to MySQL or contacting inference. */
class FaceR08BHarnessGuardTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String OFF = "-XX:-HeapDumpOnOutOfMemoryError";
    private static final String ON = "-XX:+HeapDumpOnOutOfMemoryError";
    private static final String DUMP_PATH = "-XX:HeapDumpPath=offline-never-written";

    @Test
    void legacyAndExplicitTrueKeepDigestButExplicitFalseBindsSwitch() throws IOException {
        var input = bootstrap("face_d2_app");
        var omitted = read(input);
        var enabled = read(input.deepCopy().put("faceAuthEnabled", true));
        var disabled = read(input.deepCopy().put("faceAuthEnabled", false));
        assertTrue(omitted.faceAuthEnabled());
        assertTrue(enabled.faceAuthEnabled());
        assertFalse(disabled.faceAuthEnabled());
        String legacy = "a4a593fe85c13c717db149fd5b4a46c0a4c6cd363dcb535f3378619f072b3c02";
        assertEquals(legacy, configDigest(omitted));
        assertEquals(legacy, configDigest(enabled));
        assertEquals("f54e731b64d7ffa5a38928af621d4668822c808ef0ade28010e2fb71b71936af", configDigest(disabled));
        assertEquals("true", settings(omitted).get("face.auth.enabled"));
        assertEquals("false", settings(disabled).get("face.auth.enabled"));
    }

    @Test
    void switchRejectsNonBooleanJsonEvenWhenCoercible() throws IOException {
        for (String invalid : List.of("\"false\"", "\"true\"", "0", "1", "null", "{}", "[]")) {
            var input = bootstrap("face_d2_app");
            input.set("faceAuthEnabled", JSON.readTree(invalid));
            assertThrows(IllegalArgumentException.class, () -> read(input), invalid);
        }
    }

    @Test
    void pairedNodesMustAgreeAndEffectiveSharedDigestBindsSwitch() throws IOException {
        var a = bootstrap(IsolatedMySqlBusinessHarnessMain.R08_SCHEMA).put("nodeId", "r08b-a");
        var b = a.deepCopy().put("nodeId", "r08b-b")
                .put("proofKey", IsolatedBusinessHarnessMain.randomSecret(32, true));
        var aEnabled = read(a);
        var bEnabled = read(b.deepCopy().put("faceAuthEnabled", true));
        var aDisabled = read(a.put("faceAuthEnabled", false));
        var bDisabled = read(b.put("faceAuthEnabled", false));
        assertDoesNotThrow(() -> verifyR08Pair(aEnabled, bEnabled));
        assertDoesNotThrow(() -> verifyR08Pair(aDisabled, bDisabled));
        assertThrows(IllegalStateException.class, () -> verifyR08Pair(aEnabled, bDisabled));

        var environment = new StandardEnvironment();
        environment.getPropertySources().remove(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME);
        environment.getPropertySources().remove(StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME);
        environment.getPropertySources().addFirst(new MapPropertySource("bootstrap", settings(aEnabled)));
        String enabledDigest = sharedConfigDigest(environment);
        environment.getPropertySources().addFirst(new MapPropertySource("resolved", Map.of("face.auth.enabled", "false")));
        String disabledDigest = sharedConfigDigest(environment);
        assertNotEquals(enabledDigest, disabledDigest);
        environment.getPropertySources().replace("bootstrap", new MapPropertySource("bootstrap", settings(bDisabled)));
        environment.getPropertySources().remove("resolved");
        assertEquals(disabledDigest, sharedConfigDigest(environment));
    }

    @Test
    void attestationRequiresExplicitLastDisableNoPathAndStrictEffectiveFalse() {
        assertTrue(heapDumpDisabled(List.of(OFF), "false"));
        assertTrue(heapDumpDisabled(List.of(ON, OFF), "false"));
        assertFalse(heapDumpDisabled(List.of(), "false"));
        assertFalse(heapDumpDisabled(List.of(OFF, ON), "false"));
        assertFalse(heapDumpDisabled(List.of(DUMP_PATH, OFF), "false"));
        assertFalse(heapDumpDisabled(List.of(OFF, "-XX:HeapDumpPath="), "false"));
        assertFalse(heapDumpDisabled(List.of(OFF), "true"));
        assertFalse(heapDumpDisabled(List.of(OFF), "FALSE"));
        assertFalse(heapDumpDisabled(List.of(OFF), null));
    }

    @Test
    void freshHotSpotJvmAttestsActualFlags() throws Exception {
        assertEquals("false", runJvmProbe());
        assertEquals("true", runJvmProbe(ON, OFF));
        assertEquals("false", runJvmProbe(OFF, ON));
        assertEquals("false", runJvmProbe(OFF, DUMP_PATH));
    }

    private static String runJvmProbe(String... options) throws Exception {
        String executable = System.getProperty("os.name").startsWith("Windows") ? "java.exe" : "java";
        var command = new ArrayList<String>();
        command.add(Path.of(System.getProperty("java.home"), "bin", executable).toString());
        command.addAll(List.of(options));
        command.add("-cp");
        command.add(System.getProperty("surefire.test.class.path", System.getProperty("java.class.path")));
        command.add(HeapDumpProbe.class.getName());
        var builder = new ProcessBuilder(command).redirectErrorStream(true);
        for (String inherited : List.of("JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS")) {
            builder.environment().remove(inherited);
        }
        var child = builder.start();
        try {
            assertTrue(child.waitFor(20, TimeUnit.SECONDS), "offline JVM probe did not exit");
            assertEquals(0, child.exitValue(), "offline JVM probe failed");
            return new String(child.getInputStream().readAllBytes(), StandardCharsets.UTF_8).strip();
        } finally {
            if (child.isAlive()) {
                child.destroyForcibly();
                assertTrue(child.waitFor(5, TimeUnit.SECONDS), "offline JVM probe did not terminate");
            }
        }
    }

    public static final class HeapDumpProbe {
        public static void main(String[] args) {
            System.out.println(IsolatedMySqlBusinessHarnessMain.jvmHeapDumpDisabled());
        }
    }

    private static ObjectNode bootstrap(String schema) {
        return JSON.createObjectNode()
                .put("dbUrl", "jdbc:mysql://127.0.0.1:13328/" + schema
                        + "?createDatabaseIfNotExist=false&connectionTimeZone=UTC&forceConnectionTimeZoneToSession=true")
                .put("dbUsername", "face_d2_r08").put("dbPassword", "offline-r08b-fixture")
                .put("expectedSchema", schema).put("expectedServerUuid", "da6700e2-f388-11f1-8000-080058000005")
                .put("expectedDatadir", "D:\\tmp\\yixun-d2-mysql84\\data\\")
                .put("inferenceBaseUrl", "http://127.0.0.1:18870").put("inferenceToken", "offline-inference-fixture")
                .put("modelBundleVersion", IsolatedBusinessHarnessMain.MODEL)
                .put("preprocessVersion", IsolatedBusinessHarnessMain.PREPROCESS)
                .put("policyVersion", IsolatedBusinessHarnessMain.POLICY)
                .put("proofKey", IsolatedBusinessHarnessMain.randomSecret(32, true))
                .put("consentVersion", "face-consent-v0.2")
                .put("templateKeyVersion", "r08b-fixture")
                .put("templateMasterKey", IsolatedBusinessHarnessMain.randomSecret(32, false))
                .put("templatePreviousKeys", "")
                .put("rateLimitKey", IsolatedBusinessHarnessMain.randomSecret(32, false))
                .put("jwtSecret", IsolatedBusinessHarnessMain.randomSecret(48, false));
    }

    private static IsolatedMySqlBusinessHarnessMain.Config read(ObjectNode input) throws IOException {
        return IsolatedMySqlBusinessHarnessMain.readConfig(
                new ByteArrayInputStream((input.toString() + "\n").getBytes(StandardCharsets.UTF_8)));
    }
}
