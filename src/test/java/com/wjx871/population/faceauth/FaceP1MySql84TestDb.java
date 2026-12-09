package com.wjx871.population.faceauth;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.test.context.DynamicPropertyRegistry;

/** Explicit opt-in guard, run before starting any Spring context or child JVM. */
final class FaceP1MySql84TestDb {
    private static final String SCHEMA = "face_p1_app(?:_[a-z0-9_]{1,36})?";
    private static final String D2_SCHEMA = "face_d2_app(?:_[a-z0-9_]{1,32})?";
    private static final Pattern URL = urlPattern(SCHEMA);
    private static final Pattern D2_URL = urlPattern(D2_SCHEMA);
    private static final Pattern SERVER_UUID = Pattern.compile(
            "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}");
    private static final Pattern DEFAULT_DATADIR = Pattern.compile(
            "/(?:programdata/mysql|var/lib/mysql)|/(?:usr/local/mysql/data|usr/local/var/mysql"
                    + "|opt/homebrew/var/mysql|var/db/mysql)(?:/|$)");
    private static final Pattern WINDOWS_INSTALL_DIR = Pattern.compile("/program files(?: \\(x86\\))?/mysql(?:/|$)");
    private static final Set<Integer> FORBIDDEN_PORTS = Set.of(3306, 33060, 3301, 3304);
    private static final Set<String> URL_OPTIONS = Set.of("createDatabaseIfNotExist=false",
            "connectionTimeZone=UTC", "forceConnectionTimeZoneToSession=true");
    private static final Set<String> D2_DML = Set.of("SELECT", "INSERT", "UPDATE", "DELETE");
    // Names are from V4_020 and V4_022, as used by the application mappers.
    private static final Set<String> D2_TABLES = Set.of("sys_user", "sys_role", "operation_log",
            "jwt_revocation_checkpoint", "jwt_revocation", "face_template", "face_consent_record",
            "face_challenge", "face_rate_limit");
    static final String D2_CONNECT_TIMEOUT_MS = "4000";
    static final String D2_SOCKET_TIMEOUT_MS = "5000";
    private static final String IDENTITY_QUERY = """
            SELECT @@global.version, @@global.port, @@global.bind_address, @@session.transaction_isolation,
                   @@session.time_zone, @@global.read_only, @@global.super_read_only, DATABASE(),
                   CURRENT_USER(), @@global.server_uuid, @@global.datadir""";
    private static final String VISIBLE_SCHEMA_QUERY = """
            SELECT COUNT(*) FROM information_schema.SCHEMATA
            WHERE LOWER(SCHEMA_NAME) = 'population_miniterm'
            """;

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

    record D2Settings(String url, String username, String password, String expectedSchema,
                      String expectedServerUuid, String expectedDatadir) {
        int port() {
            return validateCoordinates(url, username, password, expectedSchema, expectedServerUuid, expectedDatadir,
                    true);
        }

        @Override
        public String toString() {
            return "D2 MySQL settings [redacted]";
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
            try (var result = statement.executeQuery(IDENTITY_QUERY)) {
                if (!result.next()) {
                    throw new IllegalStateException("P1 MySQL identity probe returned no row");
                }
                verifyFingerprint(settings, readFingerprint(result));
            }
            try (var result = statement.executeQuery(VISIBLE_SCHEMA_QUERY)) {
                verifyVisibleSchemas(result.next() ? result.getObject(1, Long.class) : null);
            }
        } catch (SQLException error) {
            throw sanitizedSqlError("P1 MySQL identity probe failed", error);
        }
    }

    static void verifyD2(D2Settings settings) {
        settings.port(); // Fail before the JDBC driver sees untrusted coordinates.
        var properties = new Properties();
        properties.setProperty("user", settings.username());
        properties.setProperty("password", settings.password());
        properties.setProperty("connectTimeout", D2_CONNECT_TIMEOUT_MS);
        properties.setProperty("socketTimeout", D2_SOCKET_TIMEOUT_MS);
        try (var connection = DriverManager.getConnection(settings.url(), properties)) {
            verifyD2(connection, settings);
        } catch (SQLException error) {
            throw sanitizedSqlError("D2 MySQL preflight connection failed", error);
        }
    }

    /** Also checks the Spring primary connection without changing its transaction or session configuration. */
    static void verifyD2(Connection connection, D2Settings settings) {
        settings.port();
        try (var statement = connection.createStatement()) {
            boolean partialRevokes;
            try (var result = statement.executeQuery(IDENTITY_QUERY + ", @@global.partial_revokes")) {
                if (!result.next()) {
                    throw new IllegalStateException("D2 MySQL identity probe returned no row");
                }
                verifyD2Fingerprint(settings, readFingerprint(result));
                partialRevokes = result.getBoolean(12);
                if (result.wasNull() || result.next()) {
                    throw new IllegalStateException("D2 MySQL identity probe returned invalid metadata");
                }
            }
            try (var result = statement.executeQuery(VISIBLE_SCHEMA_QUERY)) {
                verifyD2VisibleSchemas(result.next() ? result.getObject(1, Long.class) : null);
            }
            try (var result = statement.executeQuery("SHOW GRANTS")) {
                var rows = new ArrayList<String>(2);
                while (result.next()) {
                    rows.add(result.getString(1));
                    if (rows.size() > 2) {
                        break;
                    }
                }
                verifyD2Grants(settings, partialRevokes, rows);
            }
            verifyD2Schema(statement);
        } catch (SQLException error) {
            throw sanitizedSqlError("D2 MySQL read-only preflight failed", error);
        }
    }

    // SHOW GRANTS without FOR includes mandatory roles. The exact two rows also rule out direct roles and PROXY.
    static void verifyD2Grants(D2Settings settings, boolean partialRevokes, List<String> grants) {
        settings.port();
        if (grants.size() == 2) {
            String recipient = " TO `" + settings.username() + "`@`127.0.0.1`";
            String usage = "GRANT USAGE ON *.*" + recipient;
            // A grant containing unescaped underscores is a schema pattern unless partial_revokes is enabled.
            String schema = partialRevokes ? settings.expectedSchema() : settings.expectedSchema().replace("_", "\\_");
            String scope = " ON `" + schema + "`.*" + recipient;
            int usageIndex = grants.indexOf(usage);
            if (usageIndex >= 0) {
                String row = grants.get(1 - usageIndex);
                String prefix = "GRANT ";
                if (row != null && row.length() > prefix.length() + scope.length()
                        && row.startsWith(prefix) && row.endsWith(scope)) {
                    var privileges = Arrays.asList(row.substring(prefix.length(), row.length() - scope.length())
                            .split(", ", -1));
                    if (privileges.size() == D2_DML.size() && new HashSet<>(privileges).equals(D2_DML)) {
                        return;
                    }
                }
            }
        }
        throw new IllegalStateException("D2 MySQL requires only schema-local SELECT, INSERT, UPDATE, DELETE grants");
    }

    private static void verifyD2Schema(Statement statement) throws SQLException {
        try (var result = statement.executeQuery("""
                SELECT TABLE_NAME, TABLE_TYPE, ENGINE FROM information_schema.TABLES
                WHERE TABLE_SCHEMA = DATABASE()
                """)) {
            var tables = new HashMap<String, TableShape>();
            while (result.next()) {
                String table = result.getString(1);
                if (D2_TABLES.contains(table)
                        && tables.putIfAbsent(table, new TableShape(result.getString(2), result.getString(3))) != null) {
                    throw new IllegalStateException("D2 MySQL tables returned duplicate metadata");
                }
            }
            verifyD2Tables(tables);
        }
        try (var result = statement.executeQuery("""
                SELECT NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, SUB_PART, EXPRESSION
                FROM information_schema.STATISTICS
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'face_template'
                    AND INDEX_NAME = 'uk_face_template_active_user'
                """)) {
            var indexParts = new ArrayList<IndexPart>(1);
            while (result.next() && indexParts.size() < 2) {
                indexParts.add(new IndexPart(result.getObject(1, Integer.class), result.getObject(2, Integer.class),
                        result.getString(3), result.getObject(4, Long.class), result.getString(5)));
            }
            verifyD2ActiveUserIndex(indexParts);
        }
        try (var result = statement.executeQuery("""
                SELECT ENFORCED FROM information_schema.TABLE_CONSTRAINTS
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'face_challenge' AND CONSTRAINT_TYPE = 'CHECK'
                    AND CONSTRAINT_NAME = 'ck_face_challenge_bindings'
                """)) {
            var bindings = new ArrayList<String>(1);
            while (result.next() && bindings.size() < 2) {
                bindings.add(result.getString(1));
            }
            verifyD2Bindings(bindings);
        }
        // Check the V4_020 mapper columns and direct read permission without reading any revocation event data.
        try (var result = statement.executeQuery("""
                SELECT revocation_id, jti_sha256, user_id, expires_at_epoch_ms, token_expires_at, revoked_at,
                       revocation_reason, instance_id, trace_id, created_at FROM jwt_revocation LIMIT 0
                """)) {
            if (result.next()) {
                throw new IllegalStateException("D2 MySQL durable table metadata probe returned data");
            }
        }
        try (var result = statement.executeQuery("""
                SELECT checkpoint_key, checkpoint_status, min_valid_iat_epoch_ms, activated_at, updated_by, updated_at
                FROM jwt_revocation_checkpoint WHERE checkpoint_key = 'GLOBAL_JWT_CUTOFF' LIMIT 2
                """)) {
            var checkpoints = new ArrayList<Checkpoint>(1);
            while (result.next()) {
                checkpoints.add(new Checkpoint(result.getString(1), result.getString(2), result.getObject(3, Long.class)));
            }
            verifyD2Checkpoint(checkpoints);
        }
    }

    record TableShape(String type, String engine) {}

    record IndexPart(Integer nonUnique, Integer position, String column, Long prefixLength, String expression) {}

    record Checkpoint(String key, String status, Long cutoff) {}

    static void verifyD2Tables(Map<String, TableShape> tables) {
        for (String name : D2_TABLES) {
            var table = tables.get(name);
            if (table == null || !"BASE TABLE".equals(table.type()) || !"InnoDB".equalsIgnoreCase(table.engine())) {
                throw new IllegalStateException("D2 MySQL requires the migrated InnoDB base tables");
            }
        }
    }

    static void verifyD2ActiveUserIndex(List<IndexPart> indexParts) {
        if (!indexParts.equals(List.of(new IndexPart(0, 1, "active_user_id", null, null)))) {
            throw new IllegalStateException("D2 MySQL requires the V4_022 active-user unique index");
        }
    }

    static void verifyD2Bindings(List<String> enforced) {
        if (!enforced.equals(List.of("YES"))) {
            throw new IllegalStateException("D2 MySQL requires the enforced V4_022 challenge binding check");
        }
    }

    static void verifyD2Checkpoint(List<Checkpoint> checkpoints) {
        if (checkpoints.size() == 1) {
            var checkpoint = checkpoints.get(0);
            if ("GLOBAL_JWT_CUTOFF".equals(checkpoint.key()) && "READY".equals(checkpoint.status())
                    && checkpoint.cutoff() != null && checkpoint.cutoff() > 0) {
                return;
            }
        }
        throw new IllegalStateException("D2 MySQL requires one READY durable revocation checkpoint with positive cutoff");
    }

    private static int validateSettings(Settings settings) {
        return validateCoordinates(settings.url(), settings.username(), settings.password(), settings.expectedSchema(),
                settings.expectedServerUuid(), settings.expectedDatadir(), false);
    }

    private static int validateCoordinates(String url, String username, String password, String schema, String uuid,
                                           String datadir, boolean d2) {
        String label = d2 ? "D2" : "P1";
        if (url == null || username == null || !username.matches((d2 ? "face_d2_" : "face_p1_") + "[a-z0-9_]{1,24}")
                || password == null || password.isBlank() || password.indexOf('\r') >= 0 || password.indexOf('\n') >= 0
                || (d2 && (password.contains("${") || password.codePoints().anyMatch(Character::isISOControl)))
                || schema == null || !schema.matches(d2 ? D2_SCHEMA : SCHEMA)
                || uuid == null || !SERVER_UUID.matcher(uuid).matches()) {
            throw new IllegalStateException("Refusing unsafe " + label + " MySQL test coordinates");
        }
        var target = (d2 ? D2_URL : URL).matcher(url);
        if (!target.matches() || !schema.equals(target.group("schema"))) {
            throw new IllegalStateException("Refusing unsafe " + label + " MySQL test coordinates");
        }
        int port = Integer.parseInt(target.group("port"));
        if (port < 1024 || port > 65535 || FORBIDDEN_PORTS.contains(port) || (d2 && port == 13308)) {
            throw new IllegalStateException("Refusing protected or invalid " + label + " MySQL port");
        }
        Set<String> options = new HashSet<>();
        for (String option : target.group("options").split("&", -1)) {
            if (!URL_OPTIONS.contains(option) || !options.add(option)) {
                throw new IllegalStateException("Refusing unsafe or duplicate " + label + " JDBC option");
            }
        }
        if (!options.equals(URL_OPTIONS)) {
            throw new IllegalStateException("Missing required " + label + " JDBC options");
        }
        if (d2) {
            checkedD2Datadir(datadir);
        } else if (datadir != null) {
            checkedDatadir(datadir);
        }
        return port;
    }

    static void verifyFingerprint(Settings settings, Fingerprint fingerprint) {
        if (!matchesFingerprint(settings.port(), settings.expectedSchema(), settings.username(),
                settings.expectedServerUuid(), fingerprint)) {
            throw new IllegalStateException("P1 MySQL identity does not match the isolated test target");
        }
        String datadir = checkedDatadir(fingerprint.datadir());
        if (settings.expectedDatadir() != null && !checkedDatadir(settings.expectedDatadir()).equals(datadir)) {
            throw new IllegalStateException("P1 MySQL data directory does not match the isolated test target");
        }
    }

    static void verifyD2Fingerprint(D2Settings settings, Fingerprint fingerprint) {
        if (!matchesFingerprint(settings.port(), settings.expectedSchema(), settings.username(),
                settings.expectedServerUuid(), fingerprint)) {
            throw new IllegalStateException("D2 MySQL identity does not match the isolated test target");
        }
        if (!checkedD2Datadir(settings.expectedDatadir()).equals(checkedD2Datadir(fingerprint.datadir()))) {
            throw new IllegalStateException("D2 MySQL data directory does not match the isolated test target");
        }
    }

    private static boolean matchesFingerprint(int port, String schema, String username, String uuid,
                                              Fingerprint fingerprint) {
        return fingerprint.version() != null && fingerprint.version().matches("8\\.4\\.[0-9]+(?:[-+].*)?")
                && Integer.valueOf(port).equals(fingerprint.port()) && "127.0.0.1".equals(fingerprint.bindAddress())
                && "REPEATABLE-READ".equals(fingerprint.isolation())
                && ("UTC".equals(fingerprint.timeZone()) || "+00:00".equals(fingerprint.timeZone()))
                && Integer.valueOf(0).equals(fingerprint.readOnly()) && Integer.valueOf(0).equals(fingerprint.superReadOnly())
                && schema.equals(fingerprint.schema()) && (username + "@127.0.0.1").equals(fingerprint.account())
                && uuid.equalsIgnoreCase(fingerprint.serverUuid());
    }

    private static Fingerprint readFingerprint(ResultSet result) throws SQLException {
        return new Fingerprint(result.getString(1), result.getObject(2, Integer.class), result.getString(3),
                result.getString(4), result.getString(5), result.getObject(6, Integer.class),
                result.getObject(7, Integer.class), result.getString(8), result.getString(9), result.getString(10),
                result.getString(11));
    }

    static void verifyVisibleSchemas(Long productionSchemas) {
        verifyVisibleSchemas("P1", productionSchemas);
    }

    static void verifyD2VisibleSchemas(Long productionSchemas) {
        verifyVisibleSchemas("D2", productionSchemas);
    }

    private static void verifyVisibleSchemas(String label, Long productionSchemas) {
        if (!Long.valueOf(0).equals(productionSchemas)) {
            throw new IllegalStateException(label + " MySQL visible schema check failed");
        }
    }

    private static String checkedD2Datadir(String raw) {
        String error = "Refusing unsafe D2 MySQL data directory";
        if (raw == null || raw.codePoints().anyMatch(Character::isISOControl)) {
            throw new IllegalStateException(error);
        }
        String path = raw.replace('\\', '/');
        if (path.startsWith("//")) { // Includes UNC and Windows device namespaces.
            throw new IllegalStateException(error);
        }
        path = path.replaceAll("/{2,}", "/").replaceAll("/+$", "");
        boolean windows = path.matches("[A-Za-z]:/.+");
        if (windows) {
            for (String segment : path.substring(3).split("/")) {
                if (segment.endsWith(".") || segment.endsWith(" ") || segment.matches(".*[:*?\"<>|].*")) {
                    throw new IllegalStateException(error);
                }
            }
        } else if (!raw.startsWith("/") || raw.indexOf('\\') >= 0 || path.isEmpty()) {
            throw new IllegalStateException(error);
        }
        String lowercase = path.toLowerCase(Locale.ROOT);
        if (Pattern.compile("/\\.{1,2}(?:/|$)").matcher(path).find()
                || DEFAULT_DATADIR.matcher(lowercase).find() || WINDOWS_INSTALL_DIR.matcher(lowercase).find()) {
            throw new IllegalStateException(error);
        }
        return windows ? lowercase : path;
    }

    private static Pattern urlPattern(String schema) {
        return Pattern.compile("jdbc:mysql://127\\.0\\.0\\.1:(?<port>[1-9][0-9]{0,4})/"
                + "(?<schema>" + schema + ")\\?(?<options>.+)");
    }

    private static IllegalStateException sanitizedSqlError(String label, SQLException error) {
        // Do not retain a cause with a connection string or secret-bearing driver diagnostics.
        String state = error.getSQLState();
        return new IllegalStateException(label + (state != null && state.matches("[A-Z0-9]{5}")
                ? ", SQLSTATE " + state : ""));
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
