package com.wjx871.population.faceauth.ratelimit;

import com.wjx871.population.faceauth.FaceAuthException;
import com.wjx871.population.faceauth.FaceErrorCode;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitMapper.Window;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.time.Duration;
import java.time.LocalDateTime;
import java.util.Arrays;
import java.util.Base64;
import java.util.EnumSet;
import java.util.List;
import javax.crypto.Mac;
import javax.crypto.SecretKey;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

/** Primary-only limiter. Do not invoke from a replica-routed entry point. */
@Service
public class FaceRateLimitService {
    private static final String HMAC = "HmacSHA256";
    private static final byte[] DOMAIN = "face-auth/rate-limit/v1\0".getBytes(StandardCharsets.US_ASCII);
    private static final int MAX_CLEANUP_ROWS = 500;

    private final FaceRateLimitMapper mapper;
    private final TransactionTemplate transaction;
    private final SecretKey key;

    public FaceRateLimitService(FaceRateLimitMapper mapper, PlatformTransactionManager transactionManager,
                                @Value("${face.auth.rate-limit.key:${FACE_RATE_LIMIT_KEY:}}") String material) {
        this.mapper = mapper;
        this.key = loadKey(material);
        this.transaction = new TransactionTemplate(transactionManager);
        transaction.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        transaction.setTimeout(5);
    }

    public boolean hasKey() {
        return key != null;
    }

    public void checkAndIncrement(Scope scope, String subject) {
        checkAndIncrement(new Key(scope, subject));
    }

    /** Reserve an attempt before password verification, challenge issuance or expensive work. */
    public void checkAndIncrement(Key... requests) {
        long retryAfter;
        try {
            if (!hasKey() || requests == null || requests.length == 0 || requests.length > Scope.values().length) {
                throw new IllegalArgumentException();
            }
            Bucket[] buckets = new Bucket[requests.length];
            EnumSet<Scope> unique = EnumSet.noneOf(Scope.class);
            for (int i = 0; i < requests.length; i++) {
                Key request = requests[i];
                if (request == null || request.scope == null || !unique.add(request.scope)
                        || request.subject == null || request.subject.isBlank() || request.subject.length() > 512) {
                    throw new IllegalArgumentException();
                }
                buckets[i] = new Bucket(request.scope, digest(request));
            }
            Arrays.sort(buckets, (a, b) -> Arrays.compareUnsigned(a.digest, b.digest));
            retryAfter = transaction.execute(status -> reserve(buckets));
        } catch (GeneralSecurityException | RuntimeException failure) {
            throw unavailable();
        }
        // The first denial commits its cooldown; later denials do not extend it.
        if (retryAfter > 0) {
            throw new FaceAuthException(FaceErrorCode.RATE_LIMITED, retryAfter);
        }
    }

    private long reserve(Bucket[] buckets) {
        Window[] windows = new Window[buckets.length];
        for (int i = 0; i < buckets.length; i++) {
            Bucket bucket = buckets[i];
            mapper.ensureRow(bucket.digest, bucket.scope.windowSeconds);
            Window window = mapper.lockRow(bucket.digest);
            if (window == null) {
                throw new IllegalStateException();
            }
            windows[i] = window;
        }
        LocalDateTime now = mapper.databaseNow();
        LocalDateTime blockedUntil = now;
        for (int i = 0; i < buckets.length; i++) {
            Bucket bucket = buckets[i];
            Window window = windows[i];
            if (window.lockedUntil() != null && window.lockedUntil().isAfter(now)) {
                blockedUntil = latest(blockedUntil, window.lockedUntil());
            } else if (window.windowEndsAt().isAfter(now) && window.attemptCount() >= bucket.scope.limit) {
                LocalDateTime lockEnd = latest(window.windowEndsAt(), now.plusSeconds(bucket.scope.cooldownSeconds));
                save(bucket, new Window(window.windowStart(), window.windowEndsAt(), window.attemptCount(),
                        lockEnd, lockEnd));
                blockedUntil = latest(blockedUntil, lockEnd);
            }
        }
        if (blockedUntil.isAfter(now)) {
            // A blocked IP or account cannot create retained buckets for unused counterpart subjects.
            for (int i = 0; i < buckets.length; i++) {
                if (windows[i].attemptCount() == 0 && windows[i].lockedUntil() == null
                        && mapper.deleteUnused(buckets[i].digest) != 1) {
                    throw new IllegalStateException();
                }
            }
            long millis = Duration.between(now, blockedUntil).toMillis();
            return Math.max(1, (millis + 999) / 1000);
        }
        for (int i = 0; i < buckets.length; i++) {
            Bucket bucket = buckets[i];
            Window window = windows[i];
            boolean open = window.attemptCount() > 0 && window.windowEndsAt().isAfter(now);
            LocalDateTime start = open ? window.windowStart() : now;
            LocalDateTime end = open ? window.windowEndsAt() : now.plusSeconds(bucket.scope.windowSeconds);
            save(bucket, new Window(start, end, open ? window.attemptCount() + 1 : 1, null, end));
        }
        return 0;
    }

    private void save(Bucket bucket, Window window) {
        if (mapper.updateWindow(bucket.digest, window) != 1) {
            throw new IllegalStateException();
        }
    }

    public int cleanupExpired(int maxRows) {
        if (maxRows < 1 || maxRows > MAX_CLEANUP_ROWS) {
            throw new IllegalArgumentException("maxRows must be between 1 and 500");
        }
        try {
            return transaction.execute(status -> {
                LocalDateTime now = mapper.databaseNow();
                List<byte[]> digests = mapper.findExpiredDigests(now, maxRows);
                digests.sort(Arrays::compareUnsigned);
                int deleted = 0;
                for (byte[] digest : digests) {
                    // Recheck the current row under its write lock; an intervening attempt may have reset it.
                    deleted += mapper.deleteIfExpired(digest, now);
                }
                return deleted;
            });
        } catch (RuntimeException failure) {
            throw unavailable();
        }
    }

    private byte[] digest(Key request) throws GeneralSecurityException {
        Mac mac = Mac.getInstance(HMAC);
        mac.init(key);
        mac.update(DOMAIN);
        mac.update(request.scope.name().getBytes(StandardCharsets.US_ASCII));
        mac.update((byte) 0);
        return mac.doFinal(request.subject.getBytes(StandardCharsets.UTF_8));
    }

    private static LocalDateTime latest(LocalDateTime a, LocalDateTime b) {
        return a.isAfter(b) ? a : b;
    }

    private static SecretKey loadKey(String material) {
        if (material == null || (material.length() != 43 && material.length() != 44)) {
            return null;
        }
        try {
            byte[] raw = Base64.getDecoder().decode(material);
            try {
                return raw.length == 32 ? new SecretKeySpec(raw, HMAC) : null;
            } finally {
                Arrays.fill(raw, (byte) 0);
            }
        } catch (IllegalArgumentException invalidKey) {
            return null;
        }
    }

    private static FaceAuthException unavailable() {
        return new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
    }

    /** Provisional R03 policy for the isolated shell, pending team review for real use. */
    public enum Scope {
        REAUTH_USER(5), REVOKE_USER(5), LOGIN_CHALLENGE_IP(30), LOGIN_CHALLENGE_USER(10),
        LOGIN_ATTEMPT_IP(20), LOGIN_ATTEMPT_USER(5);

        private final int limit;
        private final int windowSeconds = 60;
        private final int cooldownSeconds = 60;

        Scope(int limit) { this.limit = limit; }
    }

    /** Callers supply canonical subjects; never pass a client-controlled forwarded IP header. */
    public record Key(Scope scope, String subject) {
        @Override public String toString() { return "Key[scope=" + scope + "]"; }
    }

    private record Bucket(Scope scope, byte[] digest) {}
}
