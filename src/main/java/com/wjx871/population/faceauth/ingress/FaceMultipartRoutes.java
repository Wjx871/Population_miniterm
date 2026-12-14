package com.wjx871.population.faceauth.ingress;

import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import org.springframework.http.server.RequestPath;
import org.springframework.web.util.ServletRequestPathUtils;
import org.springframework.web.util.pattern.PathPattern;
import org.springframework.web.util.pattern.PathPatternParser;

final class FaceMultipartRoutes {
    private static final List<PathPattern> PATHS = List.of(
            PathPatternParser.defaultInstance.parse("/api/me/face/enroll"),
            PathPatternParser.defaultInstance.parse("/api/me/face/template/update"),
            PathPatternParser.defaultInstance.parse("/api/auth/face/login"));

    private FaceMultipartRoutes() {
    }

    static boolean matches(HttpServletRequest request) {
        if (!"POST".equals(request.getMethod())) {
            return false;
        }
        RequestPath path;
        if (ServletRequestPathUtils.hasParsedRequestPath(request)) {
            path = ServletRequestPathUtils.getParsedRequestPath(request);
        } else {
            try {
                // Match the same application-relative, decoded segments as Spring MVC.
                path = ServletRequestPathUtils.parseAndCache(request);
            } catch (IllegalArgumentException malformedPath) {
                return false;
            } finally {
                ServletRequestPathUtils.clearParsedRequestPath(request);
            }
        }
        return PATHS.stream().anyMatch(candidate -> candidate.matches(path.pathWithinApplication()));
    }
}
