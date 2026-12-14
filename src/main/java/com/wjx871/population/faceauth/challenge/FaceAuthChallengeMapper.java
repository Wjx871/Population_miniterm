package com.wjx871.population.faceauth.challenge;

import java.time.LocalDateTime;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

/** Authoritative challenge writes and reads belong on the primary data source. */
@Mapper
interface FaceAuthChallengeMapper {
    int insert(@Param("hash") byte[] hash, @Param("purpose") String purpose,
            @Param("userId") Long userId, @Param("username") String username,
            @Param("sessionHash") byte[] sessionHash, @Param("templateVersion") String templateVersion,
            @Param("consentVersion") String consentVersion, @Param("action") String action,
            @Param("policyJson") String policyJson, @Param("ttlSeconds") long ttlSeconds);

    LocalDateTime selectExpiresAt(@Param("hash") byte[] hash);

    int consumeSelf(@Param("hash") byte[] hash, @Param("purpose") String purpose,
            @Param("userId") Long userId, @Param("sessionHash") byte[] sessionHash);

    @Select("SELECT normalized_username FROM face_challenge WHERE challenge_id_hash = #{hash} AND purpose = 'LOGIN'")
    String selectLoginUsername(@Param("hash") byte[] hash);

    int consumeLogin(@Param("hash") byte[] hash, @Param("username") String username);

    Integer existsExpiredSelf(@Param("hash") byte[] hash, @Param("purpose") String purpose,
            @Param("userId") Long userId, @Param("sessionHash") byte[] sessionHash);

    Integer existsExpiredLogin(@Param("hash") byte[] hash, @Param("username") String username);

    ConsumedRow selectConsumed(@Param("hash") byte[] hash);

    int markExpired(@Param("batchSize") int batchSize);

    int purgeRetained(@Param("batchSize") int batchSize, @Param("retentionSeconds") long retentionSeconds);

    record ConsumedRow(String purpose, String action, String policyJson, Long userId, String username,
            byte[] sessionHash, String templateVersion, String consentVersion, LocalDateTime issuedAt,
            LocalDateTime expiresAt, LocalDateTime consumedAt) {}
}
