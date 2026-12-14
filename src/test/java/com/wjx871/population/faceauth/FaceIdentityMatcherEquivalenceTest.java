package com.wjx871.population.faceauth;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.wjx871.population.auth.AuthMapper;
import com.wjx871.population.auth.AuthService;
import com.wjx871.population.auth.LoginVO;
import com.wjx871.population.auth.SystemUser;
import com.wjx871.population.faceauth.FaceAuthTemplateMapper.LoginTemplateRow;
import com.wjx871.population.faceauth.FaceAuthUserLockMapper.LoginUserRow;
import com.wjx871.population.faceauth.FaceAuthUserLockMapper.RoleRow;
import com.wjx871.population.faceauth.challenge.ConsumedFaceChallenge;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.file.Path;
import java.util.List;
import java.util.Optional;
import java.util.stream.StreamSupport;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.TestFactory;

/** Synthetic vectors shared with the isolated Python matcher; no DB, weights or token issuance. */
@Tag("unit")
class FaceIdentityMatcherEquivalenceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String REQUEST_ID = "fixture-identity-equivalence";
    private static final long USER_ID = 17L;
    private static final long ROLE_ID = 23L;
    private static final String ACCOUNT = "fixture-identity";
    private static final String TEMPLATE = "fixture-template";

    @TestFactory
    List<DynamicTest> unchangedParserAndLoginServiceAgreeWithTheSharedFixture() throws Exception {
        var fixture = JSON.readTree(Path.of("doc/course/face-auth/fixtures/identity-matcher-equivalence-vectors.json").toFile());
        assertEquals("sparse-zero-tail-float32-v1", fixture.path("format").asText());
        var versions = fixture.path("versions");
        return StreamSupport.stream(fixture.path("cases").spliterator(), false)
                .map(row -> DynamicTest.dynamicTest(row.path("id").asText(), () -> {
                    var reference = fixture.path("vectors").path(row.path("reference").asText());
                    var candidate = fixture.path("vectors").path(row.path("candidate").asText());
                    var variant = row.path("versionOverride");
                    var outcome = row.path("outcome").asText();
                    if ("INVALID_VECTOR".equals(outcome)) {
                        // The production parser validates both incoming doubles and the stored float32 values.
                        assertThrows(FaceAuthException.class, () -> {
                            parse(reference, versions, null);
                            parse(candidate, versions, null);
                        });
                        return;
                    }
                    var ref = parse(reference, versions, null).embedding();
                    var cand = parse(candidate, versions, variant);
                    if (row.has("cosineHex")) {
                        var cosine = declared(FaceLoginTxService.class, "cosine", float[].class, float[].class);
                        double score = (double) invoke(cosine, ref, cand.embedding());
                        assertEquals(Double.doubleToRawLongBits(Double.parseDouble(row.path("cosineHex").asText())),
                                Double.doubleToRawLongBits(score));
                        if ("thresholdExactly".equals(row.path("id").asText())) {
                            assertEquals(0.40, score);
                        }
                    }
                    // The formal Java response uses modelVersion; bundle is a separate request/asset field.
                    // Only the diagnostic matcher additionally binds the explicit modelBundleVersion.
                    verifyFinish(ref, cand, versions, "MATCH".equals(outcome) || variant.has("modelBundleVersion"));
                })).toList();
    }

    private static void verifyFinish(float[] reference, FaceInferenceResult candidate, JsonNode versions, boolean matches) {
        var locks = mock(FaceAuthUserLockMapper.class);
        var templates = mock(FaceAuthTemplateMapper.class);
        var crypto = mock(FaceTemplateCryptoService.class);
        var props = new FaceAuthProperties();
        var availability = mock(FaceAuthAvailability.class);
        var accounts = mock(AuthMapper.class);
        var auth = mock(AuthService.class);
        var audit = mock(FaceAuthAuditService.class);
        var tx = new FaceLoginTxService(locks, templates, crypto, props, availability, accounts, auth, audit);
        assertEquals(0.40, props.getMatchThreshold());
        when(locks.lockUserByUsername(ACCOUNT)).thenReturn(new LoginUserRow(USER_ID, ACCOUNT, ROLE_ID, "ENABLED"));
        when(locks.lockRole(ROLE_ID)).thenReturn(new RoleRow("VIEWER", "ENABLED"));
        when(templates.lockActiveForLogin(USER_ID)).thenReturn(new LoginTemplateRow(TEMPLATE, 0L,
                versions.path("modelVersion").asText(), versions.path("preprocessVersion").asText(),
                versions.path("policyVersion").asText(), null, null, null, "fixture", "v1"));
        when(availability.available()).thenReturn(true);
        when(crypto.decrypt(any(), any())).thenReturn(reference.clone());
        when(crypto.decryptDummy()).thenReturn(reference.clone());
        var challenge = new ConsumedFaceChallenge("LOGIN", "TURN_LEFT", null, USER_ID, ACCOUNT, null,
                TEMPLATE, null, null, null, null);
        if (matches) {
            var user = new SystemUser();
            user.setUserId(USER_ID);
            user.setUsername(ACCOUNT);
            user.setRoleId(ROLE_ID);
            user.setRoleCode("VIEWER");
            user.setStatus("ENABLED");
            user.setRoleStatus("ENABLED");
            when(accounts.selectByUserId(USER_ID)).thenReturn(Optional.of(user));
            var mockLogin = mock(LoginVO.class);
            when(auth.issueVerifiedLogin(user, "fixture", null)).thenReturn(mockLogin);
            assertSame(mockLogin, tx.finish(challenge, candidate, "fixture"));
        } else {
            assertEquals(FaceErrorCode.FACE_AUTH_FAILED, assertThrows(FaceAuthException.class,
                    () -> tx.finish(challenge, candidate, "fixture")).code());
            verifyNoInteractions(auth, audit);
        }
    }

    private static FaceInferenceResult parse(JsonNode vector, JsonNode versions, JsonNode variant) throws Exception {
        var body = JSON.createObjectNode().put("status", "PASS").put("requestId", REQUEST_ID)
                .put("selectedFrameIndex", 0).put("elapsedMs", 0);
        for (String key : List.of("modelVersion", "preprocessVersion", "policyVersion")) {
            body.put(key, variant != null && variant.has(key) ? variant.path(key).asText() : versions.path(key).asText());
        }
        body.putObject("qualitySummary").put("singleFace", true).put("qualityGatePassed", true);
        body.putObject("livenessSummary").put("activePassed", true).put("passivePassed", true).put("continuityPassed", true);
        var embedding = body.putArray("embedding");
        vector.path("head").forEach(embedding::add);
        while (embedding.size() < vector.path("length").asInt()) embedding.add(0);
        byte[] bytes = JSON.writeValueAsBytes(body);
        var parser = Class.forName("com.wjx871.population.faceauth.inference.InferenceResponseParser");
        return (FaceInferenceResult) invoke(declared(parser, "parse", int.class, byte[].class, int.class, String.class,
                        int.class, String.class, String.class, String.class), 200, bytes, bytes.length, REQUEST_ID, 6,
                body.path("modelVersion").asText(), body.path("preprocessVersion").asText(), body.path("policyVersion").asText());
    }

    private static Method declared(Class<?> type, String name, Class<?>... types) throws Exception {
        var method = type.getDeclaredMethod(name, types);
        method.setAccessible(true);
        return method;
    }

    private static Object invoke(Method method, Object... args) throws Exception {
        try {
            return method.invoke(null, args);
        } catch (InvocationTargetException error) {
            if (error.getCause() instanceof Exception nested) throw nested;
            throw error;
        }
    }
}
