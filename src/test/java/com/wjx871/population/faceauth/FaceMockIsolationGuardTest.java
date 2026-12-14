package com.wjx871.population.faceauth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.concurrent.atomic.AtomicBoolean;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.mock.env.MockEnvironment;

class FaceMockIsolationGuardTest {
    private static final String H2 = "jdbc:h2:mem:face_mock_test;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE";

    @Test
    void explicitLoopbackIsolationIsAllowed() {
        assertThatCode(() -> FaceMockIsolationGuard.verify(isolated())).doesNotThrowAnyException();
    }

    @ParameterizedTest
    @MethodSource("disallowedProperties")
    void refusesUnsafeConfigurationWithoutIncludingItsValue(String key, String value) {
        var environment = isolated().withProperty(key, value);
        assertThatThrownBy(() -> FaceMockIsolationGuard.verify(environment))
                .isInstanceOf(IllegalStateException.class).hasMessageStartingWith("Face Mock requires explicit approval");
    }

    @Test
    void productionProfileOrNoMockProfileRejects() {
        for (String[] profiles : new String[][]{{"face-mock", "prod"}, {"face-mock", "PRODUCTION"}, {"dev"}}) {
            var environment = isolated();
            environment.setActiveProfiles(profiles);
            assertThatThrownBy(() -> FaceMockIsolationGuard.verify(environment)).isInstanceOf(IllegalStateException.class);
        }
    }

    @Test
    void badProfileFailsBeforeOrdinarySingletonsCanStart() {
        var called = new AtomicBoolean();
        try (var context = new AnnotationConfigApplicationContext()) {
            context.setEnvironment(isolated().withProperty("face.auth.mock-shell.allow-dedicated-isolation", "false"));
            context.register(FaceMockIsolationGuard.class);
            context.registerBean("ordinaryDataSourceSentinel", Object.class, () -> {
                called.set(true);
                return new Object();
            });
            assertThatThrownBy(context::refresh).isInstanceOf(IllegalStateException.class);
            assertThat(called).isFalse();
        }
    }

    static Stream<Arguments> disallowedProperties() {
        return Stream.of(
                Arguments.of("face.auth.mock-shell.enabled", "false"),
                Arguments.of("face.auth.mock-shell.allow-dedicated-isolation", "false"),
                Arguments.of("spring.datasource.url", "jdbc:mysql://unused.example/population_miniterm"),
                Arguments.of("spring.datasource.url", "jdbc:h2:file:./face_mock_local"),
                Arguments.of("spring.datasource.url", H2 + ";INIT=RUNSCRIPT"),
                Arguments.of("spring.datasource.hikari.jdbc-url", "jdbc:mysql://unused.example/other"),
                Arguments.of("spring.datasource.driver-class-name", "com.mysql.cj.jdbc.Driver"),
                Arguments.of("spring.datasource.jndi-name", "java:comp/env/jdbc/example"),
                Arguments.of("server.address", "0.0.0.0"),
                Arguments.of("security.jwt.secret", "local-development-jwt-secret-change-before-production-2026"),
                Arguments.of("security.jwt.secret", ""),
                Arguments.of("population.datasource.replica.enabled", "true"),
                Arguments.of("population.redis.enabled", "true"),
                Arguments.of("face.auth.enabled", "true"));
    }

    private static MockEnvironment isolated() {
        var environment = new MockEnvironment()
                .withProperty("face.auth.mock-shell.enabled", "true")
                .withProperty("face.auth.mock-shell.allow-dedicated-isolation", "true")
                .withProperty("spring.datasource.url", H2)
                .withProperty("spring.datasource.driver-class-name", "org.h2.Driver")
                .withProperty("server.address", "127.0.0.1")
                .withProperty("security.jwt.secret", "fixture-isolation-key-only-for-unit-test");
        environment.setActiveProfiles("face-mock");
        return environment;
    }
}
