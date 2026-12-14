package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceTransactionRaceContract.WAIT;
import static java.util.concurrent.TimeUnit.SECONDS;
import static org.assertj.core.api.Assertions.assertThat;

import com.zaxxer.hikari.HikariDataSource;
import java.sql.Connection;
import java.util.Locale;
import java.util.concurrent.Callable;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.atomic.AtomicInteger;
import org.apache.ibatis.executor.statement.StatementHandler;
import org.apache.ibatis.plugin.Interceptor;
import org.apache.ibatis.plugin.Intercepts;
import org.apache.ibatis.plugin.Invocation;
import org.apache.ibatis.plugin.Signature;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/** Tests with both independent checkpoint connections checked out while their outer T2s remain suspended. */
@Intercepts(@Signature(type = StatementHandler.class, method = "prepare", args = {Connection.class, Integer.class}))
final class FaceR06ConnectionProbe implements Interceptor {
    private final ThreadLocal<Boolean> armed = new ThreadLocal<>();
    private final ThreadLocal<Integer> locksSeen = new ThreadLocal<>();
    final AtomicInteger maximum = new AtomicInteger();
    final AtomicInteger reads = new AtomicInteger();
    private final CyclicBarrier both;

    private FaceR06ConnectionProbe(HikariDataSource pool) {
        both = new CyclicBarrier(2, () -> maximum.set(pool.getHikariPoolMXBean().getActiveConnections()));
    }

    <T> T observe(Callable<T> request) throws Exception {
        armed.set(true);
        locksSeen.set(0);
        try { return request.call(); }
        finally { armed.remove(); locksSeen.remove(); }
    }

    @Override
    public Object intercept(Invocation invocation) throws Throwable {
        var statement = (StatementHandler) invocation.getTarget();
        if (!Boolean.TRUE.equals(armed.get())) return invocation.proceed();
        String sql = statement.getBoundSql().getSql().toUpperCase(Locale.ROOT).replaceAll("\\s+", " ").trim();
        var connection = (Connection) invocation.getArgs()[0];
        if (sql.startsWith("SELECT ") && (sql.endsWith("FOR UPDATE") || sql.endsWith("FOR SHARE"))) {
            int lock = sql.contains(" FROM SYS_USER ") ? 1 : sql.contains(" FROM SYS_ROLE ") ? 2
                    : sql.contains(" FROM FACE_TEMPLATE ") ? 3 : 0;
            if (lock != 0) {
                boolean mysql = "MySQL".equals(connection.getMetaData().getDatabaseProductName());
                if (mysql) {
                    assertThat(lock).isEqualTo(locksSeen.get() + 1);
                    assertThat(sql.endsWith(lock == 2 ? "FOR SHARE" : "FOR UPDATE")).isTrue();
                    assertThat(connection.getTransactionIsolation()).isEqualTo(Connection.TRANSACTION_READ_COMMITTED);
                    assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isTrue();
                    locksSeen.set(lock);
                }
            }
        }
        if (sql.contains("FROM JWT_REVOCATION_CHECKPOINT")) {
            armed.remove(); // First read at requireLoginStore(), not verifyIssuedTokenNotSuperseded().
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            // MyBatis passes the lazy data source proxy to prepare(); materialize its real checkout before sampling.
            if ("MySQL".equals(connection.getMetaData().getDatabaseProductName())) {
                assertThat(locksSeen.get()).as("user -> role -> active template locks before authority read").isEqualTo(3);
            }
            reads.incrementAndGet();
            both.await(WAIT, SECONDS);
        }
        return invocation.proceed();
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class Config {
        @Bean FaceR06ConnectionProbe checkpointConnectionProbe(@Qualifier("primaryDataSource") HikariDataSource pool) {
            return new FaceR06ConnectionProbe(pool);
        }
    }
}
