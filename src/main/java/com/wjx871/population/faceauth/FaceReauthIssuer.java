package com.wjx871.population.faceauth;

import com.wjx871.population.faceauth.challenge.FaceChallengeTxService;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** The challenge and successful audit are committed together. */
@Service
@RequiredArgsConstructor
public class FaceReauthIssuer {
    private final FaceAuthTemplateMapper templates;
    private final FaceChallengeTxService challenges;
    private final FaceAuthAuditService audit;

    @Transactional
    public FaceChallenge issue(long userId, byte[] sessionHash, String purpose, String consentVersion) {
        String expected = templates.selectActiveVersion(userId);
        if ("UPDATE".equals(purpose) != (expected != null)) {
            throw new FaceAuthException(FaceErrorCode.TEMPLATE_CONFLICT);
        }
        FaceChallenge challenge = challenges.issueSelfChallenge(purpose, userId, sessionHash, consentVersion, expected);
        audit.recordInCurrentTx(userId, FaceAuthAuditService.Event.FACE_REAUTH_SUCCESS);
        return challenge;
    }
}
