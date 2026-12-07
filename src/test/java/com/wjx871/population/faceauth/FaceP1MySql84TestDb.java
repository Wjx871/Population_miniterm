package com.wjx871.population.faceauth;

import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.test.context.DynamicPropertyRegistry;

/** Explicit opt-in guard, run before starting any Spring context or child JVM. */
final class FaceP1MySql84TestDb {
    private static final String SCHEMA = "face_p1_app(?:_[a-z0-9_]{1,36})?";
    private static final Pattern URL = Pattern.compile(
            "jdbc:mysql://127\\.0\\.0\\.1:(?<port>[1-9][0-9]{0,4})/"
                    + "(?<schema>" + SCHEMA + ")\\?(?<options>.+)");
    private static final Pattern SERVER_UUID = Pattern.compile(
            "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}");
    private static final Pattern DEFAULT_DATADIR = Pattern.compile(
            "/(?:programdata/mysql|var/lib/mysql)|/(?:usr/local/mysql/data|usr/local/var/mysql"
                    + "|opt/homebrew/var/mysql|var/db/mysql)(?:/|$)");
    private static final Set<Integer> FORBIDDEN_PORTS = Set.of(3306, 33060, 3301, 3304);
    private static final Set<String> URL_OPTIONS = Set.of("createDatabaseIfNotExist=false",
            "connectionTimeZone=UTC", "forceConnectionTimeZoneToSession=true");

    private FaceP1MySql84TestDb() {
    }

    record Settings(String url, String username, String password, String expectedSchema, String expectedServerUuid,
                    String expectedDatadir) {
        int port() {
            return validateSettings(this);
        }

        @Override
        public String toString() {
            return "P1 MySQL settings [redacted]";
        }
    }

    record Fingerprint(String version, Integer port, String bindAddress, String isolation, String timeZone,
                       Integer readOnly, Integer superReadOnly, String schema, String account, String serverUuid,
                       String datadir) {
        @Override
        public String toString() {
            return "P1 MySQL identity [redacted]";
        }
    }

    static Settings require() {
        if (!Boolean.getBoolean("face.p1.mysql84.required")) {
            throw new IllegalStateException("Run P1 MySQL IT explicitly with -Dface.p1.mysql84.required=true");
        }
        var settings = new Settings(env("FACE_P1_MYSQL84_DB_URL"), env("FACE_P1_MYSQL84_DB_USERNAME"),
                env("FACE_P1_MYSQL84_DB_PASSWORD"), env("FACE_P1_MYSQL84_EXPECTED_SCHEMA"),
                env("FACE_P1_MYSQL84_EXPECTED_SERVER_UUID"), System.getenv("FACE_P1_MYSQL84_EXPECTED_DATADIR"));
        verify(settings);
        return settings;
    }

    static Settings requireFaultPrincipal() {
        var main = require();
        var restricted = new Settings(main.url(), env("FACE_P1_MYSQL84_FAULT_DB_USERNAME"),
                env("FACE_P1_MYSQL84_FAULT_DB_PASSWORD"), main.expectedSchema(), main.expectedServerUuid(),
                main.expectedDatadir());
        if (restricted.username().equals(main.username())) {
            throw new IllegalStateException("Permission fault requires a separate isolated database principal");
        }
        verify(restricted);
        return restricted;
    }

    static void properties(DynamicPropertyRegistry registry) {
        var settings = require();
        registry.add("spring.sql.init.mode", () -> "never");
        registry.add("spring.datasource.url", settings::url);
        registry.add("spring.datasource.username", settings::username);
        registry.add("spring.datasource.password", settings::password);
        registry.add("spring.datasource.driver-class-name", () -> "com.mysql.cj.jdbc.Driver");
        registry.add("population.datasource.replica.enabled", () -> false);
        registry.add("population.redis.enabled", () -> false);
    }

    static void verify(Settings settings) {
        settings.port(); // Reject unsafe coordinates before handing anything to the driver.
        try (var connection = DriverManager.getConnection(settings.url(), settings.username(), settings.password());
                var statement = connection.createStatement()) {
            try (var result = statement.executeQuery("""
                    SELECT @@global.version, @@global.port, @@global.bind_address, @@session.transaction_isolation,
                           @@session.time_zone, @@global.read_only, @@global.super_read_only, DATABASE(),
                           CURRENT_USER(), @@global.server_uuid, @@global.datadir
                    """)) {
                if (!result.next()) {
                    throw new IllegalStateException("P1 MySQL identity probe returned no row");
                }
                verifyFingerprint(settings, new Fingerprint(
                        result.getString(1), result.getObject(2, Integer.class), result.getString(3),
                        result.getString(4), result.getString(5), result.getObject(6, Integer.class),
                        result.getObject(7, Integer.class), result.getString(8), result.getString(9),
                        result.getString(10), result.getString(11)));
            }
            try (var result = statement.executeQuery("""
                    SELECT COUNT(*) FROM information_schema.SCHEMATA
                    WHERE LOWER(SCHEMA_NAME) = 'population_miniterm'
                    """)) {
                verifyVisibleSchemas(result.next() ? result.getObject(1, Long.class) : null);
            }
        } catch (SQLException error) {
            // Do not retain an exception with a connection string or any secret-bearing driver diagnostics.
            String state = error.getSQLState();
            throw new IllegalStateException("P1 MySQL identity probe failed"
                    + (state != null && state.matches("[A-Z0-9]{5}") ? ", SQLSTATE " + state : ""));
        }
    }

    private static int validateSettings(Settings settings) {
        if (settings.url() == null || settings.username() == null
                || !settings.username().matches("face_p1_[a-z0-9_]{1,24}")
                || settings.password() == null || settings.password().isBlank()
                || settings.password().indexOf('\r') >= 0 || settings.password().indexOf('\n') >= 0
                || settings.expectedSchema() == null || !settings.expectedSchema().matches(SCHEMA)
                || settings.expectedServerUuid() == null
                || !SERVER_UUID.matcher(settings.expectedServerUuid()).matches()) {
            throw new IllegalStateException("Refusing unsafe P1 MySQL test coordinates");
        }
        var target = URL.matcher(settings.url());
        if (!target.matches() || !settings.expectedSchema().equals(target.group("schema"))) {
            throw new IllegalStateException("Refusing unsafe P1 MySQL test coordinates");
        }
        int port = Integer.parseInt(target.group("port"));
        if (port < 1024 || port > 65535 || FORBIDDEN_PORTS.contains(port)) {
            throw new IllegalStateException("Refusing protected or invalid P1 MySQL port");
        }
        Set<String> options = new HashSet<>();
        for (String option : target.group("options").split("&", -1)) {
            if (!URL_OPTIONS.contains(option) || !options.add(option)) {
                throw new IllegalStateException("Refusing unsafe or duplicate P1 JDBC option");
            }
        }
        if (!options.equals(URL_OPTIONS)) {
            throw new IllegalStateException("Missing required P1 JDBC options");
        }
        if (settings.expectedDatadir() != null) {
            checkedDatadir(settings.expectedDatadir());
        }
        return port;
    }

    static void verifyFingerprint(Settings settings, Fingerprint fingerprint) {
        int port = settings.port();
        if (fingerprint.version() == null || !fingerprint.version().matches("8\\.4\\.[0-9]+(?:[-+].*)?")
                || !Integer.valueOf(port).equals(fingerprint.port()) || !"127.0.0.1".equals(fingerprint.bindAddress())
                || !"REPEATABLE-READ".equals(fingerprint.isolation())
                || !("UTC".equals(fingerprint.timeZone()) || "+00:00".equals(fingerprint.timeZone()))
                || !Integer.valueOf(0).equals(fingerprint.readOnly())
                || !Integer.valueOf(0).equals(fingerprint.superReadOnly())
                || !settings.expectedSchema().equals(fingerprint.schema())
                || !(settings.username() + "@127.0.0.1").equals(fingerprint.account())
                || !settings.expectedServerUuid().equalsIgnoreCase(fingerprint.serverUuid())) {
            throw new IllegalStateException("P1 MySQL identity does not match the isolated test target");
        }
        String datadir = checkedDatadir(fingerprint.datadir());
        if (settings.expectedDatadir() != null && !checkedDatadir(settings.expectedDatadir()).equals(datadir)) {
            throw new IllegalStateException("P1 MySQL data directory does not match the isolated test target");
        }
    }

    static void verifyVisibleSchemas(Long productionSchemas) {
        if (!Long.valueOf(0).equals(productionSchemas)) {
            throw new IllegalStateException("P1 MySQL visible schema check failed");
        }
    }

    private static String checkedDatadir(String raw) {
        if (raw == null || raw.codePoints().anyMatch(Character::isISOControl)) {
            throw new IllegalStateException("Refusing unsafe P1 MySQL data directory");
        }
        String path = raw.replace('\\', '/').replaceAll("/{2,}", "/").replaceAll("/+$", "");
        if (path.matches("[A-Za-z]:/.*")) {
            path = Character.toLowerCase(path.charAt(0)) + path.substring(1);
        } else if (!path.startsWith("/")) {
            throw new IllegalStateException("Refusing unsafe P1 MySQL data directory");
        }
        // Reject traversal before comparing or looking for system directory components.
        if (Pattern.compile("/\\.{1,2}(?:/|$)").matcher(path).find()
                || DEFAULT_DATADIR.matcher(path.toLowerCase(Locale.ROOT)).find()) {
            throw new IllegalStateException("Refusing unsafe P1 MySQL data directory");
        }
        return path;
    }

    private static String env(String name) {
        String value = System.getenv(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException("Missing required environment variable " + name);
        }
        return value;
    }
}
