package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthAuditService.LOGIN_PATH;

import com.wjx871.population.auth.LoginVO;
import com.wjx871.population.faceauth.challenge.FaceChallengeTxService;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import com.wjx871.population.faceauth.ingress.FaceMultipartValidator;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Key;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService.Scope;
import com.wjx871.population.s2.trace.S2TraceContext;
import jakarta.servlet.http.HttpServletRequest;
import java.util.Arrays;
import lombok.RequiredArgsConstructor;
import lombok.extern.log4j.Log4j2;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/** Login orchestration. The T1 and T2 proxies commit before returning; inference holds neither transaction. */
@Service
@RequiredArgsConstructor
@Log4j2
class FaceLoginService {
    private final FaceAuthProperties properties;
    private final FaceAuthAvailability availability;
    private final FaceMultipartValidator multipart;
    private final FaceRateLimitService limits;
    private final FaceChallengeTxService challenges;
    private final FaceInferenceClient inference;
    private final FaceLoginTxService transactions;
    private final FaceAuthAuditService audit;

    LoginVO login(HttpServletRequest request) {
        requireNonTransactionalCall();
        var upload = multipart.read(request, true, properties.capturePolicy());
        String username = FaceInputs.normalizedUsername(upload.username());
        if (!availability.available()) throw unavailable();
        limits.checkAndIncrement(new Key(Scope.LOGIN_ATTEMPT_IP, FaceLoginChallengeService.remoteAddress(request)),
                new Key(Scope.LOGIN_ATTEMPT_USER, username));

        FaceInferenceResult result = null;
        try {
            var consumed = challenges.consumeLoginChallenge(upload.challengeId(), username);
            var policy = consumed.capturePolicy();
            if (upload.frames().size() > policy.maxFrames()
                    || upload.frames().stream().anyMatch(frame -> frame.length > policy.maxFrameBytes())) {
                throw new FaceAuthException(FaceErrorCode.PAYLOAD_TOO_LARGE);
            }

            requireNonTransactionalCall();
            result = inference.analyze("LOGIN", consumed.action(), upload.frames());
            if (result == null) throw unavailable();
            return transactions.finish(consumed, result, request.getHeader(S2TraceContext.TRACE_HEADER));
        } catch (RuntimeException ex) {
            FaceAuthException response = ex instanceof FaceAuthException face ? face : unavailable();
            failureAudit(response.code());
            throw response;
        } finally {
            if (result != null && result.embedding() != null) Arrays.fill(result.embedding(), 0.0f);
        }
    }

    private void failureAudit(FaceErrorCode code) {
        var event = switch (code) {
            case FACE_SERVICE_UNAVAILABLE -> FaceAuthAuditService.Event.FACE_SERVICE_ERROR;
            default -> FaceAuthAuditService.Event.FACE_LOGIN_FAILED;
        };
        try {
            audit.recordStandalone(null, event, LOGIN_PATH);
        } catch (RuntimeException ex) {
            log.warn("Could not record face login failure audit");
        }
    }

    private static void requireNonTransactionalCall() {
        if (TransactionSynchronizationManager.isActualTransactionActive()) throw unavailable();
    }

    private static FaceAuthException unavailable() {
        return new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
    }
}
