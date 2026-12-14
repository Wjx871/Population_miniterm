package com.wjx871.population.faceauth;

import com.wjx871.population.auth.AuthMapper;
import com.wjx871.population.cache.StrictRedisException;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService;
import com.wjx871.population.security.AuthenticatedUser;
import com.wjx871.population.security.JwtAuthenticationFilter.VerifiedSession;
import com.wjx871.population.security.RevocationStoreUnavailableException;
import com.wjx871.population.security.TokenRevocationService;
import lombok.RequiredArgsConstructor;
import org.springframework.dao.DataAccessException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.TransactionException;

@Service
@RequiredArgsConstructor
class FaceReauthService {
    private final AuthMapper users;
    private final PasswordEncoder passwords;
    private final FaceAuthProperties properties;
    private final FaceAuthAvailability availability;
    private final FaceRateLimitService limits;
    private final FaceAuthAuditService audit;
    private final FaceReauthIssuer issuer;
    private final TokenRevocationService revocations;

    FaceChallenge reauth(AuthenticatedUser user, VerifiedSession session, FaceInputs.Reauth body) {
        if (FaceStatusService.restricted(user.roleCode())) {
            throw new FaceAuthException(FaceErrorCode.FACE_FORBIDDEN);
        }
        if (!availability.available()) {
            throw new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        }
        validateConsent(body, properties);

        try {
            // Reserve before bcrypt; concurrent invalid requests cannot overrun the shared budget.
            limits.checkAndIncrement(FaceRateLimitService.Scope.REAUTH_USER, user.userId().toString());
            var latest = users.selectByUserId(user.userId()).orElse(null);
            if (latest == null || !"ENABLED".equals(latest.getStatus()) || !"ENABLED".equals(latest.getRoleStatus())) {
                throw new FaceAuthException(FaceErrorCode.FACE_FORBIDDEN);
            }
            if (FaceStatusService.restricted(latest.getRoleCode())) {
                throw new FaceAuthException(FaceErrorCode.FACE_FORBIDDEN);
            }
            if (!passwords.matches(body.currentPassword(), latest.getPasswordHash())) {
                audit.recordStandalone(user.userId(), FaceAuthAuditService.Event.FACE_REAUTH_FAILED);
                throw new FaceAuthException(FaceErrorCode.REAUTH_FAILED);
            }
            if (revocations.isRevoked(session.jti(), session.issuedAt(), session.expiresAt())) {
                throw new FaceAuthException(FaceErrorCode.AUTH_REQUIRED);
            }
            if (!availability.readyForCapture()) {
                throw new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
            }
            return issuer.issue(user.userId(), FaceSessionBinding.hashJti(session), body.purpose(), body.consentVersion());
        } catch (DataAccessException | TransactionException | RevocationStoreUnavailableException | StrictRedisException e) {
            throw new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        }
    }

    static void validateConsent(FaceInputs.Reauth body, FaceAuthProperties properties) {
        if (!body.consentAccepted()) throw new FaceAuthException(FaceErrorCode.CONSENT_REQUIRED);
        if (!properties.getConsentVersion().equals(body.consentVersion())) {
            throw new FaceAuthException(FaceErrorCode.CONSENT_CHANGED);
        }
    }
}
