package com.wjx871.population.faceauth;

import com.fasterxml.jackson.databind.JsonNode;
import com.wjx871.population.auth.LoginVO;
import com.wjx871.population.common.ApiResponse;
import com.wjx871.population.faceauth.ingress.FaceMultipartValidator;
import com.wjx871.population.security.AuthenticatedUser;
import jakarta.servlet.http.HttpServletRequest;
import lombok.RequiredArgsConstructor;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.http.MediaType;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequiredArgsConstructor
class FaceAuthController {
    private final FaceStatusService statuses;
    private final FaceReauthService reauth;
    private final FaceLifecycleService lifecycle;
    private final FaceMultipartValidator multipart;
    private final FaceAuthProperties properties;
    private final ObjectProvider<FaceMockShell> mockShell;

    @GetMapping("/api/me/face/status")
    ApiResponse<FaceStatus> status(@AuthenticationPrincipal AuthenticatedUser user) {
        FaceMockShell mock = mockShell.getIfAvailable();
        return ApiResponse.ok(mock == null ? statuses.status(user) : mock.status(user));
    }

    @PostMapping(path = "/api/me/face/reauth", consumes = MediaType.APPLICATION_JSON_VALUE)
    ApiResponse<FaceChallenge> reauth(@AuthenticationPrincipal AuthenticatedUser user, HttpServletRequest request,
            @RequestBody JsonNode body) {
        var session = FaceSessionBinding.require(request);
        var input = FaceInputs.reauth(body);
        FaceMockShell mock = mockShell.getIfAvailable();
        return ApiResponse.ok(mock == null ? reauth.reauth(user, session, input) : mock.reauth(user, session, input));
    }

    @PostMapping("/api/me/face/enroll")
    ApiResponse<FaceStatus> enroll(@AuthenticationPrincipal AuthenticatedUser user, HttpServletRequest request) {
        return submitSelf(user, request, "ENROLL");
    }

    @PostMapping("/api/me/face/template/update")
    ApiResponse<FaceStatus> update(@AuthenticationPrincipal AuthenticatedUser user, HttpServletRequest request) {
        return submitSelf(user, request, "UPDATE");
    }

    @PostMapping(path = "/api/me/face/revoke", consumes = MediaType.APPLICATION_JSON_VALUE)
    ApiResponse<FaceStatus> revoke(@AuthenticationPrincipal AuthenticatedUser user, HttpServletRequest request,
            @RequestBody JsonNode body) {
        var session = FaceSessionBinding.require(request);
        String password = FaceInputs.revoke(body);
        FaceMockShell mock = mockShell.getIfAvailable();
        return ApiResponse.ok(mock == null ? lifecycle.revoke(user, session, password) : mock.revoke(user, password));
    }

    @PostMapping(path = "/api/auth/face/challenge", consumes = MediaType.APPLICATION_JSON_VALUE)
    ApiResponse<FaceChallenge> loginChallenge(@RequestBody JsonNode body) {
        String username = FaceInputs.loginChallenge(body);
        return ApiResponse.ok(requireShell().loginChallenge(username));
    }

    @PostMapping("/api/auth/face/login")
    ApiResponse<LoginVO> login(HttpServletRequest request) {
        FaceMockShell mock = mockShell.getIfAvailable();
        var upload = multipart.read(request, true, capturePolicy(mock));
        String username = FaceInputs.normalizedUsername(upload.username());
        if (mock == null) throw unavailable();
        return ApiResponse.ok(mock.login(username, upload.challengeId()));
    }

    private ApiResponse<FaceStatus> submitSelf(AuthenticatedUser user, HttpServletRequest request, String purpose) {
        var session = FaceSessionBinding.require(request);
        FaceMockShell mock = mockShell.getIfAvailable();
        var upload = multipart.read(request, false, capturePolicy(mock));
        return ApiResponse.ok(mock == null ? lifecycle.submit(user, session, purpose, upload)
                : mock.submit(user, session, purpose, upload.challengeId()));
    }

    private FaceCapturePolicy capturePolicy(FaceMockShell mock) {
        return mock == null ? properties.capturePolicy() : mock.capturePolicy();
    }

    private FaceMockShell requireShell() {
        FaceMockShell shell = mockShell.getIfAvailable();
        if (shell == null) throw unavailable();
        return shell;
    }

    private static FaceAuthException unavailable() {
        return new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
    }
}
