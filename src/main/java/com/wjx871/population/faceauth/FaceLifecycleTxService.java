package com.wjx871.population.faceauth;

import com.wjx871.population.cache.StrictRedisException;
import com.wjx871.population.faceauth.FaceAuthAuditService.Event;
import com.wjx871.population.faceauth.FaceAuthTemplateMapper.TemplateWrite;
import com.wjx871.population.faceauth.FaceAuthUserLockMapper.RoleRow;
import com.wjx871.population.faceauth.FaceAuthUserLockMapper.UserRow;
import com.wjx871.population.faceauth.challenge.ConsumedFaceChallenge;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService.Binding;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import com.wjx871.population.security.AuthenticatedUser;
import com.wjx871.population.security.JwtAuthenticationFilter.VerifiedSession;
import com.wjx871.population.security.RevocationStoreUnavailableException;
import com.wjx871.population.security.TokenRevocationService;
import java.security.MessageDigest;
import java.time.Clock;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.UUID;
import lombok.RequiredArgsConstructor;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** Primary database T2; the inference request has already finished before entering this proxy. */
@Service
@RequiredArgsConstructor
public class FaceLifecycleTxService {
    private final FaceAuthUserLockMapper accounts;
    private final FaceAuthTemplateMapper templates;
    private final FaceAuthConsentMapper consents;
    private final FaceTemplateCryptoService crypto;
    private final FaceAuthProperties properties;
    private final FaceAuthAvailability availability;
    private final TokenRevocationService revocations;
    private final FaceStatusService statuses;
    private final FaceAuthAuditService audit;
    private final Clock clock;

    @Transactional(propagation = Propagation.REQUIRES_NEW, isolation = Isolation.READ_COMMITTED)
    public FaceStatus storeTemplate(AuthenticatedUser user, VerifiedSession session,
            ConsumedFaceChallenge consumed, FaceInferenceResult result) {
        requireUnexpired(session);
        boolean enroll = "ENROLL".equals(consumed.purpose());
        if ((!enroll && !"UPDATE".equals(consumed.purpose())) || !user.userId().equals(consumed.userId())
                || !MessageDigest.isEqual(FaceSessionBinding.hashJti(session), consumed.sessionJtiSha256())) {
            throw new FaceAuthException(FaceErrorCode.CHALLENGE_INVALID);
        }

        long userId = user.userId();
        var role = lockEnabledRole(lockUser(userId));
        if (FaceStatusService.restricted(role.roleCode())) {
            throw new FaceAuthException(FaceErrorCode.FACE_FORBIDDEN);
        }
        if (!availability.available()) {
            throw unavailable();
        }
        String consentVersion = properties.getConsentVersion();
        if (!consentVersion.equals(consumed.acceptedConsentVersion())) {
            throw new FaceAuthException(FaceErrorCode.CONSENT_CHANGED);
        }
        var active = templates.lockActive(userId);
        requireActiveSession(session);
        if (enroll ? active != null
                : active == null || !active.templateVersion().equals(consumed.expectedTemplateVersion())) {
            throw conflict();
        }

        String version = UUID.randomUUID().toString();
        var binding = new Binding(userId, version, result.modelVersion(), result.preprocessVersion(),
                result.policyVersion());
        var payload = crypto.encrypt(binding, result.embedding());
        LocalDateTime writtenAt = nowUtcMillis();
        var write = new TemplateWrite(userId, version, result.modelVersion(), result.preprocessVersion(),
                result.policyVersion(), consentVersion, payload, writtenAt);
        final int written;
        try {
            written = enroll ? templates.insertActive(write) : templates.updateActive(active, write);
        } catch (DuplicateKeyException duplicate) {
            // This table's unique keys protect ACTIVE capacity and opaque template versions.
            throw conflict();
        }
        if (written != 1) {
            throw conflict();
        }
        if (consents.insertAcceptance(userId, consumed.purpose(), consentVersion, writtenAt) != 1) {
            throw unavailable();
        }
        audit.recordInCurrentTx(userId, enroll ? Event.FACE_ENROLL_SUCCESS : Event.FACE_UPDATE_SUCCESS,
                enroll ? FaceAuthAuditService.ENROLL_PATH : FaceAuthAuditService.UPDATE_PATH);
        return statuses.status(userId, role.roleCode());
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, isolation = Isolation.READ_COMMITTED)
    public FaceStatus revoke(AuthenticatedUser user, VerifiedSession session, String verifiedHash) {
        requireUnexpired(session);
        long userId = user.userId();
        var lockedUser = lockUser(userId);
        var role = lockEnabledRole(lockedUser);
        if (verifiedHash == null || !verifiedHash.equals(lockedUser.passwordHash())) {
            throw new FaceAuthException(FaceErrorCode.REAUTH_FAILED);
        }
        var active = templates.lockActive(userId);
        requireActiveSession(session);
        if (active != null) {
            LocalDateTime revokedAt = nowUtcMillis();
            if (templates.revokeActive(userId, active, revokedAt) != 1) throw conflict();
            consents.revokeOutstanding(userId, revokedAt);
        }
        audit.recordInCurrentTx(userId, Event.FACE_REVOKE_SUCCESS, FaceAuthAuditService.REVOKE_PATH);
        return statuses.status(userId, role.roleCode());
    }

    private UserRow lockUser(long userId) {
        var locked = accounts.lockUser(userId);
        if (locked == null || locked.roleId() == null || !"ENABLED".equals(locked.status())) {
            throw new FaceAuthException(FaceErrorCode.FACE_FORBIDDEN);
        }
        return locked;
    }

    private RoleRow lockEnabledRole(UserRow lockedUser) {
        var role = accounts.lockRole(lockedUser.roleId());
        if (role == null || !"ENABLED".equals(role.status())) {
            throw new FaceAuthException(FaceErrorCode.FACE_FORBIDDEN);
        }
        return role;
    }

    private void requireActiveSession(VerifiedSession session) {
        requireUnexpired(session);
        try {
            // Token revocation is independently authoritative; it does not share the user row lock.
            if (revocations.isRevoked(session.jti(), session.issuedAt(), session.expiresAt())) {
                throw new FaceAuthException(FaceErrorCode.AUTH_REQUIRED);
            }
        } catch (RevocationStoreUnavailableException | StrictRedisException failedCheck) {
            throw unavailable();
        }
        requireUnexpired(session);
    }

    private void requireUnexpired(VerifiedSession session) {
        if (session == null || session.jti() == null || session.jti().isBlank() || session.issuedAt() == null
                || session.expiresAt() == null || !clock.instant().isBefore(session.expiresAt())) {
            throw new FaceAuthException(FaceErrorCode.AUTH_REQUIRED);
        }
    }

    private LocalDateTime nowUtcMillis() {
        return LocalDateTime.ofInstant(clock.instant().truncatedTo(ChronoUnit.MILLIS), ZoneOffset.UTC);
    }

    private static FaceAuthException conflict() {
        return new FaceAuthException(FaceErrorCode.TEMPLATE_CONFLICT);
    }

    private static FaceAuthException unavailable() {
        return new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
    }
}
