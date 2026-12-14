package com.wjx871.population.faceauth;

import com.wjx871.population.security.AuthenticatedUser;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import lombok.RequiredArgsConstructor;
import org.springframework.dao.DataAccessException;
import org.springframework.stereotype.Service;

@Service
@RequiredArgsConstructor
class FaceStatusService {
    private final FaceAuthTemplateMapper templates;
    private final FaceAuthProperties properties;
    private final FaceAuthAvailability availability;

    FaceStatus status(AuthenticatedUser user) {
        return status(user.userId(), user.roleCode(), availability.readyForCapture());
    }

    FaceStatus status(long userId, String roleCode) {
        // Transactional write receipts, including revocation, must not call the inference service.
        return status(userId, roleCode, availability.available());
    }

    private FaceStatus status(long userId, String roleCode, boolean available) {
        boolean restricted = restricted(roleCode);
        try {
            var row = templates.selectStatus(userId);
            if (row == null) {
                return FaceStatus.of(FaceStatus.TemplateStatus.NOT_ENROLLED, null, null, null,
                        null, restricted, available, properties.consent());
            }
            return FaceStatus.of(FaceStatus.TemplateStatus.valueOf(row.status()), epochMs(row.enrolledAt()),
                    epochMs(row.updatedAt()), epochMs(row.revokedAt()), row.templateVersion(),
                    restricted, available, properties.consent());
        } catch (DataAccessException e) {
            throw new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        }
    }

    static boolean restricted(String roleCode) {
        return "SYSTEM_ADMIN".equals(roleCode);
    }

    private static Long epochMs(LocalDateTime time) {
        return time == null ? null : time.toInstant(ZoneOffset.UTC).toEpochMilli();
    }
}
