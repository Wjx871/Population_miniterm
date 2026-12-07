package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.upload;
import static com.wjx871.population.faceauth.FaceAuthSecurityDeclarationTest.nonPostPublicRequests;
import static com.wjx871.population.faceauth.FaceAuthSecurityDeclarationTest.requireUnauthorized;
import static com.wjx871.population.faceauth.FaceAuthSecurityDeclarationTest.selfRequests;
import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.MockMvc;

@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@ActiveProfiles("face-mock")
@SpringBootTest(properties = {
    "face.auth.mock-shell.enabled=true",
    "face.auth.mock-shell.allow-dedicated-isolation=true",
    "face.auth.mock-shell.scenario=M04",
    "face.auth.mock-shell.target-frames=8",
    "face.auth.mock-shell.capture-interval-ms=750",
    "face.auth.mock-shell.errors.UPDATE=LIVENESS_FAILED",
    "security.jwt.secret=fixture-face-mock-http-only-not-a-production-key"
})
class FaceMockHttpIntegrationTest {
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired ObjectMapper json;
    @Autowired FaceAuthProperties properties;

    @Test
    void mockProfileKeepsSelfRoutesAndNonPostRequestsPrivate() throws Exception {
        requireUnauthorized(mvc, selfRequests(properties.getConsentVersion()), null);
        requireUnauthorized(mvc, nonPostPublicRequests(), null);
    }

    @Test
    void isolatedLoginUsesExistingAuthStoreAndLogoutWithoutTouchingBiometricTables() throws Exception {
        var challenge = mvc.perform(post("/api/auth/face/challenge").header("Authorization", "Bearer expired.fixture")
                .contentType(MediaType.APPLICATION_JSON).content("{\"username\":\" viewer \"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.purpose").value("LOGIN"))
                .andExpect(jsonPath("$.data.capturePolicy.targetFrames").value(8))
                .andExpect(jsonPath("$.data.capturePolicy.captureIntervalMs").value(750))
                .andExpect(jsonPath("$.data.capturePolicy.maxFrames").value(8)).andReturn();
        var id = json.readTree(challenge.getResponse().getContentAsByteArray()).at("/data/challengeId").asText();
        var login = mvc.perform(upload("/api/auth/face/login", "viewer", "frames", id))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.tokenType").value("Bearer"))
                .andExpect(jsonPath("$.data.user.username").value("viewer")).andReturn();
        var token = "Bearer " + json.readTree(login.getResponse().getContentAsByteArray()).at("/data/token").asText();
        mvc.perform(get("/api/auth/me").header("Authorization", token))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.username").value("viewer"));
        var active = mvc.perform(get("/api/me/face/status").header("Authorization", token)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("ACTIVE")).andReturn();
        var activeStatus = json.readTree(active.getResponse().getContentAsByteArray()).path("data");
        var updateChallenge = mvc.perform(post("/api/me/face/reauth").header("Authorization", token)
                .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsString(java.util.Map.of(
                        "purpose", "UPDATE", "currentPassword", "123456", "consentAccepted", true,
                        "consentVersion", activeStatus.at("/consent/version").asText()))))
                .andExpect(status().isOk()).andReturn();
        var updateId = json.readTree(updateChallenge.getResponse().getContentAsByteArray()).at("/data/challengeId").asText();
        FaceAuthHttpIntegrationTest.error(mvc.perform(upload("/api/me/face/template/update", null, "frames", updateId)
                .header("Authorization", token)), 422, "LIVENESS_FAILED");
        mvc.perform(get("/api/me/face/status").header("Authorization", token))
                .andExpect(jsonPath("$.data.templateVersion").value(activeStatus.path("templateVersion").asText()));
        mvc.perform(post("/api/auth/logout").header("Authorization", token)).andExpect(status().isOk());
        mvc.perform(get("/api/me/face/status").header("Authorization", token)).andExpect(status().isUnauthorized());
        var signedInAgain = mvc.perform(post("/api/auth/login").contentType(MediaType.APPLICATION_JSON)
                .content("{\"username\":\"viewer\",\"password\":\"123456\"}"))
                .andExpect(status().isOk()).andReturn();
        var newToken = "Bearer " + json.readTree(signedInAgain.getResponse().getContentAsByteArray())
                .at("/data/token").asText();
        mvc.perform(get("/api/me/face/status").header("Authorization", newToken))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.status").value("ACTIVE"));
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_template", Integer.class)).isZero();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_challenge", Integer.class)).isZero();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_consent_record", Integer.class)).isZero();
    }
}
