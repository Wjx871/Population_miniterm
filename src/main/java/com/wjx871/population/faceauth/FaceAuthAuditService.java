package com.wjx871.population.faceauth;

import com.wjx871.population.audit.OperationLog;
import com.wjx871.population.audit.OperationLogMapper;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

@Service
@RequiredArgsConstructor
public class FaceAuthAuditService {
    private final OperationLogMapper mapper;

    public enum Event {
        FACE_REAUTH_SUCCESS(true), FACE_REAUTH_FAILED(false),
        FACE_ENROLL_SUCCESS(true), FACE_ENROLL_FAILED(false),
        FACE_UPDATE_SUCCESS(true), FACE_UPDATE_FAILED(false),
        FACE_REVOKE_SUCCESS(true), FACE_REVOKE_FAILED(false),
        FACE_LOGIN_SUCCESS(true), FACE_LOGIN_FAILED(false),
        FACE_RATE_LIMITED(false), FACE_SERVICE_ERROR(false);

        private final boolean success;

        Event(boolean success) { this.success = success; }
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void recordInCurrentTx(Long userId, Event event) {
        insert(userId, event);
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void recordStandalone(Long userId, Event event) {
        insert(userId, event);
    }

    private void insert(Long userId, Event event) {
        var log = OperationLog.builder().userId(userId).moduleName("FACE_AUTH")
                .operationType(event.name()).operationResult(event.success ? "SUCCESS" : "FAILED")
                .requestPath("/api/me/face/reauth").requestMethod("POST");
        if (event != Event.FACE_REAUTH_SUCCESS && event != Event.FACE_REAUTH_FAILED) {
            log.requestPath(null).requestMethod(null);
        }
        if (mapper.insert(log.build()) != 1) {
            throw new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        }
    }
}
