package com.wjx871.population.faceauth;

import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.HashSet;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.test.context.DynamicPropertyRegistry;

/** Explicit opt-in guard, run before starting any Spring context or child JVM. */
final class FaceP1MySql84TestDb {
    private static final Pattern URL = Pattern.compile(
            "jdbc:mysql://127\\.0\\.0\\.1:(?<port>[1-9][0-9]{0,4})/"
                    + "(?<schema>(?:face_p1_|issue64_test_)[a-z0-9_]{1,45})\\?(?<options>.+)");
    private static final Set<Integer> FORBIDDEN_PORTS = Set.of(3306, 33060, 3301, 3304);
    private static final Set<String> FORBIDDEN_USERS = Set.of("root", "admin", "sa", "mysql", "rdsadmin");
    private static final Set<String> URL_OPTIONS = Set.of("createDatabaseIfNotExist=false",
            "connectionTimeZone=UTC", "forceConnectionTimeZoneToSession=true");

    private FaceP1MySql84TestDb() {
    }

    record Settings(String url, String username, String password) {
        @Override
        public String toString() {
            return "P1 MySQL settings [redacted]";
        }
    }

    static Settings require() {
        if (!Boolean.getBoolean("face.p1.mysql84.required")) {
            throw new IllegalStateException("Run P1 MySQL IT explicitly with -Dface.p1.mysql84.required=true");
        }
        var settings = new Settings(env("FACE_P1_MYSQL84_DB_URL"), env("FACE_P1_MYSQL84_DB_USERNAME"),
                env("FACE_P1_MYSQL84_DB_PASSWORD"));
        verify(settings);
        return settings;
    }

    static Settings requireFaultPrincipal() {
        var main = require();
        var restricted = new Settings(main.url(), env("FACE_P1_MYSQL84_FAULT_DB_USERNAME"),
                env("FACE_P1_MYSQL84_FAULT_DB_PASSWORD"));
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
        Matcher target = URL.matcher(settings.url());
        if (!target.matches() || !settings.username().matches("[a-z][a-z0-9_]{2,31}")
                || FORBIDDEN_USERS.contains(settings.username()) || settings.password().isBlank()) {
            throw new IllegalStateException("Refusing unsafe P1 MySQL test coordinates");
        }
        int port = Integer.parseInt(target.group("port"));
        Set<String> options = new HashSet<>();
        for (String option : target.group("options").split("&", -1)) {
            if (!URL_OPTIONS.contains(option) || !options.add(option)) {
                throw new IllegalStateException("Refusing unsafe or duplicate P1 JDBC option");
            }
        }
        if (port > 65535 || FORBIDDEN_PORTS.contains(port) || !options.contains("createDatabaseIfNotExist=false")) {
            throw new IllegalStateException("Refusing protected P1 port or schema auto-creation");
        }
        try (var connection = DriverManager.getConnection(settings.url(), settings.username(), settings.password());
                var statement = connection.createStatement();
                var fingerprint = statement.executeQuery("""
                        SELECT @@version,@@port,@@bind_address,@@transaction_isolation,
                            @@read_only,DATABASE(),CURRENT_USER(),@@super_read_only
                        """)) {
            if (!fingerprint.next() || !fingerprint.getString(1).matches("8\\.4\\.[0-9]+(?:[-+].*)?")
                    || fingerprint.getInt(2) != port || !"127.0.0.1".equals(fingerprint.getString(3))
                    || !"REPEATABLE-READ".equals(fingerprint.getString(4)) || fingerprint.getInt(5) != 0
                    || !target.group("schema").equals(fingerprint.getString(6))
                    || !fingerprint.getString(7).equals(settings.username() + "@127.0.0.1")
                    || fingerprint.getInt(8) != 0) {
                throw new IllegalStateException("P1 MySQL identity does not match the isolated test target");
            }
        } catch (SQLException error) {
            // Do not retain an exception with a connection string or any secret-bearing driver diagnostics.
            throw new IllegalStateException("P1 MySQL identity probe failed, SQLSTATE " + error.getSQLState());
        }
    }

    private static String env(String name) {
        String value = System.getenv(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException("Missing required environment variable " + name);
        }
        return value;
    }
}
