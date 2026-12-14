package com.wjx871.population.faceauth;

import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Component;

@Component
@RequiredArgsConstructor
class FaceAuthAvailability {
    private final FaceAuthProperties properties;
    private final FaceTemplateCryptoService crypto;
    private final FaceInferenceClient inference;

    boolean readyForCapture() {
        return available() && inference.isReady();
    }

    boolean available() {
        return properties.isEnabled() && properties.isServiceAvailable() && crypto.hasActiveKey()
                && inference.isConfigured();
    }
}
