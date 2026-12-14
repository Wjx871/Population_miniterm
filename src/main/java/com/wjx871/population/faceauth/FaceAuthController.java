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
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequiredArgsConstructor
public class FaceAuthController {
    private final FaceStatusService statuses;
    private final FaceReauthService reauth;
    private final FaceLifecycleService lifecycle;
    private final FaceLoginChallengeService loginChallenges;
    private final FaceLoginService faceLogin;
    private final FaceMultipartValidator multipart;
    private final FaceAuthProperties properties;
    private final ObjectProvider<FaceMockShell> mockShell;

    @GetMapping("/api/me/face/status")
    @PreAuthorize("isAuthenticated()")
    public ApiResponse<FaceStatus> status(@AuthenticationPrincipal AuthenticatedUser user) {
        FaceMockShell mock = mockShell.getIfAvailable();
        return ApiResponse.ok(mock == null ? statuses.status(user) : mock.status(user));
    }

    @PostMapping(path = "/api/me/face/reauth", consumes = MediaType.APPLICATION_JSON_VALUE)
    @PreAuthorize("isAuthenticated()")
    public ApiResponse<FaceChallenge> reauth(@AuthenticationPrincipal AuthenticatedUser user, HttpServletRequest request,
            @RequestBody JsonNode body) {
        var session = FaceSessionBinding.require(request);
        var input = FaceInputs.reauth(body);
        FaceMockShell mock = mockShell.getIfAvailable();
        return ApiResponse.ok(mock == null ? reauth.reauth(user, session, input) : mock.reauth(user, session, input));
    }

    @PostMapping("/api/me/face/enroll")
    @PreAuthorize("isAuthenticated()")
    public ApiResponse<FaceStatus> enroll(@AuthenticationPrincipal AuthenticatedUser user, HttpServletRequest request) {
        return submitSelf(user, request, "ENROLL");
    }

    @PostMapping("/api/me/face/template/update")
    @PreAuthorize("isAuthenticated()")
    public ApiResponse<FaceStatus> update(@AuthenticationPrincipal AuthenticatedUser user, HttpServletRequest request) {
        return submitSelf(user, request, "UPDATE");
    }

    @PostMapping(path = "/api/me/face/revoke", consumes = MediaType.APPLICATION_JSON_VALUE)
    @PreAuthorize("isAuthenticated()")
    public ApiResponse<FaceStatus> revoke(@AuthenticationPrincipal AuthenticatedUser user, HttpServletRequest request,
            @RequestBody JsonNode body) {
        var session = FaceSessionBinding.require(request);
        String password = FaceInputs.revoke(body);
        FaceMockShell mock = mockShell.getIfAvailable();
        return ApiResponse.ok(mock == null ? lifecycle.revoke(user, session, password) : mock.revoke(user, password));
    }

    @PostMapping(path = "/api/auth/face/challenge", consumes = MediaType.APPLICATION_JSON_VALUE)
    @PreAuthorize("permitAll()")
    public ApiResponse<FaceChallenge> loginChallenge(HttpServletRequest request) {
        String username = FaceInputs.loginChallenge(request);
        FaceMockShell mock = mockShell.getIfAvailable();
        return ApiResponse.ok(mock == null ? loginChallenges.issue(username, request) : mock.loginChallenge(username));
    }

    @PostMapping("/api/auth/face/login")
    @PreAuthorize("permitAll()")
    public ApiResponse<LoginVO> login(HttpServletRequest request) {
        FaceMockShell mock = mockShell.getIfAvailable();
        if (mock == null) return ApiResponse.ok(faceLogin.login(request));
        var upload = multipart.read(request, true, capturePolicy(mock));
        String username = FaceInputs.normalizedUsername(upload.username());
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
}
