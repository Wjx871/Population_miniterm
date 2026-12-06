package com.wjx871.population.faceauth;

import java.time.LocalDateTime;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface FaceAuthTemplateMapper {
    record StatusRow(String status, LocalDateTime enrolledAt, LocalDateTime updatedAt,
            LocalDateTime revokedAt, String templateVersion) {}

    StatusRow selectStatus(@Param("userId") long userId);

    String selectActiveVersion(@Param("userId") long userId);
}
