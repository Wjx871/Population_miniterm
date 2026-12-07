package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.error;
import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.upload;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.wjx871.population.auth.AuthService;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import com.wjx871.population.security.JwtService;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.aop.support.AopUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.core.AuthenticationException;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@SpringBootTest(properties = {
    "spring.datasource.url=jdbc:h2:mem:p1-security-${random.uuid};MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
    "face.auth.enabled=false", "face.auth.service-available=false",
    "face.auth.template-key.version=p1-security-fixture",
    "face.auth.template-key.material=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "face.auth.rate-limit.key=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="
})
class FaceAuthSecurityDeclarationTest {
    private static final String STATUS = "/api/me/face/status";
    private static final String REAUTH = "/api/me/face/reauth";
    private static final String ENROLL = "/api/me/face/enroll";
    private static final String UPDATE = "/api/me/face/template/update";
    private static final String REVOKE = "/api/me/face/revoke";
    private static final String CHALLENGE = "/api/auth/face/challenge";
    private static final String LOGIN = "/api/auth/face/login";
    private static final String PASSWORD = "123456"; // seeded H2 users only

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired AuthService auth;
    @Autowired JwtService jwt;
    @Autowired JdbcTemplate db;
    @Autowired FaceAuthProperties properties;
    @Autowired FaceAuthController controller;
    @MockitoBean FaceInferenceClient inference;

    @AfterEach
    void disableFaceAuth() {
        properties.setEnabled(false);
        properties.setServiceAvailable(false);
    }

    enum Credential { MISSING, MALFORMED, LOGGED_OUT }

    @ParameterizedTest
    @EnumSource(Credential.class)
    void allSelfRoutesRequireAValidJwt(Credential credential) throws Exception {
        String bearer = switch (credential) {
            case MISSING -> null;
            case MALFORMED -> "Bearer invalid.jwt.fixture";
            case LOGGED_OUT -> {
                String token = bearer("viewer");
                mvc.perform(get(STATUS).header(HttpHeaders.AUTHORIZATION, token)).andExpect(status().isOk());
                mvc.perform(post("/api/auth/logout").header(HttpHeaders.AUTHORIZATION, token)).andExpect(status().isOk());
                yield token;
            }
        };
        requireUnauthorized(mvc, selfRequests(properties.getConsentVersion()), bearer);
    }

    @Test
    void allSelfControllerMethodsEnforceAuthenticationOutsideMvc() throws Exception {
        assertThat(AopUtils.isAopProxy(controller)).isTrue();
        var viewer = auth.loadUser("viewer");
        var request = new MockHttpServletRequest();
        var reauth = json.valueToTree(reauthInput("ENROLL"));
        var revoke = json.createObjectNode().put("currentPassword", PASSWORD);
        SecurityContextHolder.clearContext();
        try {
            assertThatThrownBy(() -> controller.status(viewer))
                    .isInstanceOfAny(AuthenticationException.class, AccessDeniedException.class);
            assertThatThrownBy(() -> controller.reauth(viewer, request, reauth))
                    .isInstanceOfAny(AuthenticationException.class, AccessDeniedException.class);
            assertThatThrownBy(() -> controller.enroll(viewer, request))
                    .isInstanceOfAny(AuthenticationException.class, AccessDeniedException.class);
            assertThatThrownBy(() -> controller.update(viewer, request))
                    .isInstanceOfAny(AuthenticationException.class, AccessDeniedException.class);
            assertThatThrownBy(() -> controller.revoke(viewer, request, revoke))
                    .isInstanceOfAny(AuthenticationException.class, AccessDeniedException.class);
        } finally {
            SecurityContextHolder.clearContext();
        }
    }

    @Test
    void exactPublicPostsReachTheControllerWithoutJwt() throws Exception {
        String challengeBody = "{\"username\":\"p1-security-fixture\"}";
        error(mvc.perform(jsonPost(CHALLENGE, challengeBody)), 503, "FACE_SERVICE_UNAVAILABLE");
        error(mvc.perform(upload(LOGIN, "p1-security-fixture")), 503, "FACE_SERVICE_UNAVAILABLE");
        error(mvc.perform(jsonPost(CHALLENGE, "{}")), 400, "INVALID_REQUEST");
        error(mvc.perform(upload(LOGIN, "p1-security-fixture", "frames[]", "opaque")), 400, "INVALID_REQUEST");

        enableFaceAuth();
        mvc.perform(jsonPost(CHALLENGE, challengeBody)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.purpose").value("LOGIN"))
                .andExpect(jsonPath("$.data.challengeId").isNotEmpty());
    }

    @Test
    void otherMethodsAndPathsAreNotPublic() throws Exception {
        requireUnauthorized(mvc, nonPostPublicRequests(), null);
        requireUnauthorized(mvc, List.of(post("/api/auth/face/other"), put(UPDATE), get("/api/me/face/other")), null);
    }

    @Test
    void selfOperationsCannotReadConsumeOrRevokeAnotherUsersResources() throws Exception {
        enableFaceAuth();
        when(inference.analyze(anyString(), anyString(), anyList())).thenAnswer(invocation -> {
            float[] unit = new float[128];
            unit[0] = 1.0f;
            return new FaceInferenceResult("fixture-model", "fixture-preprocess", "fixture-policy", unit);
        });

        String viewer = bearer("viewer");
        String approver = bearer("approver");
        long approverId = auth.loadUser("approver").userId();
        // Issue both ENROLL challenges while the approver still has no ACTIVE template.
        String foreignEnroll = issue(approver, "ENROLL");
        submit(ENROLL, approver, issue(approver, "ENROLL")).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("ACTIVE"));
        String foreignUpdate = issue(approver, "UPDATE");
        var approverTemplate = activeTemplate(approverId);

        var ownStatus = data(mvc.perform(get(STATUS).header(HttpHeaders.AUTHORIZATION, viewer)).andExpect(status().isOk()));
        var queriedStatus = data(mvc.perform(get(STATUS).queryParam("userId", Long.toString(approverId))
                .header(HttpHeaders.AUTHORIZATION, viewer)).andExpect(status().isOk()));
        assertThat(queriedStatus).isEqualTo(ownStatus);
        assertThat(queriedStatus.path("status").asText()).isEqualTo("NOT_ENROLLED");
        for (String field : List.of("enrolledAt", "updatedAt", "revokedAt", "templateVersion")) {
            assertThat(queriedStatus.path(field).isNull()).as(field).isTrue();
        }
        assertThat(queriedStatus.has("userId")).isFalse();

        ObjectNode foreignReauth = json.valueToTree(reauthInput("ENROLL"));
        foreignReauth.put("userId", approverId);
        Integer countBefore = challengeCount(approverId);
        error(mvc.perform(jsonPost(REAUTH, foreignReauth.toString()).header(HttpHeaders.AUTHORIZATION, viewer)),
                400, "INVALID_REQUEST");
        foreignReauth.remove("userId");
        foreignReauth.put("username", "approver");
        error(mvc.perform(jsonPost(REAUTH, foreignReauth.toString()).header(HttpHeaders.AUTHORIZATION, viewer)),
                400, "INVALID_REQUEST");
        assertThat(challengeCount(approverId)).isEqualTo(countBefore);

        error(submit(ENROLL, viewer, foreignEnroll), 409, "CHALLENGE_INVALID");
        error(submit(UPDATE, viewer, foreignUpdate), 409, "CHALLENGE_INVALID");
        assertIssued(approverId, foreignEnroll);
        assertIssued(approverId, foreignUpdate);
        assertThat(activeTemplate(approverId)).usingRecursiveComparison().isEqualTo(approverTemplate);
        verify(inference, times(1)).analyze(anyString(), anyString(), anyList());

        submit(ENROLL, viewer, issue(viewer, "ENROLL")).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("ACTIVE"));
        var revoke = json.createObjectNode().put("currentPassword", PASSWORD);
        error(mvc.perform(jsonPost(REVOKE, revoke.deepCopy().put("userId", approverId).toString())
                .header(HttpHeaders.AUTHORIZATION, viewer)), 400, "INVALID_REQUEST");
        mvc.perform(jsonPost(REVOKE, revoke.toString()).header(HttpHeaders.AUTHORIZATION, viewer))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.status").value("REVOKED"));
        assertThat(activeTemplate(approverId)).usingRecursiveComparison().isEqualTo(approverTemplate);
    }

    static List<MockHttpServletRequestBuilder> selfRequests(String consentVersion) {
        return List.of(get(STATUS), jsonPost(REAUTH, """
                {"purpose":"ENROLL","currentPassword":"%s","consentAccepted":true,"consentVersion":"%s"}
                """.formatted(PASSWORD, consentVersion)), upload(ENROLL, null), upload(UPDATE, null),
                jsonPost(REVOKE, "{\"currentPassword\":\"" + PASSWORD + "\"}"));
    }

    static List<MockHttpServletRequestBuilder> nonPostPublicRequests() {
        return List.of(get(CHALLENGE), put(CHALLENGE), delete(CHALLENGE), get(LOGIN), put(LOGIN), delete(LOGIN));
    }

    static void requireUnauthorized(MockMvc mvc, List<MockHttpServletRequestBuilder> requests, String bearer)
            throws Exception {
        for (var request : requests) {
            if (bearer != null) request.header(HttpHeaders.AUTHORIZATION, bearer);
            mvc.perform(request).andExpect(result -> assertThat(result.getResponse().getStatus())
                    .as("%s %s", result.getRequest().getMethod(), result.getRequest().getRequestURI())
                    .isEqualTo(HttpStatus.UNAUTHORIZED.value()));
        }
    }

    private void enableFaceAuth() {
        properties.setEnabled(true);
        properties.setServiceAvailable(true);
        when(inference.isConfigured()).thenReturn(true);
    }

    private String bearer(String username) {
        return "Bearer " + jwt.createToken(auth.loadUser(username));
    }

    private static MockHttpServletRequestBuilder jsonPost(String path, String content) {
        return post(path).contentType(MediaType.APPLICATION_JSON).content(content);
    }

    private Map<String, Object> reauthInput(String purpose) {
        return Map.of("purpose", purpose, "currentPassword", PASSWORD, "consentAccepted", true,
                "consentVersion", properties.getConsentVersion());
    }

    private String issue(String token, String purpose) throws Exception {
        return data(mvc.perform(jsonPost(REAUTH, json.writeValueAsString(reauthInput(purpose)))
                .header(HttpHeaders.AUTHORIZATION, token)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.purpose").value(purpose))).path("challengeId").asText();
    }

    private ResultActions submit(String path, String token, String id) throws Exception {
        return mvc.perform(upload(path, null, "frames", id).header(HttpHeaders.AUTHORIZATION, token));
    }

    private JsonNode data(ResultActions response) throws Exception {
        return json.readTree(response.andReturn().getResponse().getContentAsByteArray()).path("data");
    }

    private Integer challengeCount(long userId) {
        return db.queryForObject("SELECT COUNT(*) FROM face_challenge WHERE user_id=?", Integer.class, userId);
    }

    private void assertIssued(long userId, String challenge) throws Exception {
        byte[] hash = MessageDigest.getInstance("SHA-256").digest(challenge.getBytes(StandardCharsets.US_ASCII));
        assertThat(db.queryForObject("SELECT status FROM face_challenge WHERE user_id=? AND challenge_id_hash=? "
                + "AND consumed_at IS NULL", String.class, userId, hash)).isEqualTo("ISSUED");
    }

    private Map<String, Object> activeTemplate(long userId) {
        return db.queryForMap("SELECT * FROM face_template WHERE user_id=? AND status='ACTIVE'", userId);
    }
}
