package com.wjx871.population.faceauth;

import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Component;

@Component
@RequiredArgsConstructor
class FaceAuthAvailability {
    private final FaceAuthProperties properties;
    private final FaceTemplateCryptoService crypto;

    boolean available() {
        return properties.isEnabled() && properties.isServiceAvailable() && crypto.hasActiveKey();
    }
}
