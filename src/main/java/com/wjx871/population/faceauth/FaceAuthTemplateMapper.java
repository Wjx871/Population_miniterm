package com.wjx871.population.faceauth;

import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService.EncryptedTemplate;
import java.time.LocalDateTime;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface FaceAuthTemplateMapper {
    record StatusRow(String status, LocalDateTime enrolledAt, LocalDateTime updatedAt,
            LocalDateTime revokedAt, String templateVersion) {}

    record ActiveRow(Long templateId, String templateVersion, Long rowVersion) {}

    record LoginTemplateRow(String templateVersion, Long rowVersion, String modelVersion,
            String preprocessVersion, String policyVersion, byte[] ciphertext, byte[] nonce, byte[] tag,
            String keyVersion, String aadVersion) {
        EncryptedTemplate payload() {
            return new EncryptedTemplate(ciphertext, nonce, tag, keyVersion, aadVersion);
        }

        @Override public String toString() { return "LoginTemplateRow[redacted]"; }
    }

    record TemplateWrite(long userId, String templateVersion, String modelVersion, String preprocessVersion,
            String policyVersion, String consentVersion, EncryptedTemplate payload, LocalDateTime writtenAt) {}

    StatusRow selectStatus(@Param("userId") long userId);

    String selectActiveVersion(@Param("userId") long userId);

    ActiveRow lockActive(@Param("userId") long userId);
    LoginTemplateRow lockActiveForLogin(@Param("userId") long userId);

    int insertActive(@Param("write") TemplateWrite write);

    int updateActive(@Param("expected") ActiveRow expected, @Param("write") TemplateWrite write);

    int revokeActive(@Param("userId") long userId, @Param("expected") ActiveRow expected,
            @Param("revokedAt") LocalDateTime revokedAt);
}
