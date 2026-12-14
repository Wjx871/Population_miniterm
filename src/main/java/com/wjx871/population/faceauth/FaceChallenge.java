package com.wjx871.population.faceauth;

public record FaceChallenge(String challengeId, String purpose, String action, long expiresAt,
        long expiresIn, FaceCapturePolicy capturePolicy) {
    @Override
    public String toString() { return "FaceChallenge[redacted]"; }
}
