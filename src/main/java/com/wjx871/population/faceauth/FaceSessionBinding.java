package com.wjx871.population.faceauth;

import static com.wjx871.population.security.JwtAuthenticationFilter.VERIFIED_SESSION_ATTRIBUTE;

import com.wjx871.population.security.JwtAuthenticationFilter.VerifiedSession;
import jakarta.servlet.http.HttpServletRequest;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

public final class FaceSessionBinding {
    private FaceSessionBinding() {}

    public static VerifiedSession require(HttpServletRequest request) {
        if (request.getAttribute(VERIFIED_SESSION_ATTRIBUTE) instanceof VerifiedSession session) {
            return session;
        }
        throw new FaceAuthException(FaceErrorCode.AUTH_REQUIRED);
    }

    public static byte[] hashJti(VerifiedSession session) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(session.jti().getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("SHA-256 unavailable");
        }
    }
}
