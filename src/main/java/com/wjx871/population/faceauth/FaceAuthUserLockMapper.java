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

    UserRow lockUser(@Param("userId") long userId);

    RoleRow lockRole(@Param("roleId") long roleId);
}
