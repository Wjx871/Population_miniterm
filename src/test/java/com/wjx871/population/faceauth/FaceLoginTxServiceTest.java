package com.wjx871.population.faceauth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import com.wjx871.population.auth.AuthMapper;
import com.wjx871.population.auth.AuthService;
import com.wjx871.population.auth.LoginVO;
import com.wjx871.population.auth.SystemUser;
import com.wjx871.population.faceauth.FaceAuthAuditService.Event;
import com.wjx871.population.faceauth.FaceAuthTemplateMapper.LoginTemplateRow;
import com.wjx871.population.faceauth.FaceAuthUserLockMapper.LoginUserRow;
import com.wjx871.population.faceauth.FaceAuthUserLockMapper.RoleRow;
import com.wjx871.population.faceauth.challenge.ConsumedFaceChallenge;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService.Binding;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import java.util.Optional;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;

@Tag("unit")
class FaceLoginTxServiceTest {
    private static final String USERNAME = "fixture-face-user";
    private static final String VERSION = "fixture-version";
    private static final String MODEL = "fixture-model";
    private static final String PREPROCESS = "fixture-preprocess";
    private static final String POLICY = "fixture-policy";
    private static final long USER_ID = 17L;
    private static final long ROLE_ID = 31L;
    private static final String ROLE = "APPROVER";

    private final FaceAuthUserLockMapper locks = mock(FaceAuthUserLockMapper.class);
    private final FaceAuthTemplateMapper templates = mock(FaceAuthTemplateMapper.class);
    private final FaceTemplateCryptoService crypto = mock(FaceTemplateCryptoService.class);
    private final FaceAuthProperties properties = new FaceAuthProperties();
    private final FaceAuthAvailability availability = mock(FaceAuthAvailability.class);
    private final AuthMapper accounts = mock(AuthMapper.class);
    private final AuthService auth = mock(AuthService.class);
    private final FaceAuthAuditService audit = mock(FaceAuthAuditService.class);
    private final FaceLoginTxService tx = new FaceLoginTxService(locks, templates, crypto, properties, availability,
            accounts, auth, audit);

    @Test
    void dummyPathNeverSignsEvenForPerfectScoreAndClearsTheDummyPlaintext() {
        float[] dummy = unitVector(0);
        when(availability.available()).thenReturn(true);
        when(crypto.decryptDummy()).thenReturn(dummy);

        assertThat(assertThrows(FaceAuthException.class,
                () -> tx.finish(challenge(null, null), result(unitVector(0)), null)).code())
                .isEqualTo(FaceErrorCode.FACE_AUTH_FAILED);

        verify(crypto).decryptDummy();
        verify(crypto, never()).decrypt(any(), any());
        assertThat(dummy).containsOnly(0.0f);
        verifyNoInteractions(templates, accounts, auth, audit);
    }

    @Test
    void exactNormalizedUsernameMustMatchTheLockedRowEvenWhenDatabaseCollationMatches() {
        float[] dummy = unitVector(0);
        when(locks.lockUserByUsername(USERNAME)).thenReturn(new LoginUserRow(USER_ID, "Fixture-face-user", ROLE_ID, "ENABLED"));
        when(locks.lockRole(ROLE_ID)).thenReturn(new RoleRow(ROLE, "ENABLED"));
        when(templates.lockActiveForLogin(USER_ID)).thenReturn(template());
        when(availability.available()).thenReturn(true);
        when(crypto.decryptDummy()).thenReturn(dummy);

        assertThat(assertThrows(FaceAuthException.class,
                () -> tx.finish(challenge(USER_ID, VERSION), result(unitVector(0)), null)).code())
                .isEqualTo(FaceErrorCode.FACE_AUTH_FAILED);

        verify(crypto).decryptDummy();
        verify(crypto, never()).decrypt(any(), any());
        assertThat(dummy).containsOnly(0.0f);
        verifyNoInteractions(accounts, auth, audit);
    }

    @Test
    void sameAccountComparisonLocksBeforeDecryptAndSignsWithoutAnIpAfterRecheck() {
        LoginTemplateRow template = template();
        Binding binding = new Binding(USER_ID, VERSION, MODEL, PREPROCESS, POLICY);
        float[] plaintext = unitVector(0);
        var user = new SystemUser();
        user.setUserId(USER_ID);
        user.setUsername(USERNAME);
        user.setRoleId(ROLE_ID);
        user.setRoleCode(ROLE);
        user.setStatus("ENABLED");
        user.setRoleStatus("ENABLED");
        var login = mock(LoginVO.class);
        when(locks.lockUserByUsername(USERNAME)).thenReturn(new LoginUserRow(USER_ID, USERNAME, ROLE_ID, "ENABLED"));
        when(locks.lockRole(ROLE_ID)).thenReturn(new RoleRow(ROLE, "ENABLED"));
        when(templates.lockActiveForLogin(USER_ID)).thenReturn(template);
        when(availability.available()).thenReturn(true);
        when(crypto.decrypt(any(), any())).thenReturn(plaintext);
        when(accounts.selectByUserId(USER_ID)).thenReturn(Optional.of(user));
        when(auth.issueVerifiedLogin(user, "fixture-trace", null)).thenReturn(login);

        assertThat(tx.finish(challenge(USER_ID, VERSION), result(unitVector(0)), "fixture-trace")).isSameAs(login);

        var ordered = inOrder(locks, templates, availability, crypto, accounts, auth, audit);
        ordered.verify(locks).lockUserByUsername(USERNAME);
        ordered.verify(locks).lockRole(ROLE_ID);
        ordered.verify(templates).lockActiveForLogin(USER_ID);
        ordered.verify(availability).available();
        ordered.verify(crypto).decrypt(org.mockito.ArgumentMatchers.eq(binding), any());
        ordered.verify(accounts).selectByUserId(USER_ID);
        ordered.verify(auth).issueVerifiedLogin(user, "fixture-trace", null);
        ordered.verify(audit).recordInCurrentTx(USER_ID, Event.FACE_LOGIN_SUCCESS, FaceAuthAuditService.LOGIN_PATH);
        verify(crypto, never()).decryptDummy();
        assertThat(plaintext).containsOnly(0.0f);
    }

    private static ConsumedFaceChallenge challenge(Long userId, String expectedTemplateVersion) {
        return new ConsumedFaceChallenge("LOGIN", "TURN_LEFT", null, userId, USERNAME, null,
                expectedTemplateVersion, null, null, null, null);
    }

    private static FaceInferenceResult result(float[] vector) {
        return new FaceInferenceResult(MODEL, PREPROCESS, POLICY, vector);
    }

    private static LoginTemplateRow template() {
        return new LoginTemplateRow(VERSION, 0L, MODEL, PREPROCESS, POLICY, null, null, null, "fixture", "v1");
    }

    private static float[] unitVector(int index) {
        var vector = new float[128];
        vector[index] = 1.0f;
        return vector;
    }
}
