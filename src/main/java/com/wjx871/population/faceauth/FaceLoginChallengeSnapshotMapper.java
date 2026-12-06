package com.wjx871.population.faceauth;

import org.apache.ibatis.annotations.Arg;
import org.apache.ibatis.annotations.ConstructorArgs;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

/** A main-store hint for challenge issuance. Login still rechecks current rows under lock. */
@Mapper
public interface FaceLoginChallengeSnapshotMapper {
    record Snapshot(Long userId, String username, String userStatus, String roleCode, String roleStatus,
                    String templateVersion) {
        @Override public String toString() { return "Snapshot[redacted]"; }
    }

    @Select("""
            SELECT u.user_id, u.username, u.status AS user_status, r.role_code, r.status AS role_status,
                   t.template_version
            FROM sys_user u
            JOIN sys_role r ON r.role_id = u.role_id
            JOIN face_template t ON t.active_user_id = u.user_id
            WHERE u.username = #{username}
            """)
    @ConstructorArgs({
        @Arg(column = "user_id", javaType = Long.class),
        @Arg(column = "username", javaType = String.class),
        @Arg(column = "user_status", javaType = String.class),
        @Arg(column = "role_code", javaType = String.class),
        @Arg(column = "role_status", javaType = String.class),
        @Arg(column = "template_version", javaType = String.class)
    })
    Snapshot findActiveSnapshot(@Param("username") String username);
}
