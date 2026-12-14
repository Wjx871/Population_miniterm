package com.wjx871.population.faceauth.challenge;

import com.wjx871.population.faceauth.FaceCapturePolicy;
import java.time.Instant;

/** Immutable T1 output used after the consume transaction has committed. */
public record ConsumedFaceChallenge(String purpose, String action, FaceCapturePolicy capturePolicy,
        Long userId, String normalizedUsername, byte[] sessionJtiSha256, String expectedTemplateVersion,
        String acceptedConsentVersion, Instant issuedAt, Instant expiresAt, Instant consumedAt) {

    public ConsumedFaceChallenge {
        sessionJtiSha256 = sessionJtiSha256 == null ? null : sessionJtiSha256.clone();
    }

    @Override
    public byte[] sessionJtiSha256() {
        return sessionJtiSha256 == null ? null : sessionJtiSha256.clone();
    }

    @Override
    public String toString() {
        return "ConsumedFaceChallenge[redacted]";
    }
}
