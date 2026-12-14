package com.wjx871.population.faceauth;

import java.util.EnumMap;
import java.util.Map;
import lombok.Getter;
import lombok.Setter;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

@Getter
@Setter
@Component
@Profile("face-mock")
@ConfigurationProperties(prefix = "face.auth.mock-shell")
public class FaceMockSettings {
    enum Scenario { M01, M02, M03, M04, M05, M06, M07, M08, M09, M10, M11, M12, M13, M14 }

    enum Route { STATUS, REAUTH, ENROLL, UPDATE, REVOKE, LOGIN_CHALLENGE, LOGIN }

    private Scenario scenario = Scenario.M01;
    private Map<Route, FaceErrorCode> errors = new EnumMap<>(Route.class);
    private int targetFrames = 6;
    private int captureIntervalMs = 500;
    private int maxFrames = 8;
    private long retryAfterSeconds = 30;
}
