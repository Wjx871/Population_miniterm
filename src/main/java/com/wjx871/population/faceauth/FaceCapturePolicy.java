package com.wjx871.population.faceauth;

/** Public capture guidance and hard upload bounds. */
public record FaceCapturePolicy(int targetFrames, int captureIntervalMs, int maxFrames,
        int maxWidth, int maxHeight, int maxFrameBytes, int maxRequestBytes) {

    public FaceCapturePolicy(int targetFrames, int captureIntervalMs, int maxFrames) {
        this(targetFrames, captureIntervalMs, maxFrames, 640, 480, 204800, 3145728);
    }

    public FaceCapturePolicy {
        if (maxFrames < 3 || maxFrames > 8 || targetFrames < 3 || targetFrames > maxFrames
                || captureIntervalMs <= 0 || maxWidth < 1 || maxWidth > 640 || maxHeight < 1 || maxHeight > 480
                || maxFrameBytes < 3 || maxFrameBytes > 204800
                || maxRequestBytes < maxFrameBytes || maxRequestBytes > 3145728) {
            throw new IllegalArgumentException("Invalid face capture policy");
        }
    }
}
