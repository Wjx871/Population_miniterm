package com.wjx871.population.faceauth;

import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class FaceAuthPropertiesTest {
    @ParameterizedTest
    @ValueSource(doubles = {0.0, 1.0, -0.1, 1.1, Double.NaN, Double.POSITIVE_INFINITY})
    void invalidMatchThresholdPreventsStartup(double threshold) {
        var properties = new FaceAuthProperties();
        properties.setMatchThreshold(threshold);
        assertThatThrownBy(properties::validate).isInstanceOf(IllegalStateException.class)
                .hasMessage("Invalid face authentication configuration");
    }
}
