package com.wjx871.population.faceauth;

import com.wjx871.population.auth.AuthService;
import com.wjx871.population.auth.LoginVO;
import com.wjx871.population.auth.UserVO;
import com.wjx871.population.common.BusinessException;
import com.wjx871.population.faceauth.FaceMockSettings.Route;
import com.wjx871.population.faceauth.FaceMockSettings.Scenario;
import com.wjx871.population.faceauth.FaceStatus.TemplateStatus;
import com.wjx871.population.security.AuthenticatedUser;
import com.wjx871.population.security.JwtAuthenticationFilter.VerifiedSession;
import com.wjx871.population.security.JwtService;
import com.wjx871.population.security.TokenRevocationService;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Clock;
import java.util.Base64;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.Map;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;

/**
 * Scenario state is process-local; never writes biometric state, samples or challenges to a database.
 * A signed Mock login is restricted to the H2 viewer fixture and the separately configured signing key.
 */
@Profile("face-mock")
@Service
class FaceMockShell {
    static final String FIXTURE_LOGIN = "viewer";
    private static final int CHALLENGE_CAPACITY = 512;
    private static final long EXPIRED_MARKER_MS = 120_000L;

    private record Template(TemplateStatus status, Long enrolled, Long updated, Long revoked, String version) {}
    private record Pending(String purpose, String subject, String sessionHash, long expiresAt,
            String expectedVersion, boolean used) {}

    private final FaceAuthProperties properties;
    private final FaceCapturePolicy policy;
    private final PasswordEncoder passwords;
    private final AuthService auth;
    private final JwtService jwt;
    private final TokenRevocationService revocations;
    private final Clock clock;
    private final Scenario scenario;
    private final Map<Route, FaceErrorCode> errors;
    private final long retryAfterSeconds;
    private final Map<Long, Template> templates = new HashMap<>();
    private final Map<String, Pending> challenges = new HashMap<>();
    private final SecureRandom random = new SecureRandom();

    FaceMockShell(FaceAuthProperties properties, FaceMockSettings settings, PasswordEncoder passwords,
            AuthService auth, JwtService jwt, TokenRevocationService revocations, Clock clock) {
        this.properties = properties;
        this.policy = new FaceCapturePolicy(settings.getTargetFrames(), settings.getCaptureIntervalMs(),
                settings.getMaxFrames(), properties.getMaxWidth(), properties.getMaxHeight(),
                properties.getMaxFrameBytes(), properties.getMaxRequestBytes());
        this.passwords = passwords;
        this.auth = auth;
        this.jwt = jwt;
        this.revocations = revocations;
        this.clock = clock;
        this.scenario = settings.getScenario();
        this.errors = Map.copyOf(settings.getErrors());
        this.retryAfterSeconds = settings.getRetryAfterSeconds();
        if (retryAfterSeconds < 1 || retryAfterSeconds > 600) {
            throw new IllegalStateException("Invalid face Mock retry delay");
        }
    }

    FaceCapturePolicy capturePolicy() { return policy; }

    synchronized FaceStatus status(AuthenticatedUser user) {
        fault(Route.STATUS, null);
        return statusFor(user, template(user));
    }

    synchronized FaceChallenge reauth(AuthenticatedUser user, VerifiedSession session, FaceInputs.Reauth body) {
        requireAllowed(user);
        if (scenario == Scenario.M09) throw error(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        FaceReauthService.validateConsent(body, properties);
        fault(Route.REAUTH, scenario == Scenario.M12 ? FaceErrorCode.RATE_LIMITED : null);
        verifyPassword(user, body.currentPassword());
        var template = template(user);
        if ("UPDATE".equals(body.purpose()) != (template.status() == TemplateStatus.ACTIVE)) {
            throw error(FaceErrorCode.TEMPLATE_CONFLICT);
        }
        return issue(body.purpose(), user.userId().toString(), hashSession(session), template.version());
    }

    synchronized FaceStatus submit(AuthenticatedUser user, VerifiedSession session, String purpose, String id) {
        requireAllowed(user);
        var pending = consume(purpose, user.userId().toString(), hashSession(session), id);
        var route = "ENROLL".equals(purpose) ? Route.ENROLL : Route.UPDATE;
        fault(route, switch (scenario) {
            case M09 -> FaceErrorCode.FACE_SERVICE_UNAVAILABLE;
            case M11 -> FaceErrorCode.CHALLENGE_INVALID;
            default -> null;
        });
        var previous = template(user);
        if (!java.util.Objects.equals(pending.expectedVersion(), previous.version())) {
            throw error(FaceErrorCode.TEMPLATE_CONFLICT);
        }
        long now = clock.millis();
        var next = new Template(TemplateStatus.ACTIVE, previous.enrolled() == null ? now : previous.enrolled(),
                now, null, UUID.randomUUID().toString());
        templates.put(user.userId(), next);
        return statusFor(user, next);
    }

    synchronized FaceStatus revoke(AuthenticatedUser user, String password) {
        fault(Route.REVOKE, null);
        verifyPassword(user, password);
        var previous = template(user);
        if (previous.status() == TemplateStatus.ACTIVE) {
            previous = new Template(TemplateStatus.REVOKED, null, null, clock.millis(), null);
            templates.put(user.userId(), previous);
        }
        return statusFor(user, previous);
    }

    synchronized FaceChallenge loginChallenge(String username) {
        fault(Route.LOGIN_CHALLENGE, scenario == Scenario.M09 ? FaceErrorCode.FACE_SERVICE_UNAVAILABLE : null);
        return issue("LOGIN", username, null, null);
    }

    synchronized LoginVO login(String username, String id) {
        consume("LOGIN", username, null, id);
        fault(Route.LOGIN, switch (scenario) {
            case M05, M10 -> FaceErrorCode.FACE_AUTH_FAILED;
            case M06 -> FaceErrorCode.NO_FACE;
            case M09 -> FaceErrorCode.FACE_SERVICE_UNAVAILABLE;
            default -> null;
        });
        if (!FIXTURE_LOGIN.equals(username)) throw error(FaceErrorCode.FACE_AUTH_FAILED);
        AuthenticatedUser fixture;
        try {
            fixture = auth.loadUser(FIXTURE_LOGIN);
        } catch (BusinessException e) {
            throw error(FaceErrorCode.FACE_AUTH_FAILED);
        }
        if (FaceStatusService.restricted(fixture.roleCode()) || template(fixture).status() != TemplateStatus.ACTIVE) {
            throw error(FaceErrorCode.FACE_AUTH_FAILED);
        }
        revocations.requireLoginStore();
        var issued = jwt.createIssuedToken(fixture);
        revocations.verifyIssuedTokenNotSuperseded(issued.issuedAt());
        return new LoginVO(issued.token(), "Bearer", jwt.getExpireSeconds(), UserVO.from(fixture));
    }

    private FaceChallenge issue(String purpose, String subject, String sessionHash, String expectedVersion) {
        long now = clock.millis();
        challenges.values().removeIf(p -> p.expiresAt() + EXPIRED_MARKER_MS <= now);
        if (challenges.size() >= CHALLENGE_CAPACITY) throw error(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        long ttl = properties.getChallengeTtlSeconds();
        long expires = now + ttl * 1000;
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        String id = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        if (challenges.putIfAbsent(hashId(id), new Pending(purpose, subject, sessionHash, expires,
                expectedVersion, false)) != null) {
            throw error(FaceErrorCode.INTERNAL_ERROR);
        }
        return new FaceChallenge(id, purpose, random.nextBoolean() ? "TURN_LEFT" : "TURN_RIGHT", expires, ttl, policy);
    }

    private Pending consume(String purpose, String subject, String sessionHash, String id) {
        String key = hashId(id);
        var pending = challenges.get(key);
        long now = clock.millis();
        if (pending == null || pending.used() || pending.expiresAt() + EXPIRED_MARKER_MS <= now
                || !pending.purpose().equals(purpose) || !pending.subject().equals(subject)
                || !java.util.Objects.equals(pending.sessionHash(), sessionHash)) {
            throw error(FaceErrorCode.CHALLENGE_INVALID);
        }
        if (pending.expiresAt() <= now || (scenario == Scenario.M03 && "ENROLL".equals(purpose))) {
            throw error(FaceErrorCode.CHALLENGE_EXPIRED);
        }
        challenges.put(key, new Pending(purpose, subject, sessionHash, pending.expiresAt(),
                pending.expectedVersion(), true));
        return pending;
    }

    private Template template(AuthenticatedUser user) {
        return templates.computeIfAbsent(user.userId(), ignored -> {
            boolean active = switch (scenario) {
                case M04, M07, M08, M09, M13 -> FIXTURE_LOGIN.equals(user.username());
                case M10 -> FaceStatusService.restricted(user.roleCode());
                default -> false;
            };
            if (!active) return new Template(TemplateStatus.NOT_ENROLLED, null, null, null, null);
            long now = clock.millis();
            return new Template(TemplateStatus.ACTIVE, now, now, null, UUID.randomUUID().toString());
        });
    }

    private FaceStatus statusFor(AuthenticatedUser user, Template template) {
        return FaceStatus.of(template.status(), template.enrolled(), template.updated(), template.revoked(),
                template.version(), FaceStatusService.restricted(user.roleCode()), scenario != Scenario.M09,
                properties.consent());
    }

    private void verifyPassword(AuthenticatedUser user, String password) {
        if (!passwords.matches(password, user.passwordHash())) throw error(FaceErrorCode.REAUTH_FAILED);
    }

    private static void requireAllowed(AuthenticatedUser user) {
        if (FaceStatusService.restricted(user.roleCode())) throw error(FaceErrorCode.FACE_FORBIDDEN);
    }

    private void fault(Route route, FaceErrorCode defaultError) {
        FaceErrorCode code = errors.getOrDefault(route, defaultError);
        if (code == FaceErrorCode.RATE_LIMITED) throw new FaceAuthException(code, retryAfterSeconds);
        if (code != null) throw error(code);
    }

    private static String hashSession(VerifiedSession session) {
        return HexFormat.of().formatHex(FaceSessionBinding.hashJti(session));
    }

    private static String hashId(String id) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(id.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("SHA-256 unavailable");
        }
    }

    private static FaceAuthException error(FaceErrorCode code) { return new FaceAuthException(code); }
}
