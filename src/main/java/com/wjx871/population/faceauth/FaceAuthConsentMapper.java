package com.wjx871.population.faceauth;

import java.time.LocalDateTime;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface FaceAuthConsentMapper {
    int insertAcceptance(@Param("userId") long userId, @Param("purpose") String purpose,
            @Param("version") String version, @Param("acceptedAt") LocalDateTime acceptedAt);

    int revokeOutstanding(@Param("userId") long userId, @Param("revokedAt") LocalDateTime revokedAt);
}
