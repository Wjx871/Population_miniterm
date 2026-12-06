package com.wjx871.population.faceauth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.wjx871.population.auth.AuthService;
import com.wjx871.population.faceauth.FaceMockSettings.Route;
import com.wjx871.population.faceauth.FaceMockSettings.Scenario;
import com.wjx871.population.faceauth.FaceStatus.TemplateStatus;
import com.wjx871.population.security.AuthenticatedUser;
import com.wjx871.population.security.DataScope;
import com.wjx871.population.security.JwtAuthenticationFilter.VerifiedSession;
import com.wjx871.population.security.JwtService;
import com.wjx871.population.security.RoleLevel;
import com.wjx871.population.security.TokenRevocationService;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.security.crypto.password.PasswordEncoder;

class FaceMockShellTest {
    private static final Instant NOW = Instant.parse("2026-11-01T04:00:00Z");
    private static final VerifiedSession SESSION = new VerifiedSession("test-session", NOW, NOW.plusSeconds(3600));
    private static final VerifiedSession OTHER = new VerifiedSession("other-test-session", NOW, NOW.plusSeconds(3600));
    private static final AuthenticatedUser VIEWER = user(1, "viewer", "QUERY_VIEWER", RoleLevel.L1);
    private static final AuthenticatedUser ADMIN = user(3, "admin", "SYSTEM_ADMIN", RoleLevel.L3);
    private static final String FIXTURE_PASSWORD = "mock-unit-password";
    private final FaceAuthProperties properties = new FaceAuthProperties();

    @ParameterizedTest
    @EnumSource(value = Scenario.class, names = {"M01", "M02"})
    void initialEnrollmentAndLocalRetakeUseOneBoundChallenge(Scenario scenario) {
        var shell = newShell(scenario, Map.of());
        assertThat(shell.status(VIEWER).status()).isEqualTo(TemplateStatus.NOT_ENROLLED);
        var challenge = reauth(shell, "ENROLL");
        error(FaceErrorCode.CHALLENGE_INVALID, () -> shell.submit(VIEWER, OTHER, "ENROLL", challenge.challengeId()));
        var enrolled = shell.submit(VIEWER, SESSION, "ENROLL", challenge.challengeId());
        assertThat(enrolled.status()).isEqualTo(TemplateStatus.ACTIVE);
        assertThat(enrolled.enrolledAt()).isEqualTo(enrolled.updatedAt());
        error(FaceErrorCode.CHALLENGE_INVALID, () -> shell.submit(VIEWER, SESSION, "ENROLL", challenge.challengeId()));
    }

    @Test
    void m03ExpiredSubmissionRequiresNewChallenge() {
        var shell = newShell(Scenario.M03, Map.of());
        var first = reauth(shell, "ENROLL");
        error(FaceErrorCode.CHALLENGE_EXPIRED, () -> shell.submit(VIEWER, SESSION, "ENROLL", first.challengeId()));
        assertThat(shell.status(VIEWER).status()).isEqualTo(TemplateStatus.NOT_ENROLLED);
        assertThat(reauth(shell, "ENROLL").challengeId()).isNotEqualTo(first.challengeId());
    }

    @ParameterizedTest
    @EnumSource(value = Scenario.class, names = {"M05", "M06"})
    void loginFaultDoesNotDependOnWhetherUsernameIsRecognized(Scenario scenario) {
        var shell = newShell(scenario, Map.of());
        var code = scenario == Scenario.M05 ? FaceErrorCode.FACE_AUTH_FAILED : FaceErrorCode.NO_FACE;
        for (String username : List.of("viewer", "no-such-fixture")) {
            var challenge = shell.loginChallenge(username);
            assertThat(challenge.expiresIn()).isEqualTo(120);
            error(code, () -> shell.login(username, challenge.challengeId()));
        }
    }

    @Test
    void m07SuccessfulUpdateSwitchesVersionAndFailurePreservesIt() {
        var shell = newShell(Scenario.M07, Map.of());
        var previous = shell.status(VIEWER);
        var challenge = reauth(shell, "UPDATE");
        var updated = shell.submit(VIEWER, SESSION, "UPDATE", challenge.challengeId());
        assertThat(updated.templateVersion()).isNotEqualTo(previous.templateVersion());
        assertThat(updated.enrolledAt()).isEqualTo(previous.enrolledAt());
        var rejected = newShell(Scenario.M07, Map.of(Route.UPDATE, FaceErrorCode.LIVENESS_FAILED));
        var old = rejected.status(VIEWER);
        var failed = reauth(rejected, "UPDATE");
        error(FaceErrorCode.LIVENESS_FAILED, () -> rejected.submit(VIEWER, SESSION, "UPDATE", failed.challengeId()));
        assertThat(rejected.status(VIEWER)).isEqualTo(old);
    }

    @ParameterizedTest
    @EnumSource(value = Scenario.class, names = {"M08", "M09", "M10"})
    void revokeWorksWhileRestrictedOrUnavailableAndWrongPasswordPreservesTheTemplate(Scenario scenario) {
        var shell = newShell(scenario, Map.of());
        var user = scenario == Scenario.M10 ? ADMIN : VIEWER;
        var original = shell.status(user);
        assertThat(original.canRevoke()).isTrue();
        if (scenario == Scenario.M09) {
            assertThat(original.faceServiceAvailable()).isFalse();
            error(FaceErrorCode.FACE_SERVICE_UNAVAILABLE, () -> shell.loginChallenge("viewer"));
        }
        if (scenario == Scenario.M10) {
            assertThat(original.roleRestricted()).isTrue();
            error(FaceErrorCode.FACE_FORBIDDEN, () -> shell.reauth(ADMIN, SESSION, request("ENROLL")));
            var login = shell.loginChallenge("admin");
            error(FaceErrorCode.FACE_AUTH_FAILED, () -> shell.login("admin", login.challengeId()));
        }
        error(FaceErrorCode.REAUTH_FAILED, () -> shell.revoke(user, "incorrect"));
        assertThat(shell.status(user)).isEqualTo(original);
        var revoked = shell.revoke(user, FIXTURE_PASSWORD);
        assertThat(revoked.status()).isEqualTo(TemplateStatus.REVOKED);
        assertThat(revoked.templateVersion()).isNull();
        assertThat(shell.revoke(user, FIXTURE_PASSWORD)).isEqualTo(revoked);
    }

    @Test
    void m11AndM12ExposeRecoverableTypedErrors() {
        var conflict = newShell(Scenario.M11, Map.of(Route.ENROLL, FaceErrorCode.TEMPLATE_CONFLICT));
        var challenge = reauth(conflict, "ENROLL");
        error(FaceErrorCode.TEMPLATE_CONFLICT, () -> conflict.submit(VIEWER, SESSION, "ENROLL", challenge.challengeId()));
        var limited = newShell(Scenario.M12, Map.of());
        assertThatThrownBy(() -> reauth(limited, "ENROLL")).isInstanceOfSatisfying(FaceAuthException.class, e -> {
            assertThat(e.code()).isEqualTo(FaceErrorCode.RATE_LIMITED);
            assertThat(e.retryAfterSeconds()).isEqualTo(30);
        });
    }

    @Test
    void m14AdvertisesDefaultOrConfiguredCaptureAndRejectsInvalidSettings() {
        var settings = settings(Scenario.M14, Map.of());
        assertThat(newShell(settings).loginChallenge("viewer").capturePolicy())
                .isEqualTo(new FaceCapturePolicy(6, 500, 8));
        settings.setTargetFrames(8);
        settings.setCaptureIntervalMs(750);
        assertThat(newShell(settings).loginChallenge("viewer").capturePolicy())
                .isEqualTo(new FaceCapturePolicy(8, 750, 8));
        settings.setTargetFrames(2);
        assertThatThrownBy(() -> newShell(settings)).isInstanceOf(IllegalArgumentException.class);
        settings.setTargetFrames(9);
        assertThatThrownBy(() -> newShell(settings)).isInstanceOf(IllegalArgumentException.class);
        settings.setTargetFrames(6);
        settings.setCaptureIntervalMs(0);
        assertThatThrownBy(() -> newShell(settings)).isInstanceOf(IllegalArgumentException.class);
    }

    @ParameterizedTest
    @EnumSource(FaceErrorCode.class)
    void configurationCanGenerateEveryCandidateError(FaceErrorCode code) {
        var shell = newShell(Scenario.M01, Map.of(Route.REVOKE, code));
        error(code, () -> shell.revoke(VIEWER, FIXTURE_PASSWORD));
    }

    private FaceChallenge reauth(FaceMockShell shell, String purpose) {
        return shell.reauth(VIEWER, SESSION, request(purpose));
    }

    private FaceInputs.Reauth request(String purpose) {
        return new FaceInputs.Reauth(purpose, FIXTURE_PASSWORD, true, properties.getConsentVersion());
    }

    private FaceMockShell newShell(Scenario scenario, Map<Route, FaceErrorCode> faults) {
        return newShell(settings(scenario, faults));
    }

    private static FaceMockSettings settings(Scenario scenario, Map<Route, FaceErrorCode> faults) {
        var settings = new FaceMockSettings();
        settings.setScenario(scenario);
        settings.setErrors(faults);
        return settings;
    }

    private FaceMockShell newShell(FaceMockSettings settings) {
        var passwords = mock(PasswordEncoder.class);
        when(passwords.matches(FIXTURE_PASSWORD, "fixture-hash")).thenReturn(true);
        return new FaceMockShell(properties, settings, passwords, mock(AuthService.class), mock(JwtService.class),
                mock(TokenRevocationService.class), Clock.fixed(NOW, ZoneOffset.UTC));
    }

    private static AuthenticatedUser user(long id, String name, String role, RoleLevel level) {
        return new AuthenticatedUser(id, name, "fixture-hash", "fixture", "ENABLED", id, role, role,
                level, DataScope.ALL, "ENABLED", 1L, "fixture", "fixture", List.of());
    }

    private static void error(FaceErrorCode code, Runnable call) {
        assertThatThrownBy(call::run).isInstanceOfSatisfying(FaceAuthException.class,
                e -> assertThat(e.code()).isEqualTo(code));
    }
}
