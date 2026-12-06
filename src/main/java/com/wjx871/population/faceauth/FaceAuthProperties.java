package com.wjx871.population.faceauth;

import jakarta.annotation.PostConstruct;
import lombok.Getter;
import lombok.Setter;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.stereotype.Component;

@Getter
@Setter
@Component
@ConfigurationProperties(prefix = "face.auth")
public class FaceAuthProperties {
    private boolean enabled;
    private boolean serviceAvailable;
    private String consentVersion = "face-consent-v0.2";
    private String consentText = "候选说明：人脸模板仅用于本人登录验证，可在个人安全设置撤回；可继续使用密码登录。";
    private long challengeTtlSeconds = 120;
    private int targetFrames = 6;
    private int captureIntervalMs = 500;
    private int maxFrames = 8;
    private int maxWidth = 640;
    private int maxHeight = 480;
    private int maxFrameBytes = 204800;
    private int maxRequestBytes = 3145728;
    // Candidate only; calibrate and freeze before a real matching rollout.
    private double matchThreshold = 0.40;

    @PostConstruct
    void validate() {
        capturePolicy();
        if (challengeTtlSeconds < 1 || challengeTtlSeconds > 600
                || consentVersion == null || !consentVersion.matches("[A-Za-z0-9][A-Za-z0-9._:-]{0,63}")
                || consentText == null || consentText.isBlank()
                || !(matchThreshold > 0.0 && matchThreshold < 1.0)) {
            throw new IllegalStateException("Invalid face authentication configuration");
        }
    }

    public FaceCapturePolicy capturePolicy() {
        return new FaceCapturePolicy(targetFrames, captureIntervalMs, maxFrames, maxWidth, maxHeight,
                maxFrameBytes, maxRequestBytes);
    }

    public FaceStatus.Consent consent() {
        return new FaceStatus.Consent(consentVersion, consentText);
    }
}
