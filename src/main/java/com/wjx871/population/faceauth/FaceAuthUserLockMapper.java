package com.wjx871.population.faceauth;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

/** Current reads in the T2 lock order: user, then role. */
@Mapper
public interface FaceAuthUserLockMapper {
    record UserRow(Long roleId, String status, String passwordHash) {
        @Override public String toString() { return "UserRow[redacted]"; }
    }

    record RoleRow(String roleCode, String status) {}

    record LoginUserRow(Long userId, String username, Long roleId, String status) {
        @Override public String toString() { return "LoginUserRow[redacted]"; }
    }

    UserRow lockUser(@Param("userId") long userId);

    LoginUserRow lockUserByUsername(@Param("username") String username);

    RoleRow lockRole(@Param("roleId") long roleId);
}
