package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.FaceAuthHttpIntegrationTest.error;
import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.wjx871.population.auth.AuthService;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.security.JwtService;
import java.time.LocalDateTime;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;

@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
@SpringBootTest(properties = {
    "face.auth.enabled=false", "face.auth.service-available=false",
    "face.auth.template-key.version=", "face.auth.template-key.material=",
    "face.auth.inference.base-url=", "face.auth.inference.token=",
    "face.auth.rate-limit.key=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="
})
class FaceRevokeWithoutInferenceTest {
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired FaceTemplateCryptoService crypto;
    @Autowired FaceInferenceClient inference;
    @Autowired AuthService auth;
    @Autowired JwtService jwt;

    @Test
    void adminCanCleanOnlyTheirLegacyTemplateWithoutAiOrTemplateKey() throws Exception {
        assertThat(crypto.hasActiveKey()).isFalse();
        assertThat(inference.isConfigured()).isFalse();
        seed(3L);
        seed(1L);
        var token = "Bearer " + jwt.createToken(auth.loadUser("admin"));
        mvc.perform(get("/api/me/face/status").header("Authorization", token))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.faceServiceAvailable").value(false))
                .andExpect(jsonPath("$.data.roleRestricted").value(true)).andExpect(jsonPath("$.data.canRevoke").value(true));
        error(mvc.perform(post("/api/me/face/revoke").header("Authorization", token)
                .contentType(MediaType.APPLICATION_JSON).content("{\"userId\":1,\"currentPassword\":\"123456\"}")),
                400, "INVALID_REQUEST");
        mvc.perform(post("/api/me/face/revoke").header("Authorization", token)
                .contentType(MediaType.APPLICATION_JSON).content("{\"currentPassword\":\"123456\"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.status").value("REVOKED"))
                .andExpect(jsonPath("$.data.faceServiceAvailable").value(false))
                .andExpect(jsonPath("$.data.roleRestricted").value(true)).andExpect(jsonPath("$.data.canRevoke").value(false));
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_template WHERE user_id=3 AND status='REVOKED' "
                + "AND embedding_ciphertext IS NULL AND aes_nonce IS NULL AND aes_tag IS NULL", Integer.class)).isEqualTo(1);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM face_template WHERE active_user_id=1", Integer.class)).isEqualTo(1);
        mvc.perform(get("/api/auth/me").header("Authorization", token)).andExpect(status().isOk());
    }

    private void seed(long userId) {
        var time = LocalDateTime.parse("2026-11-01T04:00:00");
        db.update("""
                INSERT INTO face_template (user_id,template_version,status,embedding_ciphertext,aes_nonce,aes_tag,
                  key_version,aad_version,model_version,preprocess_version,policy_version,
                  consent_version,enrolled_at,updated_at)
                VALUES (?, ?, 'ACTIVE', ?, ?, ?, 'fixture', 'fixture', 'fixture', 'fixture', 'fixture', 'fixture', ?, ?)
                """, userId, UUID.randomUUID().toString(), new byte[512], new byte[12], new byte[16], time, time);
    }
}
