package com.wjx871.population.faceauth;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import com.wjx871.population.faceauth.FaceP1MySql84TestDb.Fingerprint;
import com.wjx871.population.faceauth.FaceP1MySql84TestDb.Settings;
import java.util.Locale;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.NullAndEmptySource;
import org.junit.jupiter.params.provider.ValueSource;

/** Offline validation of the P1 MySQL guard; none of these tests calls the JDBC driver. */
class FaceP1MySql84TestDbTest {
    private static final int PORT = 13308;
    private static final String SCHEMA = "face_p1_app";
    private static final String USER = "face_p1_main";
    private static final String PASSWORD = "offline-fixture-password";
    private static final String UUID = "9ce12a89-bbed-11f1-aba4-4c77cb847ea1";
    private static final String OTHER_UUID = "9ce12a89-bbed-11f1-aba4-4c77cb847ea2";
    private static final String ACCOUNT = USER + "@127.0.0.1";
    private static final String LOOPBACK = "127.0.0.1";
    private static final String VERSION = "8.4.8";
    private static final String ISOLATION = "REPEATABLE-READ";
    private static final String UTC = "+00:00";
    private static final String DATADIR = "D:\\isolated\\face-p1\\data\\";
    private static final String NO_CREATE = "createDatabaseIfNotExist=false";
    private static final String CONNECTION_UTC = "connectionTimeZone=UTC";
    private static final String FORCE_UTC = "forceConnectionTimeZoneToSession=true";
    private static final String OPTIONS = String.join("&", NO_CREATE, CONNECTION_UTC, FORCE_UTC);

    @ParameterizedTest
    @ValueSource(ints = {1024, PORT, 65535})
    void acceptsAnIsolatedPort(int port) {
        assertEquals(port, settings(url(LOOPBACK, port, SCHEMA, OPTIONS), USER, PASSWORD, SCHEMA, UUID, null).port());
    }

    @Test
    void acceptsAllowedSchemaAndCredentialBoundariesAndReorderedOptions() {
        String schema = SCHEMA + "_" + "x".repeat(36);
        String options = String.join("&", FORCE_UTC, NO_CREATE, CONNECTION_UTC);
        assertEquals(PORT, settings(url(LOOPBACK, PORT, schema, options), "face_p1_" + "a".repeat(24),
                PASSWORD, schema, UUID, DATADIR).port());
    }

    @ParameterizedTest
    @ValueSource(ints = {0, 80, 1023, 3306, 33060, 3301, 3304, 65536})
    void rejectsPortOutsideIsolatedRangeOrOnProtectedList(int port) {
        assertThrows(IllegalStateException.class,
                () -> settings(url(LOOPBACK, port, SCHEMA, OPTIONS), USER, PASSWORD, SCHEMA, UUID, null).port());
    }

    @ParameterizedTest
    @ValueSource(strings = {"localhost", "127.0.0.2", "0.0.0.0", "[::1]", "127.0.0.1,127.0.0.2"})
    void rejectsOtherJdbcHostForms(String host) {
        assertThrows(IllegalStateException.class,
                () -> settings(url(host, PORT, SCHEMA, OPTIONS), USER, PASSWORD, SCHEMA, UUID, null).port());
    }

    @ParameterizedTest
    @ValueSource(strings = {"population_miniterm", "issue64_test_baseline_p1", "face_p1_upgrade", "face_p1_fresh", "face_p1_app_",
            "face_p1_app_A", "face_p1_app_%61", "face_p1_app_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"})
    void rejectsUnapprovedSchemaSyntaxInUrlAndExpectedSetting(String schema) {
        assertThrows(IllegalStateException.class,
                () -> settings(url(LOOPBACK, PORT, schema, OPTIONS), USER, PASSWORD, SCHEMA, UUID, null).port());
        assertThrows(IllegalStateException.class,
                () -> settings(url(LOOPBACK, PORT, schema, OPTIONS), USER, PASSWORD, schema, UUID, null).port());
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {" ", "face_p1_app_other"})
    void rejectsMissingOrMismatchedExpectedSchema(String expected) {
        assertThrows(IllegalStateException.class,
                () -> settings(url(LOOPBACK, PORT, SCHEMA, OPTIONS), USER, PASSWORD, expected, UUID, null).port());
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {"root", "admin", "sa", "mysql", "rdsadmin", "face_p1_", "face_p1_ADMIN", "face_p1_admin@127.0.0.1",
            "face_p1_aaaaaaaaaaaaaaaaaaaaaaaaa"})
    void rejectsUnexpectedDatabasePrincipal(String principal) {
        assertThrows(IllegalStateException.class,
                () -> settings(url(LOOPBACK, PORT, SCHEMA, OPTIONS), principal, PASSWORD, SCHEMA, UUID, null).port());
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {" ", "test\nnext"})
    void rejectsMissingPasswordOrUnusablePrivateInput(String password) {
        assertThrows(IllegalStateException.class,
                () -> settings(url(LOOPBACK, PORT, SCHEMA, OPTIONS), USER, password, SCHEMA, UUID, null).port());
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {" ", "9ce12a89", "9ce12a89-bbed-11f1-aba4-4c77cb847eaz",
            "9ce12a89bbed11f1aba44c77cb847ea1"})
    void rejectsMissingOrMalformedExpectedUuid(String expected) {
        assertThrows(IllegalStateException.class,
                () -> settings(url(LOOPBACK, PORT, SCHEMA, OPTIONS), USER, PASSWORD, SCHEMA, expected, null).port());
    }

    @ParameterizedTest
    @MethodSource("unsafeOptions")
    void requiresExactlyTheThreeApprovedJdbcOptions(String options) {
        assertThrows(IllegalStateException.class,
                () -> settings(url(LOOPBACK, PORT, SCHEMA, options), USER, PASSWORD, SCHEMA, UUID, null).port());
    }

    private static Stream<String> unsafeOptions() {
        return Stream.of("", NO_CREATE + "&" + CONNECTION_UTC, NO_CREATE + "&" + FORCE_UTC,
                CONNECTION_UTC + "&" + FORCE_UTC, OPTIONS + "&" + NO_CREATE, OPTIONS + "&" + CONNECTION_UTC,
                OPTIONS + "&" + FORCE_UTC, OPTIONS + "&", OPTIONS + "&serverTimezone=UTC",
                OPTIONS.replace("=false", "=true"), OPTIONS.replace("=UTC", "=SYSTEM"),
                OPTIONS.replace(FORCE_UTC, "forceConnectionTimeZoneToSession=false"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"UTC", "+00:00"})
    void acceptsReadWriteMySql84InUtcAndMatchesUuidAndDatadir(String timeZone) {
        assertDoesNotThrow(() -> FaceP1MySql84TestDb.verifyFingerprint(fixture(DATADIR),
                new Fingerprint("8.4.8-log", PORT, LOOPBACK, ISOLATION, timeZone, 0, 0, SCHEMA, ACCOUNT,
                        UUID.toUpperCase(Locale.ROOT), "d:/isolated//face-p1/data/")));
        assertDoesNotThrow(() -> FaceP1MySql84TestDb.verifyFingerprint(fixture(null),
                validFingerprint("/tmp/face-p1/data/")));
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("unsafeFingerprints")
    void rejectsUnexpectedMySqlIdentity(String control, Fingerprint fingerprint) {
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyFingerprint(fixture(DATADIR),
                fingerprint), control);
    }

    private static Stream<Arguments> unsafeFingerprints() {
        return Stream.of(
                Arguments.of("wrong MySQL version", new Fingerprint("8.0.44", PORT, LOOPBACK, ISOLATION, UTC,
                        0, 0, SCHEMA, ACCOUNT, UUID, DATADIR)),
                Arguments.of("reported port differs", new Fingerprint(VERSION, PORT + 1, LOOPBACK, ISOLATION, UTC,
                        0, 0, SCHEMA, ACCOUNT, UUID, DATADIR)),
                Arguments.of("server listens on all addresses", new Fingerprint(VERSION, PORT, "*", ISOLATION, UTC,
                        0, 0, SCHEMA, ACCOUNT, UUID, DATADIR)),
                Arguments.of("transaction isolation is not RR", new Fingerprint(VERSION, PORT, LOOPBACK,
                        "READ-COMMITTED", UTC, 0, 0, SCHEMA, ACCOUNT, UUID, DATADIR)),
                Arguments.of("session time zone inherited from server", new Fingerprint(VERSION, PORT, LOOPBACK,
                        ISOLATION, "SYSTEM", 0, 0, SCHEMA, ACCOUNT, UUID, DATADIR)),
                Arguments.of("session time zone has nonzero offset", new Fingerprint(VERSION, PORT, LOOPBACK,
                        ISOLATION, "+08:00", 0, 0, SCHEMA, ACCOUNT, UUID, DATADIR)),
                Arguments.of("read_only enabled", new Fingerprint(VERSION, PORT, LOOPBACK, ISOLATION, UTC,
                        1, 0, SCHEMA, ACCOUNT, UUID, DATADIR)),
                Arguments.of("super_read_only enabled", new Fingerprint(VERSION, PORT, LOOPBACK, ISOLATION, UTC,
                        0, 1, SCHEMA, ACCOUNT, UUID, DATADIR)),
                Arguments.of("read_only missing", new Fingerprint(VERSION, PORT, LOOPBACK, ISOLATION, UTC,
                        null, 0, SCHEMA, ACCOUNT, UUID, DATADIR)),
                Arguments.of("current database differs", new Fingerprint(VERSION, PORT, LOOPBACK, ISOLATION, UTC,
                        0, 0, "face_p1_app_other", ACCOUNT, UUID, DATADIR)),
                Arguments.of("server selected wildcard account", new Fingerprint(VERSION, PORT, LOOPBACK, ISOLATION,
                        UTC, 0, 0, SCHEMA, USER + "@%", UUID, DATADIR)),
                Arguments.of("server selected different account", new Fingerprint(VERSION, PORT, LOOPBACK, ISOLATION,
                        UTC, 0, 0, SCHEMA, "face_p1_fault@127.0.0.1", UUID, DATADIR)),
                Arguments.of("server UUID differs", new Fingerprint(VERSION, PORT, LOOPBACK, ISOLATION, UTC,
                        0, 0, SCHEMA, ACCOUNT, OTHER_UUID, DATADIR)),
                Arguments.of("server UUID missing", new Fingerprint(VERSION, PORT, LOOPBACK, ISOLATION, UTC,
                        0, 0, SCHEMA, ACCOUNT, null, DATADIR)),
                Arguments.of("server data directory differs", validFingerprint("d:/isolated/another-instance/data/")));
    }

    @ParameterizedTest
    @ValueSource(strings = {"C:\\ProgramData\\MySQL\\MySQL Server 8.4\\Data\\",
            "c:/PROGRAMDATA//MYSQL/", "/var/lib/mysql/", "/VAR/lib//MySQL/sandbox/", "/usr/local/mysql/data/",
            "/var/lib/mysql-copy/", "D:/isolated/../production", "relative/data", "D:/injected\npath", ""})
    void rejectsDefaultOrUnsafeDataDirectoriesEvenWithoutAnExpectedDirectory(String datadir) {
        assertThrows(IllegalStateException.class, () -> fixture(datadir).port());
        assertThrows(IllegalStateException.class,
                () -> FaceP1MySql84TestDb.verifyFingerprint(fixture(null), validFingerprint(datadir)));
    }

    @Test
    void rejectsMissingActualDataDirectory() {
        assertThrows(IllegalStateException.class,
                () -> FaceP1MySql84TestDb.verifyFingerprint(fixture(null), validFingerprint(null)));
    }

    @ParameterizedTest
    @ValueSource(longs = {1L, 2L})
    void rejectsAnyVisibleFormalDatabase(long count) {
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyVisibleSchemas(count));
    }

    @Test
    void requiresAPresentZeroCountForFormalDatabaseVisibility() {
        assertDoesNotThrow(() -> FaceP1MySql84TestDb.verifyVisibleSchemas(0L));
        assertThrows(IllegalStateException.class, () -> FaceP1MySql84TestDb.verifyVisibleSchemas(null));
    }

    private static Settings fixture(String datadir) {
        return settings(url(LOOPBACK, PORT, SCHEMA, OPTIONS), USER, PASSWORD, SCHEMA, UUID, datadir);
    }

    private static Settings settings(String url, String user, String password, String schema, String uuid,
                                     String datadir) {
        return new Settings(url, user, password, schema, uuid, datadir);
    }

    private static Fingerprint validFingerprint(String datadir) {
        return new Fingerprint(VERSION, PORT, LOOPBACK, ISOLATION, UTC, 0, 0, SCHEMA, ACCOUNT, UUID, datadir);
    }

    private static String url(String host, int port, String schema, String options) {
        return "jdbc:mysql://" + host + ":" + port + "/" + schema + "?" + options;
    }
}
