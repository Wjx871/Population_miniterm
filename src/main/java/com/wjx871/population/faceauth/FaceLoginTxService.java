package com.wjx871.population.faceauth;

import com.wjx871.population.auth.AuthMapper;
import com.wjx871.population.auth.AuthService;
import com.wjx871.population.auth.LoginVO;
import com.wjx871.population.faceauth.FaceAuthAuditService.Event;
import com.wjx871.population.faceauth.FaceAuthTemplateMapper.LoginTemplateRow;
import com.wjx871.population.faceauth.FaceAuthUserLockMapper.LoginUserRow;
import com.wjx871.population.faceauth.FaceAuthUserLockMapper.RoleRow;
import com.wjx871.population.faceauth.challenge.ConsumedFaceChallenge;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService.Binding;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import java.util.Arrays;
import java.util.Objects;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** Login T2 runs only after T1 committed and the private inference call finished. */
@Service
@RequiredArgsConstructor
public class FaceLoginTxService {
    private static final int DIMENSIONS = 128;
    private final FaceAuthUserLockMapper locks;
    private final FaceAuthTemplateMapper templates;
    private final FaceTemplateCryptoService crypto;
    private final FaceAuthProperties properties;
    private final FaceAuthAvailability availability;
    private final AuthMapper accounts;
    private final AuthService auth;
    private final FaceAuthAuditService audit;
    private volatile boolean dummyComparisonCompleted;

    @Transactional(propagation = Propagation.REQUIRES_NEW, isolation = Isolation.READ_COMMITTED)
    public LoginVO finish(ConsumedFaceChallenge consumed, FaceInferenceResult result, String traceHeader) {
        if (consumed == null || !"LOGIN".equals(consumed.purpose()) || consumed.normalizedUsername() == null) {
            throw new FaceAuthException(FaceErrorCode.CHALLENGE_INVALID);
        }
        double threshold = properties.getMatchThreshold();
        if (!(threshold > 0.0 && threshold < 1.0) || result == null || !unitVector(result.embedding())
                || result.modelVersion() == null || result.preprocessVersion() == null || result.policyVersion() == null) {
            throw unavailable();
        }

        LoginUserRow user = locks.lockUserByUsername(consumed.normalizedUsername());
        RoleRow role = user == null || user.roleId() == null ? null : locks.lockRole(user.roleId());
        LoginTemplateRow active = user == null ? null : templates.lockActiveForLogin(user.userId());
        if (!availability.available()) throw unavailable();

        boolean eligible = user != null && consumed.normalizedUsername().equals(user.username())
                && "ENABLED".equals(user.status()) && role != null && "ENABLED".equals(role.status())
                && role.roleCode() != null && !FaceStatusService.restricted(role.roleCode())
                && user.userId().equals(consumed.userId()) && active != null
                && result.modelVersion().equals(active.modelVersion())
                && result.preprocessVersion().equals(active.preprocessVersion())
                && result.policyVersion().equals(active.policyVersion())
                && consumed.expectedTemplateVersion() != null
                && consumed.expectedTemplateVersion().equals(active.templateVersion());

        if (!matches(eligible, user, active, result.embedding(), threshold)) throw rejected();

        // Keep the user, role and template locks through the shared signing and audit path.
        // READ_COMMITTED also keeps this non-locking department/role projection fresh.
        var projection = accounts.selectByUserId(user.userId()).orElse(null);
        if (projection == null || !user.userId().equals(projection.getUserId())
                || !user.username().equals(projection.getUsername()) || !user.roleId().equals(projection.getRoleId())
                || !user.status().equals(projection.getStatus()) || !role.status().equals(projection.getRoleStatus())
                || !Objects.equals(role.roleCode(), projection.getRoleCode())) {
            throw rejected();
        }

        try {
            // Do not return the LoginVO to the HTTP coordinator until the Spring proxy commits T2.
            LoginVO login = auth.issueVerifiedLogin(projection, traceHeader, null);
            audit.recordInCurrentTx(user.userId(), Event.FACE_LOGIN_SUCCESS, FaceAuthAuditService.LOGIN_PATH);
            return login;
        } catch (RuntimeException failure) {
            throw unavailable();
        }
    }

    private boolean matches(boolean eligible, LoginUserRow user, LoginTemplateRow active,
            float[] candidate, double threshold) {
        float[] comparison = eligible
                ? crypto.decrypt(new Binding(user.userId(), active.templateVersion(), active.modelVersion(),
                        active.preprocessVersion(), active.policyVersion()), active.payload())
                : crypto.decryptDummy();
        try {
            double score = cosine(comparison, candidate);
            if (!eligible) {
                // A visible volatile write consumes the comparison without retaining a score or honoring it.
                // This equalizes crypto work, not database or network timing.
                dummyComparisonCompleted = Double.isFinite(score);
                return false;
            }
            return Double.isFinite(score) && score >= threshold;
        } finally {
            Arrays.fill(comparison, 0.0f);
        }
    }

    private static boolean unitVector(float[] vector) {
        if (vector == null || vector.length != DIMENSIONS) return false;
        double sum = 0.0;
        for (float value : vector) {
            if (!Float.isFinite(value)) return false;
            sum += (double) value * value;
        }
        double norm = Math.sqrt(sum);
        return norm >= 0.999 && norm <= 1.001;
    }

    private static double cosine(float[] reference, float[] candidate) {
        double dot = 0.0;
        double refNormSquared = 0.0;
        double candidateNormSquared = 0.0;
        for (int i = 0; i < DIMENSIONS; i++) {
            double r = reference[i];
            double c = candidate[i];
            dot += r * c;
            refNormSquared += r * r;
            candidateNormSquared += c * c;
        }
        return dot / Math.sqrt(refNormSquared * candidateNormSquared);
    }

    private static FaceAuthException rejected() {
        return new FaceAuthException(FaceErrorCode.FACE_AUTH_FAILED);
    }

    private static FaceAuthException unavailable() {
        return new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
    }
}
