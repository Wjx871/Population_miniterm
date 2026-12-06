package com.wjx871.population.faceauth.ratelimit;

import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface FaceRateLimitMapper {
    int ensureRow(@Param("digest") byte[] digest, @Param("windowSeconds") int windowSeconds);

    Window lockRow(@Param("digest") byte[] digest);

    LocalDateTime databaseNow();

    int updateWindow(@Param("digest") byte[] digest, @Param("window") Window window);

    int deleteUnused(@Param("digest") byte[] digest);

    List<byte[]> findExpiredDigests(@Param("now") LocalDateTime now, @Param("limit") int limit);

    int deleteIfExpired(@Param("digest") byte[] digest, @Param("now") LocalDateTime now);

    record Window(LocalDateTime windowStart, LocalDateTime windowEndsAt, int attemptCount,
                  LocalDateTime lockedUntil, LocalDateTime expiresAt) {}
}
