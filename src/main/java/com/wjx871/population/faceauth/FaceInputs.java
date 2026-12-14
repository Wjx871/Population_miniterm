package com.wjx871.population.faceauth;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.ObjectReader;
import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.util.Set;
import org.springframework.http.HttpHeaders;

final class FaceInputs {
    private static final int LOGIN_CHALLENGE_BODY_LIMIT = 4096;
    private static final ObjectReader LOGIN_CHALLENGE_JSON = new ObjectMapper()
            .readerFor(JsonNode.class)
            .with(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY, DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

    private FaceInputs() {}

    record Reauth(String purpose, String currentPassword, boolean consentAccepted, String consentVersion) {
        @Override public String toString() { return "Reauth[redacted]"; }
    }

    static Reauth reauth(JsonNode body) {
        requireObject(body, Set.of("purpose", "currentPassword", "consentAccepted", "consentVersion"));
        String purpose = text(body, "purpose");
        if (!"ENROLL".equals(purpose) && !"UPDATE".equals(purpose)) throw invalid();
        JsonNode consent = body.get("consentAccepted");
        return new Reauth(purpose, password(body), consent != null && consent.isBoolean() && consent.booleanValue(),
                text(body, "consentVersion"));
    }

    static String revoke(JsonNode body) {
        requireObject(body, Set.of("currentPassword"));
        return password(body);
    }

    static String loginChallenge(HttpServletRequest request) {
        if (request.getContentLengthLong() > LOGIN_CHALLENGE_BODY_LIMIT
                || request.getHeader(HttpHeaders.CONTENT_ENCODING) != null) {
            throw invalid();
        }
        try {
            byte[] bytes = request.getInputStream().readNBytes(LOGIN_CHALLENGE_BODY_LIMIT + 1);
            if (bytes.length > LOGIN_CHALLENGE_BODY_LIMIT) throw invalid();
            JsonNode body = LOGIN_CHALLENGE_JSON.readValue(bytes);
            requireObject(body, Set.of("username"));
            return normalizedUsername(text(body, "username"));
        } catch (IOException ex) {
            throw invalid();
        }
    }

    static String normalizedUsername(String value) {
        String normalized = value == null ? "" : value.trim();
        if (normalized.isBlank() || normalized.codePointCount(0, normalized.length()) > 50
                || value.codePoints().anyMatch(cp -> Character.isISOControl(cp) || (cp >= 0xd800 && cp <= 0xdfff))) {
            throw invalid();
        }
        return normalized;
    }

    private static String password(JsonNode body) {
        String password = text(body, "currentPassword");
        if (password == null || password.isEmpty()) throw invalid();
        return password;
    }

    private static String text(JsonNode body, String name) {
        JsonNode value = body.get(name);
        if (value == null || value.isNull()) return null;
        if (!value.isTextual()) throw invalid();
        return value.textValue();
    }

    private static void requireObject(JsonNode body, Set<String> allowed) {
        if (body == null || !body.isObject()) throw invalid();
        body.fieldNames().forEachRemaining(name -> {
            if (!allowed.contains(name)) throw invalid();
        });
    }

    private static FaceAuthException invalid() { return new FaceAuthException(FaceErrorCode.INVALID_REQUEST); }
}
