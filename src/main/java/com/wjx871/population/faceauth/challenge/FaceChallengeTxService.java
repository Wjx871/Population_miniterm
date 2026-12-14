package com.wjx871.population.faceauth.challenge;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.wjx871.population.faceauth.FaceAuthException;
import com.wjx871.population.faceauth.FaceAuthProperties;
import com.wjx871.population.faceauth.FaceCapturePolicy;
import com.wjx871.population.faceauth.FaceChallenge;
import com.wjx871.population.faceauth.FaceErrorCode;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** Short challenge transactions, invoked through the Spring proxy. */
@Service
public class FaceChallengeTxService {
    private static final int HASH_BYTES = 32;
    private static final int MAX_CLEANUP_BATCH = 500;
    private static final Pattern CHALLENGE_ID = Pattern.compile("[A-Za-z0-9_-]{43}");
    private static final Pattern VERSION = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._:-]{0,63}");
    private static final Pattern TEMPLATE_VERSION = Pattern.compile(
            "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}");
    private final FaceAuthChallengeMapper mapper;
    private final FaceAuthProperties properties;
    private final ObjectMapper json;
    private final SecureRandom random = new SecureRandom();

    public FaceChallengeTxService(FaceAuthChallengeMapper mapper, FaceAuthProperties properties,
            ObjectMapper json) {
        this.mapper = mapper;
        this.properties = properties;
        this.json = json;
    }

    /** Joins the short reauthentication transaction so the success audit and challenge commit together. */
    @Transactional
    public FaceChallenge issueSelfChallenge(String purpose, Long userId, byte[] sessionJtiSha256,
            String acceptedConsentVersion, String expectedTemplateVersion) {
        if (!validSelfBinding(purpose, userId, sessionJtiSha256)
                || acceptedConsentVersion == null || !VERSION.matcher(acceptedConsentVersion).matches()
                || ("ENROLL".equals(purpose) && expectedTemplateVersion != null)
                || ("UPDATE".equals(purpose) && !validTemplateVersion(expectedTemplateVersion))) {
            throw new IllegalArgumentException("Invalid self challenge binding");
        }
        return issue(purpose, userId, null, sessionJtiSha256.clone(), expectedTemplateVersion,
                acceptedConsentVersion);
    }

    /** The optional account and template are snapshots; missing accounts still get the same response. */
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public FaceChallenge issueLoginChallenge(String username, Long userId, String expectedTemplateVersion) {
        String normalized = normalizeUsername(username);
        if (normalized == null) {
            throw new FaceAuthException(FaceErrorCode.INVALID_REQUEST);
        }
        if ((userId != null && userId <= 0)
                || (expectedTemplateVersion != null
                    && (userId == null || !validTemplateVersion(expectedTemplateVersion)))) {
            throw new IllegalArgumentException("Invalid login challenge binding");
        }
        return issue("LOGIN", userId, normalized, null, expectedTemplateVersion, null);
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, noRollbackFor = FaceAuthException.class)
    public ConsumedFaceChallenge consumeSelfChallenge(String challengeId, String expectedPurpose,
            Long userId, byte[] sessionJtiSha256) {
        byte[] hash = challengeHash(challengeId);
        if (!validSelfBinding(expectedPurpose, userId, sessionJtiSha256)) {
            throw invalid();
        }
        byte[] sessionHash = sessionJtiSha256.clone();
        int updated = mapper.consumeSelf(hash, expectedPurpose, userId, sessionHash);
        if (updated == 0) {
            throw rejected(mapper.existsExpiredSelf(hash, expectedPurpose, userId, sessionHash));
        }
        return readConsumed(hash, updated);
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, noRollbackFor = FaceAuthException.class)
    public ConsumedFaceChallenge consumeLoginChallenge(String challengeId, String username) {
        byte[] hash = challengeHash(challengeId);
        String normalized = normalizeUsername(username);
        // MySQL's username collation can compare distinct strings as equal. Match the exact
        // trim-normalized binding before allowing the guarded UPDATE or disclosing expiry.
        if (normalized == null || !normalized.equals(mapper.selectLoginUsername(hash))) {
            throw invalid();
        }
        int updated = mapper.consumeLogin(hash, normalized);
        if (updated == 0) {
            throw rejected(mapper.existsExpiredLogin(hash, normalized));
        }
        return readConsumed(hash, updated);
    }

    /** Run from one authorized scheduler; retains expired and consumed hashes for the stated window. */
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public CleanupCount cleanupExpiredChallenges(int batchSize, Duration retention) {
        if (batchSize < 1 || batchSize > MAX_CLEANUP_BATCH || retention == null
                || retention.toSeconds() <= 0 || retention.getNano() != 0) {
            throw new IllegalArgumentException("Invalid challenge retention policy");
        }
        int markedExpired = mapper.markExpired(batchSize);
        int purged = mapper.purgeRetained(batchSize, retention.toSeconds());
        return new CleanupCount(markedExpired, purged);
    }

    public record CleanupCount(int markedExpired, int purged) {}

    private FaceChallenge issue(String purpose, Long userId, String username, byte[] sessionHash,
            String templateVersion, String consentVersion) {
        byte[] randomBytes = new byte[HASH_BYTES];
        random.nextBytes(randomBytes);
        String challengeId = Base64.getUrlEncoder().withoutPadding().encodeToString(randomBytes);
        byte[] hash = challengeHash(challengeId);
        String action = random.nextBoolean() ? "TURN_LEFT" : "TURN_RIGHT";
        FaceCapturePolicy capturePolicy = properties.capturePolicy();
        long ttl = properties.getChallengeTtlSeconds();
        final String policyJson;
        try {
            policyJson = json.writeValueAsString(capturePolicy);
        } catch (JsonProcessingException ex) {
            throw unavailable();
        }
        if (mapper.insert(hash, purpose, userId, username, sessionHash, templateVersion, consentVersion,
                action, policyJson, ttl) != 1) {
            throw unavailable();
        }
        LocalDateTime expiresAt = mapper.selectExpiresAt(hash);
        if (expiresAt == null) {
            throw unavailable();
        }
        return new FaceChallenge(challengeId, purpose, action, utc(expiresAt).toEpochMilli(), ttl, capturePolicy);
    }

    private ConsumedFaceChallenge readConsumed(byte[] hash, int updated) {
        if (updated != 1) {
            throw unavailable();
        }
        FaceAuthChallengeMapper.ConsumedRow row = mapper.selectConsumed(hash);
        if (row == null) {
            throw unavailable();
        }
        try {
            FaceCapturePolicy capturePolicy = json.readValue(row.policyJson(), FaceCapturePolicy.class);
            if (capturePolicy == null) {
                throw unavailable();
            }
            return new ConsumedFaceChallenge(row.purpose(), row.action(), capturePolicy,
                    row.userId(), row.username(), row.sessionHash(), row.templateVersion(), row.consentVersion(),
                    utc(row.issuedAt()), utc(row.expiresAt()), utc(row.consumedAt()));
        } catch (JsonProcessingException ex) {
            throw unavailable();
        }
    }

    private static boolean validSelfBinding(String purpose, Long userId, byte[] sessionHash) {
        return ("ENROLL".equals(purpose) || "UPDATE".equals(purpose))
                && userId != null && userId > 0 && sessionHash != null && sessionHash.length == HASH_BYTES;
    }

    private static boolean validTemplateVersion(String version) {
        return version != null && TEMPLATE_VERSION.matcher(version).matches();
    }

    private static String normalizeUsername(String username) {
        if (username == null) {
            return null;
        }
        String normalized = username.trim();
        return normalized.isEmpty() || normalized.codePointCount(0, normalized.length()) > 50 ? null : normalized;
    }

    private static byte[] challengeHash(String challengeId) {
        if (challengeId == null || !CHALLENGE_ID.matcher(challengeId).matches()) {
            throw invalid();
        }
        try {
            return MessageDigest.getInstance("SHA-256").digest(challengeId.getBytes(StandardCharsets.US_ASCII));
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException("SHA-256 is not available");
        }
    }

    private static Instant utc(LocalDateTime value) {
        return value.toInstant(ZoneOffset.UTC);
    }

    private static FaceAuthException rejected(Integer expired) {
        return expired == null ? invalid() : new FaceAuthException(FaceErrorCode.CHALLENGE_EXPIRED);
    }

    private static FaceAuthException invalid() {
        return new FaceAuthException(FaceErrorCode.CHALLENGE_INVALID);
    }

    private static FaceAuthException unavailable() {
        return new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
    }
}
