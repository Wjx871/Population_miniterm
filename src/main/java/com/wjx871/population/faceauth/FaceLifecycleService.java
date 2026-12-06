package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthAuditService.ENROLL_PATH;
import static com.wjx871.population.faceauth.FaceAuthAuditService.REVOKE_PATH;
import static com.wjx871.population.faceauth.FaceAuthAuditService.UPDATE_PATH;

import com.wjx871.population.auth.AuthMapper;
import com.wjx871.population.cache.StrictRedisException;
import com.wjx871.population.faceauth.challenge.FaceChallengeTxService;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import com.wjx871.population.faceauth.ingress.FaceMultipartValidator.Upload;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService;
import com.wjx871.population.security.AuthenticatedUser;
import com.wjx871.population.security.JwtAuthenticationFilter.VerifiedSession;
import com.wjx871.population.security.RevocationStoreUnavailableException;
import com.wjx871.population.security.TokenRevocationService;
import java.time.Clock;
import java.util.Arrays;
import lombok.RequiredArgsConstructor;
import lombok.extern.log4j.Log4j2;
import org.springframework.dao.DataAccessException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.TransactionException;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/** Coordinates independent transaction boundaries; HTTP and password checks hold no transaction. */
@Service
@RequiredArgsConstructor
@Log4j2
class FaceLifecycleService {
    private final FaceAuthAvailability availability;
    private final FaceChallengeTxService challenges;
    private final FaceInferenceClient inference;
    private final FaceLifecycleTxService transactions;
    private final FaceAuthAuditService audit;
    private final FaceRateLimitService limits;
    private final AuthMapper users;
    private final PasswordEncoder passwords;
    private final TokenRevocationService revocations;
    private final Clock clock;

    FaceStatus submit(AuthenticatedUser user, VerifiedSession session, String purpose, Upload upload) {
        requireNonTransactionalCall();
        boolean enrollment = "ENROLL".equals(purpose);
        if (!enrollment && !"UPDATE".equals(purpose)) throw new FaceAuthException(FaceErrorCode.INVALID_REQUEST);
        if (FaceStatusService.restricted(user.roleCode())) throw new FaceAuthException(FaceErrorCode.FACE_FORBIDDEN);
        if (!availability.available()) throw new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        String path = enrollment ? ENROLL_PATH : UPDATE_PATH;
        var failure = enrollment ? FaceAuthAuditService.Event.FACE_ENROLL_FAILED : FaceAuthAuditService.Event.FACE_UPDATE_FAILED;
        FaceInferenceResult result = null;
        try {
            var consumed = challenges.consumeSelfChallenge(upload.challengeId(), purpose, user.userId(),
                    FaceSessionBinding.hashJti(session));
            if (upload.frames().size() > consumed.capturePolicy().maxFrames()
                    || upload.frames().stream().anyMatch(frame -> frame.length > consumed.capturePolicy().maxFrameBytes())) {
                throw new FaceAuthException(FaceErrorCode.PAYLOAD_TOO_LARGE);
            }
            result = inference.analyze(purpose, consumed.action(), upload.frames());
            if (result == null) throw new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
            return transactions.storeTemplate(user, session, consumed, result);
        } catch (RuntimeException e) {
            failureAudit(user.userId(), failure, path);
            throw normalize(e);
        } finally {
            if (result != null && result.embedding() != null) Arrays.fill(result.embedding(), 0.0f);
        }
    }

    FaceStatus revoke(AuthenticatedUser user, VerifiedSession session, String password) {
        requireNonTransactionalCall();
        try {
            limits.checkAndIncrement(FaceRateLimitService.Scope.REVOKE_USER, user.userId().toString());
            var latest = users.selectByUserId(user.userId()).orElse(null);
            if (latest == null || !"ENABLED".equals(latest.getStatus()) || !"ENABLED".equals(latest.getRoleStatus())) {
                throw new FaceAuthException(FaceErrorCode.FACE_FORBIDDEN);
            }
            String verifiedHash = latest.getPasswordHash();
            if (!passwords.matches(password, verifiedHash)) throw new FaceAuthException(FaceErrorCode.REAUTH_FAILED);
            if (!session.expiresAt().isAfter(clock.instant())
                    || revocations.isRevoked(session.jti(), session.issuedAt(), session.expiresAt())) {
                throw new FaceAuthException(FaceErrorCode.AUTH_REQUIRED);
            }
            return transactions.revoke(user, session, verifiedHash);
        } catch (RuntimeException e) {
            failureAudit(user.userId(), FaceAuthAuditService.Event.FACE_REVOKE_FAILED, REVOKE_PATH);
            throw normalize(e);
        }
    }

    private void failureAudit(long userId, FaceAuthAuditService.Event event, String path) {
        try {
            audit.recordStandalone(userId, event, path);
        } catch (RuntimeException ignored) {
            // The failed attempt cannot replace the real error with an audit-store error or raw exception.
            log.warn("Could not record face lifecycle failure audit");
        }
    }

    private static RuntimeException normalize(RuntimeException e) {
        if (e instanceof DataAccessException || e instanceof TransactionException
                || e instanceof RevocationStoreUnavailableException || e instanceof StrictRedisException) {
            return new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        }
        return e;
    }

    private static void requireNonTransactionalCall() {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        }
    }
}
