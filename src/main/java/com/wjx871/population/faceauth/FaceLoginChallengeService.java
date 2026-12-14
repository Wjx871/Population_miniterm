package com.wjx871.population.faceauth;

import com.wjx871.population.faceauth.challenge.FaceChallengeTxService;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Key;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Scope;
import jakarta.servlet.http.HttpServletRequest;
import lombok.RequiredArgsConstructor;
import org.springframework.dao.DataAccessException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.TransactionException;

@Service
@RequiredArgsConstructor
class FaceLoginChallengeService {
    private final FaceAuthAvailability availability;
    private final FaceRateLimitService limits;
    private final FaceLoginChallengeSnapshotMapper snapshots;
    private final FaceChallengeTxService challenges;

    public FaceChallenge issue(String normalizedUsername, HttpServletRequest request) {
        if (!availability.available()) throw unavailable();
        limits.checkAndIncrement(new Key(Scope.LOGIN_CHALLENGE_IP, remoteAddress(request)),
                new Key(Scope.LOGIN_CHALLENGE_USER, normalizedUsername));

        try {
            var snapshot = snapshots.findActiveSnapshot(normalizedUsername);
            // A database collation alias is not a separate eligible login name or rate-limit bucket.
            if (snapshot == null || !normalizedUsername.equals(snapshot.username())
                    || !"ENABLED".equals(snapshot.userStatus()) || !"ENABLED".equals(snapshot.roleStatus())
                    || snapshot.roleCode() == null || FaceStatusService.restricted(snapshot.roleCode())
                    || snapshot.templateVersion() == null || snapshot.templateVersion().isBlank()) {
                throw new FaceAuthException(FaceErrorCode.FACE_LOGIN_INELIGIBLE);
            }
            if (!availability.readyForCapture()) throw unavailable();
            return challenges.issueLoginChallenge(normalizedUsername, snapshot.userId(),
                    snapshot.templateVersion());
        } catch (DataAccessException | TransactionException ex) {
            throw unavailable();
        }
    }

    static String remoteAddress(HttpServletRequest request) {
        // Use the servlet connection address, never Forwarded or X-Forwarded-* supplied by the caller.
        String address = request.getRemoteAddr();
        if (address == null || address.isBlank()) {
            throw new FaceAuthException(FaceErrorCode.INVALID_REQUEST);
        }
        return address.trim();
    }

    private static FaceAuthException unavailable() {
        return new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
    }
}
