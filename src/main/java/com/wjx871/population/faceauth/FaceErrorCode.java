package com.wjx871.population.faceauth;

import org.springframework.http.HttpStatus;

public enum FaceErrorCode {
    INVALID_REQUEST(HttpStatus.BAD_REQUEST, "请求内容无效，请检查后重试"),
    AUTH_REQUIRED(HttpStatus.UNAUTHORIZED, "请重新登录"),
    FACE_LOGIN_INELIGIBLE(HttpStatus.UNAUTHORIZED, "当前无法使用人脸登录，请使用密码登录。"),
    FACE_AUTH_FAILED(HttpStatus.UNAUTHORIZED, "人脸验证未通过，请重试或使用密码登录"),
    FACE_FORBIDDEN(HttpStatus.FORBIDDEN, "当前账号不允许执行此操作"),
    TEMPLATE_CONFLICT(HttpStatus.CONFLICT, "人脸模板状态已变更，请刷新后重试"),
    CONSENT_CHANGED(HttpStatus.CONFLICT, "同意说明已更新，请重新阅读并确认"),
    CHALLENGE_EXPIRED(HttpStatus.GONE, "本次验证已过期，请重新开始"),
    CHALLENGE_INVALID(HttpStatus.CONFLICT, "本次验证已失效，请重新开始"),
    PAYLOAD_TOO_LARGE(HttpStatus.PAYLOAD_TOO_LARGE, "采集数据超过允许的大小，请重新开始"),
    REAUTH_FAILED(HttpStatus.UNPROCESSABLE_ENTITY, "当前密码不正确，请重试"),
    CONSENT_REQUIRED(HttpStatus.UNPROCESSABLE_ENTITY, "请阅读并同意人脸使用说明"),
    NO_FACE(HttpStatus.UNPROCESSABLE_ENTITY, "未检测到合格人脸，请调整位置后重试"),
    MULTI_FACE(HttpStatus.UNPROCESSABLE_ENTITY, "请确保仅本人入镜"),
    LOW_QUALITY(HttpStatus.UNPROCESSABLE_ENTITY, "请调整光线、距离或姿态后重试"),
    LIVENESS_FAILED(HttpStatus.UNPROCESSABLE_ENTITY, "人脸验证未通过，请重新开始"),
    RATE_LIMITED(HttpStatus.TOO_MANY_REQUESTS, "请求过于频繁，请稍后重试"),
    FACE_SERVICE_UNAVAILABLE(HttpStatus.SERVICE_UNAVAILABLE, "人脸验证暂不可用，请使用密码登录"),
    INTERNAL_ERROR(HttpStatus.INTERNAL_SERVER_ERROR, "服务器处理请求失败");

    private final HttpStatus status;
    private final String message;

    FaceErrorCode(HttpStatus status, String message) {
        this.status = status;
        this.message = message;
    }

    public HttpStatus status() {
        return status;
    }

    public String message() {
        return message;
    }
}
