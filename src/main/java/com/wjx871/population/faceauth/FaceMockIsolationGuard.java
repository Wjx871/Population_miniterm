package com.wjx871.population.faceauth;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Set;
import org.springframework.beans.factory.config.BeanFactoryPostProcessor;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;
import org.springframework.core.env.Environment;
import org.springframework.core.env.Profiles;

/** Runs before normal singleton creation, including data-source connection acquisition. */
@Configuration(proxyBeanMethods = false)
@Profile("face-mock")
public class FaceMockIsolationGuard {
    private static final String DEFAULT_JWT = "local-development-jwt-secret-change-before-production-2026";
    private static final Set<String> LOOPBACK = Set.of("127.0.0.1", "::1");

    @Bean
    static BeanFactoryPostProcessor faceMockIsolation(Environment environment) {
        return factory -> verify(environment);
    }

    static void verify(Environment env) {
        if (!env.acceptsProfiles(Profiles.of("face-mock"))
                || !enabled(env, "face.auth.mock-shell.enabled")
                || !enabled(env, "face.auth.mock-shell.allow-dedicated-isolation")
                || Arrays.stream(env.getActiveProfiles()).anyMatch(p -> p.equalsIgnoreCase("prod")
                        || p.equalsIgnoreCase("production"))
                || enabled(env, "security.jwt.revocation.production")
                || enabled(env, "population.datasource.replica.enabled")
                || enabled(env, "population.redis.enabled")
                || enabled(env, "population.ai.precheck.enabled")
                || enabled(env, "population.ai.precheck.rabbit-enabled")
                || enabled(env, "policy.python.enabled")
                || enabled(env, "face.auth.enabled")) {
            throw refused();
        }
        String secret = env.getProperty("security.jwt.secret", "");
        String url = env.getProperty("spring.datasource.url", "");
        String hikariUrl = env.getProperty("spring.datasource.hikari.jdbc-url", url);
        if (secret.isBlank() || secret.getBytes(StandardCharsets.UTF_8).length < 32
                || DEFAULT_JWT.equals(secret)
                || !LOOPBACK.contains(env.getProperty("server.address", ""))
                || !url.matches("jdbc:h2:mem:face_mock_[A-Za-z0-9_-]+;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE")
                || !url.equals(hikariUrl)
                || !"org.h2.Driver".equals(env.getProperty("spring.datasource.driver-class-name"))
                || env.containsProperty("spring.datasource.jndi-name")
                || env.containsProperty("spring.datasource.hikari.data-source-jndi")
                || env.containsProperty("spring.datasource.hikari.data-source-class-name")) {
            throw refused();
        }
    }

    private static boolean enabled(Environment env, String property) {
        return env.getProperty(property, Boolean.class, false);
    }

    private static IllegalStateException refused() {
        return new IllegalStateException("Face Mock requires explicit approval, loopback, dedicated in-memory H2, "
                + "separate signing key and disabled real dependencies");
    }
}
