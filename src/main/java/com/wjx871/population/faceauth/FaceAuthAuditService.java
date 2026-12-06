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
    static final String REAUTH_PATH = "/api/me/face/reauth";
    static final String ENROLL_PATH = "/api/me/face/enroll";
    static final String UPDATE_PATH = "/api/me/face/template/update";
    static final String REVOKE_PATH = "/api/me/face/revoke";
    private static final String LOGIN_PATH = "/api/auth/face/login";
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
        insert(userId, event, pathFor(event));
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void recordInCurrentTx(Long userId, Event event, String path) {
        insert(userId, event, verifiedPath(event, path));
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void recordStandalone(Long userId, Event event) {
        insert(userId, event, pathFor(event));
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void recordStandalone(Long userId, Event event, String path) {
        insert(userId, event, verifiedPath(event, path));
    }

    private void insert(Long userId, Event event, String path) {
        var log = OperationLog.builder().userId(userId).moduleName("FACE_AUTH").operationType(event.name())
                .operationResult(event.success ? "SUCCESS" : "FAILED").requestPath(path)
                .requestMethod(path == null ? null : "POST").build();
        if (mapper.insert(log) != 1) {
            throw new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        }
    }

    private static String pathFor(Event event) {
        return switch (event) {
            case FACE_REAUTH_SUCCESS, FACE_REAUTH_FAILED -> REAUTH_PATH;
            case FACE_ENROLL_SUCCESS, FACE_ENROLL_FAILED -> ENROLL_PATH;
            case FACE_UPDATE_SUCCESS, FACE_UPDATE_FAILED -> UPDATE_PATH;
            case FACE_REVOKE_SUCCESS, FACE_REVOKE_FAILED -> REVOKE_PATH;
            case FACE_LOGIN_SUCCESS, FACE_LOGIN_FAILED -> LOGIN_PATH;
            case FACE_RATE_LIMITED, FACE_SERVICE_ERROR -> null;
        };
    }

    private static String verifiedPath(Event event, String path) {
        String known = pathFor(event);
        if (known != null ? known.equals(path)
                : REAUTH_PATH.equals(path) || ENROLL_PATH.equals(path) || UPDATE_PATH.equals(path)
                        || REVOKE_PATH.equals(path) || LOGIN_PATH.equals(path)) {
            return path;
        }
        throw new IllegalArgumentException("Invalid face audit operation");
    }
}
