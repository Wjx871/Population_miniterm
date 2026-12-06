package com.wjx871.population.faceauth;

import com.fasterxml.jackson.annotation.JsonInclude;

@JsonInclude(JsonInclude.Include.ALWAYS)
public record FaceStatus(TemplateStatus status, Long enrolledAt, Long updatedAt, Long revokedAt,
        String templateVersion, boolean roleRestricted, boolean faceServiceAvailable, boolean canEnroll,
        boolean canUpdate, boolean canRevoke, Consent consent) {

    public enum TemplateStatus { NOT_ENROLLED, ACTIVE, REVOKED }

    public record Consent(String version, String text) {}

    public static FaceStatus of(TemplateStatus status, Long enrolledAt, Long updatedAt, Long revokedAt,
            String templateVersion, boolean restricted, boolean available, Consent consent) {
        boolean active = status == TemplateStatus.ACTIVE;
        return new FaceStatus(status, active ? enrolledAt : null, active ? updatedAt : null,
                status == TemplateStatus.REVOKED ? revokedAt : null, active ? templateVersion : null,
                restricted, available, !restricted && available && !active,
                !restricted && available && active, active, consent);
    }
}
