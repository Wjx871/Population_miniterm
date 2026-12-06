package com.wjx871.population.faceauth;

import java.util.Objects;

/** Carries only public, stable information; never retain request data or provider messages. */
public final class FaceAuthException extends RuntimeException {
    private final FaceErrorCode code;
    private final Long retryAfterSeconds;

    public FaceAuthException(FaceErrorCode code) {
        this(code, null);
    }

    public FaceAuthException(FaceErrorCode code, long retryAfterSeconds) {
        this(code, Long.valueOf(retryAfterSeconds));
    }

    private FaceAuthException(FaceErrorCode code, Long retryAfterSeconds) {
        super(Objects.requireNonNull(code).message());
        if (retryAfterSeconds != null && (code != FaceErrorCode.RATE_LIMITED || retryAfterSeconds < 1)) {
            throw new IllegalArgumentException("Retry delay requires a positive rate limit duration");
        }
        this.code = code;
        this.retryAfterSeconds = retryAfterSeconds;
    }

    public FaceErrorCode code() {
        return code;
    }

    public Long retryAfterSeconds() {
        return retryAfterSeconds;
    }
}
