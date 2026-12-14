package com.wjx871.population.security;

import com.wjx871.population.auth.AuthService;
import com.wjx871.population.common.BusinessException;
import com.wjx871.population.s2.trace.S2TraceContext;
import io.jsonwebtoken.ExpiredJwtException;
import io.jsonwebtoken.JwtException;
import io.jsonwebtoken.Claims;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.time.Instant;
import lombok.RequiredArgsConstructor;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

@Component
@RequiredArgsConstructor
public class JwtAuthenticationFilter extends OncePerRequestFilter {

    public static final String VERIFIED_SESSION_ATTRIBUTE = JwtAuthenticationFilter.class.getName() + ".session";

    public record VerifiedSession(String jti, Instant issuedAt, Instant expiresAt) {
        @Override
        public String toString() { return "VerifiedSession[redacted]"; }
    }

    private final JwtService jwtService;
    private final AuthService authService;
    private final SecurityResponseWriter responseWriter;
    private final TokenRevocationService revocations;

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        if (!"POST".equals(request.getMethod())) return false;
        String uri = request.getRequestURI();
        String context = request.getContextPath();
        return "/api/auth/login".equals(uri) || (context + "/api/auth/login").equals(uri)
                || (context + "/api/auth/face/challenge").equals(uri)
                || (context + "/api/auth/face/login").equals(uri);
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain filterChain) throws ServletException, IOException {
        String authorization = request.getHeader("Authorization");
        if (authorization == null || !authorization.startsWith("Bearer ")) {
            filterChain.doFilter(request, response);
            return;
        }

        try (S2TraceContext.Scope ignored = S2TraceContext.open(request.getHeader(S2TraceContext.TRACE_HEADER))) {
            Claims claims = jwtService.parseClaims(authorization.substring(7));
            if (claims.getId() == null || claims.getId().isBlank()
                    || claims.getSubject() == null || claims.getSubject().isBlank()
                    || claims.getIssuedAt() == null
                    || claims.getExpiration() == null) {
                throw new IllegalArgumentException("Missing required JWT claims");
            }
            if (revocations.isRevoked(
                    claims.getId(),
                    claims.getIssuedAt().toInstant(),
                    claims.getExpiration().toInstant())) {
                SecurityContextHolder.clearContext();
                responseWriter.write(response, HttpServletResponse.SC_UNAUTHORIZED, "身份令牌已撤销");
                return;
            }
            String username = claims.getSubject();
            AuthenticatedUser user = authService.loadUser(username);
            UsernamePasswordAuthenticationToken authentication =
                    new UsernamePasswordAuthenticationToken(user, null, user.getAuthorities());
            SecurityContextHolder.getContext().setAuthentication(authentication);
            request.setAttribute(VERIFIED_SESSION_ATTRIBUTE, new VerifiedSession(claims.getId(),
                    claims.getIssuedAt().toInstant(), claims.getExpiration().toInstant()));
            filterChain.doFilter(request, response);
        } catch (ExpiredJwtException exception) {
            SecurityContextHolder.clearContext();
            responseWriter.write(response, HttpServletResponse.SC_UNAUTHORIZED, "身份令牌已过期");
        } catch (JwtException | IllegalArgumentException exception) {
            SecurityContextHolder.clearContext();
            responseWriter.write(response, HttpServletResponse.SC_UNAUTHORIZED, "身份令牌无效");
        } catch (BusinessException exception) {
            SecurityContextHolder.clearContext();
            responseWriter.write(response, exception.getStatus().value(), exception.getMessage());
        } catch (RuntimeException exception) {
            SecurityContextHolder.clearContext();
            throw exception;
        }
    }
}
