package com.wjx871.population.faceauth.challenge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.wjx871.population.faceauth.FaceAuthException;
import com.wjx871.population.faceauth.FaceChallenge;
import com.wjx871.population.faceauth.FaceErrorCode;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.util.Arrays;
import java.util.Base64;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

@SpringBootTest(properties = {
        "population.datasource.replica.enabled=false",
        "population.redis.enabled=false",
        "population.scheduling.enabled=false",
        "face.auth.target-frames=8",
        "face.auth.capture-interval-ms=750"
})
class FaceChallengeTxServiceTest {
    private static final String TEMPLATE_VERSION = "6cb643f4-4e91-4963-9d8e-ef1a1ba419ad";
    private static final String CONSENT = "test-consent";
    private static final byte[] SESSION = session(5);
    private static final LocalDateTime OLD = LocalDateTime.of(2000, 1, 1, 0, 0);

    @Autowired FaceChallengeTxService service;
    @Autowired JdbcTemplate jdbc;
    @Autowired PlatformTransactionManager transactionManager;

    @BeforeEach
    void clearChallengeRows() {
        jdbc.update("DELETE FROM face_challenge");
    }

    @Test
    void selfChallengePersistsHashAndReturnsSnapshotOnlyAfterMatchedConsume() {
        FaceChallenge challenge = service.issueSelfChallenge("UPDATE", 1L, SESSION, CONSENT, TEMPLATE_VERSION);
        assertThat(challenge.challengeId()).matches("[A-Za-z0-9_-]{43}");
        assertThat(Base64.getUrlDecoder().decode(challenge.challengeId())).hasSize(32);
        assertThat(jdbc.queryForObject("SELECT challenge_id_hash FROM face_challenge", byte[].class))
                .isEqualTo(hash(challenge.challengeId()));
        assertThat(challenge.action()).isIn("TURN_LEFT", "TURN_RIGHT");
        assertThat(challenge.capturePolicy().targetFrames()).isEqualTo(8);
        assertThat(challenge.capturePolicy().captureIntervalMs()).isEqualTo(750);
        assertThat(challenge.capturePolicy().maxFrames()).isEqualTo(8);
        assertThat(challenge.expiresIn()).isEqualTo(120);
        assertThat(Instant.ofEpochMilli(challenge.expiresAt())).isAfter(Instant.now().plusSeconds(110));

        assertCode(() -> service.consumeSelfChallenge(challenge.challengeId(), "ENROLL", 1L, SESSION),
                FaceErrorCode.CHALLENGE_INVALID);
        assertCode(() -> service.consumeSelfChallenge(challenge.challengeId(), "UPDATE", 2L, SESSION),
                FaceErrorCode.CHALLENGE_INVALID);
        assertCode(() -> service.consumeSelfChallenge(challenge.challengeId(), "UPDATE", 1L, session(6)),
                FaceErrorCode.CHALLENGE_INVALID);
        assertCode(() -> service.consumeLoginChallenge(challenge.challengeId(), "viewer"),
                FaceErrorCode.CHALLENGE_INVALID);
        assertThat(status(challenge)).isEqualTo("ISSUED");

        ConsumedFaceChallenge snapshot = service.consumeSelfChallenge(challenge.challengeId(), "UPDATE", 1L, SESSION);
        assertThat(snapshot.purpose()).isEqualTo("UPDATE");
        assertThat(snapshot.action()).isEqualTo(challenge.action());
        assertThat(snapshot.capturePolicy()).isEqualTo(challenge.capturePolicy());
        assertThat(snapshot.userId()).isEqualTo(1L);
        assertThat(snapshot.normalizedUsername()).isNull();
        assertThat(snapshot.expectedTemplateVersion()).isEqualTo(TEMPLATE_VERSION);
        assertThat(snapshot.acceptedConsentVersion()).isEqualTo(CONSENT);
        assertThat(snapshot.expiresAt().toEpochMilli()).isEqualTo(challenge.expiresAt());
        assertThat(snapshot.expiresAt()).isEqualTo(snapshot.issuedAt().plusSeconds(120));
        assertThat(snapshot.consumedAt()).isBetween(snapshot.issuedAt(), snapshot.expiresAt());
        assertThat(snapshot.sessionJtiSha256()).isEqualTo(SESSION);
        snapshot.sessionJtiSha256()[0] = 0;
        assertThat(snapshot.sessionJtiSha256()).isEqualTo(SESSION);
        assertThat(status(challenge)).isEqualTo("CONSUMED");
        assertCode(() -> service.consumeSelfChallenge(challenge.challengeId(), "UPDATE", 1L, SESSION),
                FaceErrorCode.CHALLENGE_INVALID);
    }

    @Test
    void unknownLoginChallengeUsesTrimAndStillAllowsTheT1Transition() {
        FaceChallenge unknown = service.issueLoginChallenge("  fixture-no-account\t", null, null);
        FaceChallenge known = service.issueLoginChallenge(" viewer ", 1L, TEMPLATE_VERSION);
        assertThat(unknown.capturePolicy()).isEqualTo(known.capturePolicy());
        assertThat(unknown.expiresIn()).isEqualTo(known.expiresIn());
        assertThat(unknown.action()).isIn("TURN_LEFT", "TURN_RIGHT");
        assertCode(() -> service.consumeLoginChallenge(unknown.challengeId(), "viewer"),
                FaceErrorCode.CHALLENGE_INVALID);
        assertCode(() -> service.consumeLoginChallenge(known.challengeId(), "Viewer"),
                FaceErrorCode.CHALLENGE_INVALID);
        assertThat(status(known)).isEqualTo("ISSUED");
        var unknownSnapshot = service.consumeLoginChallenge(unknown.challengeId(), " fixture-no-account ");
        var knownSnapshot = service.consumeLoginChallenge(known.challengeId(), "viewer");
        assertThat(unknownSnapshot.userId()).isNull();
        assertThat(unknownSnapshot.sessionJtiSha256()).isNull();
        assertThat(unknownSnapshot.acceptedConsentVersion()).isNull();
        assertThat(unknownSnapshot.expectedTemplateVersion()).isNull();
        assertThat(unknownSnapshot.normalizedUsername()).isEqualTo("fixture-no-account");
        assertThat(knownSnapshot.userId()).isEqualTo(1L);
        assertThat(knownSnapshot.expectedTemplateVersion()).isEqualTo(TEMPLATE_VERSION);
    }

    @Test
    void onlyMatchingExpiredRowsReturnGoneAndCleanupStaysBounded() {
        FaceChallenge oldest = service.issueSelfChallenge("ENROLL", 1L, SESSION, CONSENT, null);
        FaceChallenge older = service.issueLoginChallenge("fixture-old", null, null);
        FaceChallenge recent = service.issueLoginChallenge("fixture-recent", null, null);
        FaceChallenge consumed = service.issueLoginChallenge("fixture-consumed", null, null);
        service.consumeLoginChallenge(consumed.challengeId(), "fixture-consumed");
        FaceChallenge valid = service.issueLoginChallenge("fixture-valid", null, null);
        expireAt(oldest, OLD);
        expireAt(older, OLD.plusDays(1));
        expireAt(consumed, OLD.plusDays(2));
        expireAt(recent, LocalDateTime.now(ZoneOffset.UTC).minusSeconds(30));
        assertCode(() -> service.consumeSelfChallenge(oldest.challengeId(), "ENROLL", 2L, SESSION),
                FaceErrorCode.CHALLENGE_INVALID);
        assertCode(() -> service.consumeSelfChallenge(oldest.challengeId(), "ENROLL", 1L, session(7)),
                FaceErrorCode.CHALLENGE_INVALID);
        assertCode(() -> service.consumeSelfChallenge(oldest.challengeId(), "ENROLL", 1L, SESSION),
                FaceErrorCode.CHALLENGE_EXPIRED);
        assertCode(() -> service.consumeLoginChallenge(recent.challengeId(), "other"),
                FaceErrorCode.CHALLENGE_INVALID);
        assertCode(() -> service.consumeLoginChallenge(recent.challengeId(), "fixture-recent"),
                FaceErrorCode.CHALLENGE_EXPIRED);
        assertCode(() -> service.consumeLoginChallenge(consumed.challengeId(), "fixture-consumed"),
                FaceErrorCode.CHALLENGE_INVALID);

        assertThat(service.cleanupExpiredChallenges(1, Duration.ofMinutes(5)))
                .isEqualTo(new FaceChallengeTxService.CleanupCount(1, 1));
        assertThat(status(older)).isEqualTo("ISSUED");
        assertCode(() -> service.consumeSelfChallenge(oldest.challengeId(), "ENROLL", 1L, SESSION),
                FaceErrorCode.CHALLENGE_INVALID);
        assertThat(service.cleanupExpiredChallenges(3, Duration.ofMinutes(5)))
                .isEqualTo(new FaceChallengeTxService.CleanupCount(2, 2));
        assertThat(status(recent)).isEqualTo("EXPIRED");
        assertThat(status(valid)).isEqualTo("ISSUED");
        assertCode(() -> service.consumeLoginChallenge(recent.challengeId(), "fixture-recent"),
                FaceErrorCode.CHALLENGE_EXPIRED);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM face_challenge", Integer.class)).isEqualTo(2);
    }

    @Test
    void twoConcurrentTransactionsHaveExactlyOneWinner() throws Exception {
        FaceChallenge challenge = service.issueSelfChallenge("ENROLL", 1L, SESSION, CONSENT, null);
        var ready = new CountDownLatch(2);
        var start = new CountDownLatch(1);
        Callable<String> attempt = () -> {
            ready.countDown();
            if (!start.await(5, TimeUnit.SECONDS)) {
                throw new AssertionError("Concurrent challenge test did not release");
            }
            try {
                service.consumeSelfChallenge(challenge.challengeId(), "ENROLL", 1L, SESSION);
                return "CONSUMED";
            } catch (FaceAuthException failure) {
                return failure.code().name();
            }
        };
        var workers = Executors.newFixedThreadPool(2);
        try {
            var first = workers.submit(attempt);
            var second = workers.submit(attempt);
            assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
            start.countDown();
            assertThat(new String[] { first.get(10, TimeUnit.SECONDS), second.get(10, TimeUnit.SECONDS) })
                    .containsExactlyInAnyOrder("CONSUMED", "CHALLENGE_INVALID");
        } finally {
            workers.shutdownNow();
        }
        assertThat(status(challenge)).isEqualTo("CONSUMED");
    }

    @Test
    void consumeCommitsIndependentlyButSelfIssueRollsBackWithTheCaller() {
        FaceChallenge challenge = service.issueSelfChallenge("ENROLL", 1L, SESSION, CONSENT, null);
        TransactionTemplate caller = new TransactionTemplate(transactionManager);
        assertThatThrownBy(() -> caller.executeWithoutResult(outer -> {
            service.consumeSelfChallenge(challenge.challengeId(), "ENROLL", 1L, SESSION);
            throw new IllegalStateException("Synthetic downstream failure");
        })).isInstanceOf(IllegalStateException.class);
        assertThat(status(challenge)).isEqualTo("CONSUMED");
        assertCode(() -> service.consumeSelfChallenge(challenge.challengeId(), "ENROLL", 1L, SESSION),
                FaceErrorCode.CHALLENGE_INVALID);
        FaceChallenge rolledBack = caller.execute(outer -> {
            FaceChallenge unsaved = service.issueSelfChallenge("ENROLL", 1L, SESSION, CONSENT, null);
            outer.setRollbackOnly();
            return unsaved;
        });
        assertCode(() -> service.consumeSelfChallenge(rolledBack.challengeId(), "ENROLL", 1L, SESSION),
                FaceErrorCode.CHALLENGE_INVALID);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM face_challenge", Integer.class)).isEqualTo(1);
    }

    @Test
    void unusablePersistedPolicyFailsClosedAndDoesNotReopenConsumedRow() {
        FaceChallenge challenge = service.issueLoginChallenge("fixture-invalid-policy", null, null);
        jdbc.update("UPDATE face_challenge SET capture_policy_json=? FORMAT JSON WHERE challenge_id_hash=?",
                "{\"targetFrames\":0}", hash(challenge.challengeId()));
        assertCode(() -> service.consumeLoginChallenge(challenge.challengeId(), "fixture-invalid-policy"),
                FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
        assertThat(status(challenge)).isEqualTo("CONSUMED");
        assertCode(() -> service.consumeLoginChallenge(challenge.challengeId(), "fixture-invalid-policy"),
                FaceErrorCode.CHALLENGE_INVALID);
    }

    @Test
    void h2SchemaRejectsForeignUserBadBindingAndInvalidTime() {
        assertThatThrownBy(() -> service.issueSelfChallenge("ENROLL", 800L, SESSION, CONSENT, null))
                .isInstanceOf(DataIntegrityViolationException.class);
        FaceChallenge challenge = service.issueSelfChallenge("ENROLL", 1L, SESSION, CONSENT, null);
        byte[] persistedHash = hash(challenge.challengeId());
        assertThatThrownBy(() -> jdbc.update("UPDATE face_challenge SET expected_template_version=? "
                + "WHERE challenge_id_hash=?", TEMPLATE_VERSION, persistedHash))
                .isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update("UPDATE face_challenge SET status='CONSUMED' WHERE challenge_id_hash=?",
                persistedHash)).isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update("UPDATE face_challenge SET expires_at=issued_at WHERE challenge_id_hash=?",
                persistedHash)).isInstanceOf(DataIntegrityViolationException.class);
        assertThat(status(challenge)).isEqualTo("ISSUED");
    }

    @Test
    void h2SchemaRequiresUserForSelfChallengesButAcceptsKnownAndUnknownLogin() {
        FaceChallenge enroll = service.issueSelfChallenge("ENROLL", 1L, SESSION, CONSENT, null);
        FaceChallenge update = service.issueSelfChallenge("UPDATE", 1L, SESSION, CONSENT, TEMPLATE_VERSION);
        for (FaceChallenge challenge : new FaceChallenge[] { enroll, update }) {
            byte[] persistedHash = hash(challenge.challengeId());
            assertThatThrownBy(() -> jdbc.update("UPDATE face_challenge SET user_id=NULL WHERE challenge_id_hash=?",
                    persistedHash)).isInstanceOfSatisfying(DataIntegrityViolationException.class,
                            failure -> assertThat(failure.getMostSpecificCause().getMessage())
                                    .containsIgnoringCase("ck_face_challenge_bindings"));
            assertThat(jdbc.queryForObject("SELECT user_id FROM face_challenge WHERE challenge_id_hash=?",
                    Long.class, persistedHash)).isEqualTo(1L);
        }

        FaceChallenge unknown = service.issueLoginChallenge("fixture-no-account", null, null);
        FaceChallenge known = service.issueLoginChallenge("viewer", 1L, TEMPLATE_VERSION);
        assertThat(jdbc.queryForObject("SELECT user_id FROM face_challenge WHERE challenge_id_hash=?",
                Long.class, hash(unknown.challengeId()))).isNull();
        assertThat(jdbc.queryForObject("SELECT user_id FROM face_challenge WHERE challenge_id_hash=?",
                Long.class, hash(known.challengeId()))).isEqualTo(1L);
    }

    @Test
    void h2SchemaAllowsOnlyOneActiveTemplateAndRequiresRevocationToClearItsPayload() {
        String nextVersion = "bf947cdf-67ff-4eda-8cb2-dc9758ce8e65";
        insertActiveTemplate(TEMPLATE_VERSION);
        assertThatThrownBy(() -> insertActiveTemplate(nextVersion))
                .isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update("UPDATE face_template SET status='REVOKED', revoked_at=? "
                + "WHERE template_version=?", OLD.plusMinutes(1), TEMPLATE_VERSION))
                .isInstanceOf(DataIntegrityViolationException.class);
        assertThat(jdbc.update("UPDATE face_template SET status='REVOKED', revoked_at=?, embedding_ciphertext=NULL,"
                + " aes_nonce=NULL, aes_tag=NULL WHERE template_version=?", OLD.plusMinutes(1), TEMPLATE_VERSION))
                .isEqualTo(1);
        insertActiveTemplate(nextVersion);
        assertThat(jdbc.queryForObject("SELECT template_version FROM face_template WHERE active_user_id=1",
                String.class)).isEqualTo(nextVersion);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM face_template WHERE user_id=1", Integer.class))
                .isEqualTo(2);
    }

    private void insertActiveTemplate(String version) {
        jdbc.update("""
                INSERT INTO face_template (
                    user_id, template_version, status, embedding_ciphertext, aes_nonce, aes_tag,
                    key_version, aad_version, model_version, preprocess_version, policy_version, consent_version,
                    enrolled_at, updated_at
                ) VALUES (1, ?, 'ACTIVE', ?, ?, ?, 'fixture', 'fixture', 'fixture', 'fixture', 'fixture', ?, ?, ?)
                """, version, new byte[512], new byte[12], new byte[16], CONSENT, OLD, OLD);
    }

    private String status(FaceChallenge challenge) {
        return jdbc.queryForObject("SELECT status FROM face_challenge WHERE challenge_id_hash=?",
                String.class, hash(challenge.challengeId()));
    }

    private void expireAt(FaceChallenge challenge, LocalDateTime timestamp) {
        jdbc.update("UPDATE face_challenge SET issued_at=?, expires_at=? WHERE challenge_id_hash=?",
                timestamp.minusMinutes(2), timestamp, hash(challenge.challengeId()));
    }

    private static void assertCode(Runnable call, FaceErrorCode expected) {
        assertThatThrownBy(call::run).isInstanceOfSatisfying(FaceAuthException.class,
                failure -> assertThat(failure.code()).isEqualTo(expected));
    }

    private static byte[] session(int seed) {
        byte[] hash = new byte[32];
        Arrays.fill(hash, (byte) seed);
        return hash;
    }

    private static byte[] hash(String challengeId) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(challengeId.getBytes(StandardCharsets.US_ASCII));
        } catch (NoSuchAlgorithmException ex) {
            throw new AssertionError(ex);
        }
    }
}
