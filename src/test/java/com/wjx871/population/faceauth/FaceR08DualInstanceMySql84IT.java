package com.wjx871.population.faceauth;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.Properties;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.parallel.ResourceLock;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

/** Explicit A2 entry point; excluded by the default Maven test naming rules. */
@ResourceLock("face-d2-app-r08")
class FaceR08DualInstanceMySql84IT {
    @Test
    void twoProcessesMaintainAllTwelveScenariosWithPinnedMySql() throws Exception {
        if (!Boolean.getBoolean(IsolatedMySqlBusinessHarnessMain.R08_MYSQL_OPT_IN)) {
            throw new IllegalStateException("R08 MySQL IT requires the explicit A2 opt-in");
        }
        var journal = FaceR08StageARecovery.open();
        journal.requireStartPermitted();
        var settings = IsolatedMySqlBusinessHarnessMain.requireR08Database(true,
                new FaceP1MySql84TestDb.D2Settings(env("DB_URL"), env("DB_USERNAME"), env("DB_PASSWORD"),
                        env("EXPECTED_SCHEMA"), env("EXPECTED_SERVER_UUID"), env("EXPECTED_DATADIR")));
        var observer = new FaceP1MySql84TestDb.D2Settings(settings.url(), env("OBSERVER_USERNAME"),
                env("OBSERVER_PASSWORD"), settings.expectedSchema(), settings.expectedServerUuid(),
                settings.expectedDatadir());
        observer.port();
        assertNotEquals(settings.username(), observer.username(), "observer is a separate principal");
        var source = new DriverManagerDataSource(settings.url(), settings.username(), settings.password());
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        FaceR08DualInstanceConsistencyTest.runMySqlMatrix(settings, new JdbcTemplate(source), transactions, journal,
                () -> {
                    FaceP1MySql84TestDb.verifyD2(settings);
                    return ReadOnlyObserver.open(observer, settings.username());
                });
    }

    private static String env(String suffix) {
        String key = "FACE_R08_MYSQL84_" + suffix;
        String value = System.getenv(key);
        if (value == null || value.isBlank()) throw new IllegalStateException("Missing " + key);
        return value;
    }

    private record ReadOnlyObserver(Connection connection, String appUser)
            implements FaceR08DualInstanceConsistencyTest.Observation {
        static ReadOnlyObserver open(FaceP1MySql84TestDb.D2Settings observer, String appUser) {
            var properties = new Properties();
            properties.setProperty("user", observer.username());
            properties.setProperty("password", observer.password());
            properties.setProperty("connectTimeout", "3000");
            properties.setProperty("socketTimeout", "3000");
            try {
                var connection = DriverManager.getConnection(observer.url(), properties);
                boolean verified = false;
                try {
                    connection.setReadOnly(true);
                    try (var s = connection.createStatement(); var rows = s.executeQuery("""
                            SELECT @@version, @@port, @@bind_address, @@transaction_isolation, @@time_zone,
                                   @@read_only, @@super_read_only, DATABASE(), CURRENT_USER(), @@server_uuid, @@datadir
                            """)) {
                        if (!rows.next()) throw new IllegalStateException("R08 observer missing fingerprint");
                        FaceP1MySql84TestDb.verifyD2Fingerprint(observer, new FaceP1MySql84TestDb.Fingerprint(
                                rows.getString(1), rows.getInt(2), rows.getString(3), rows.getString(4),
                                rows.getString(5), rows.getInt(6), rows.getInt(7), rows.getString(8),
                                rows.getString(9), rows.getString(10), rows.getString(11)));
                        verified = !rows.next();
                    }
                    if (!verified) throw new IllegalStateException("R08 observer unexpected fingerprint");
                    verified = false;
                    var result = new ReadOnlyObserver(connection, appUser);
                    // Without PROCESS the observer may see only its own session and report a false zero.
                    if (result.count("""
                            SELECT COUNT(*) FROM information_schema.USER_PRIVILEGES
                            WHERE GRANTEE=CONCAT(QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', 1)), '@',
                                                 QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', -1)))
                                  AND PRIVILEGE_TYPE='PROCESS'
                            """) != 1) throw new IllegalStateException("R08 observer lacks explicit PROCESS visibility");
                    verified = true;
                    return result;
                } finally {
                    if (!verified) connection.close();
                }
            } catch (SQLException failure) {
                throw sanitized(failure);
            }
        }

        @Override
        public FaceR08DualInstanceConsistencyTest.DatabaseSnapshot sample(String phase) {
            try {
                long active = count("""
                        SELECT COUNT(*) FROM information_schema.PROCESSLIST
                        WHERE USER=? AND COMMAND <> 'Sleep'
                        """, appUser);
                long appSessions = count("""
                        SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER=?
                        """, appUser);
                long transactions = count("""
                        SELECT COUNT(*) FROM information_schema.INNODB_TRX trx
                        JOIN information_schema.PROCESSLIST p ON p.ID=trx.trx_mysql_thread_id
                        WHERE p.USER=?
                        """, appUser);
                long lockWaits = count("""
                        SELECT COUNT(*) FROM information_schema.INNODB_TRX trx
                        JOIN information_schema.PROCESSLIST p ON p.ID=trx.trx_mysql_thread_id
                        WHERE p.USER=? AND trx.trx_state='LOCK WAIT'
                        """, appUser);
                long deadlocks = count("""
                        SELECT COUNT FROM information_schema.INNODB_METRICS
                        WHERE NAME='lock_deadlocks' AND STATUS='enabled'
                        """);
                System.out.printf("R08 MySQL %s appSessions=%d active=%d innodbTransactions=%d lockWaits=%d globalDeadlocks=%d%n",
                        phase, appSessions, active, transactions, lockWaits, deadlocks);
                if ("after-JVM-shutdown".equals(phase)) {
                    assertEquals(0, transactions, "R08-owned transactions remain");
                    assertEquals(0, appSessions, "R08-owned app sessions remain");
                }
                return new FaceR08DualInstanceConsistencyTest.DatabaseSnapshot(transactions, appSessions);
            } catch (SQLException failure) {
                throw sanitized(failure);
            }
        }

        private long count(String sql, String... params) throws SQLException {
            try (var statement = connection.prepareStatement(sql)) {
                for (int i = 0; i < params.length; i++) statement.setString(i + 1, params[i]);
                try (var rows = statement.executeQuery()) {
                    if (!rows.next()) throw new IllegalStateException("R08 read-only observation unavailable");
                    long count = rows.getLong(1);
                    if (rows.wasNull() || rows.next()) throw new IllegalStateException("R08 invalid observation");
                    return count;
                }
            }
        }

        @Override public void close() {
            try {
                connection.close();
            } catch (SQLException failure) {
                throw sanitized(failure);
            }
        }

        private static IllegalStateException sanitized(SQLException failure) {
            String code = failure.getSQLState();
            return new IllegalStateException("R08 MySQL read-only observation failed"
                    + (code != null && code.matches("[A-Z0-9]{5}") ? " SQLSTATE=" + code : ""));
        }
    }
}
