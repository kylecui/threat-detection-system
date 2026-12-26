package com.threatdetection.gateway.auth.filter;

import com.threatdetection.gateway.auth.service.AuthSessionService;
import com.threatdetection.gateway.auth.service.AuthSessionService.SessionException;
import com.threatdetection.gateway.auth.service.AuthSessionService.SessionIdentity;
import com.threatdetection.gateway.auth.service.GatewayIdentityService;
import com.threatdetection.gateway.auth.service.GatewayIdentityService.Identity;
import com.threatdetection.gateway.auth.service.JwtTokenProvider;
import com.threatdetection.gateway.filter.RateLimitFilter;
import io.jsonwebtoken.Claims;
import io.jsonwebtoken.ExpiredJwtException;
import io.jsonwebtoken.JwtException;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ServerWebExchange;
import org.springframework.web.server.WebFilter;
import org.springframework.web.server.WebFilterChain;
import reactor.core.publisher.Mono;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;

/** Authenticates routed and local API requests and establishes the rate-limit identity. */
@Component
@RequiredArgsConstructor
public class JwtAuthenticationFilter implements WebFilter {
    private static final Set<String> PUBLIC_PATHS = Set.of(
            "/api/v1/auth/login",
            "/api/v1/auth/refresh",
            "/api/v1/auth/logout",
            "/api/v1/auth/bootstrap/status",
            "/api/v1/auth/bootstrap");
    private static final Set<String> HEALTH_PATHS = Set.of(
            "/health", "/api/v1/system/readiness", "/api/v1/system/health",
            "/fallback/customer-management", "/fallback/data-ingestion",
            "/fallback/threat-assessment", "/fallback/alert-management");
    private static final List<String> IDENTITY_HEADERS = List.of(
            "X-Auth-Username", "X-Auth-UserId", "X-Auth-Roles", "X-Customer-Id", "X-Tenant-Id", "X-Internal-Service");

    private final JwtTokenProvider jwtTokenProvider;
    private final GatewayIdentityService identities;
    private final RateLimitFilter rateLimit;
    private final AuthSessionService sessions;

    @Override
    public Mono<Void> filter(ServerWebExchange original, WebFilterChain chain) {
        String path = original.getRequest().getPath().pathWithinApplication().value();
        ServerWebExchange exchange = original.mutate().request(original.getRequest().mutate()
                .headers(headers -> IDENTITY_HEADERS.forEach(headers::remove))
                .build()).build();
        if (HttpMethod.OPTIONS.equals(exchange.getRequest().getMethod()) || HEALTH_PATHS.contains(path)
                || path.equals("/actuator") || path.startsWith("/actuator/")
                || path.equals("/internal/v1/runtime-config/llm/effective")) {
            return chain.filter(exchange);
        }
        if (PUBLIC_PATHS.contains(path)) {
            return rateLimit.filter(exchange, null, chain);
        }
        String header = exchange.getRequest().getHeaders().getFirst(HttpHeaders.AUTHORIZATION);
        if (header == null || !header.startsWith("Bearer ")) {
            return reject(exchange, "UNAUTHORIZED", "Missing or malformed Authorization header");
        }
        Claims claims;
        try {
            claims = jwtTokenProvider.parseToken(header.substring(7));
        } catch (ExpiredJwtException error) {
            return reject(exchange, "TOKEN_EXPIRED", "Token has expired");
        } catch (JwtException | IllegalArgumentException error) {
            return reject(exchange, "TOKEN_INVALID", "Token is invalid");
        }
        SessionIdentity sessionIdentity = AuthSessionService.identityFrom(claims);
        if (sessionIdentity == null || !"access".equals(claims.get("type"))
                || !(claims.get("roles") instanceof List<?> roles)
                || roles.stream().anyMatch(role -> !(role instanceof String))) {
            return reject(exchange, "TOKEN_INVALID", "Token is missing required identity claims");
        }

        String background = exchange.getRequest().getHeaders().getFirst("X-TDS-Background");
        boolean touch = !path.endsWith("/events/stream") && !path.endsWith("/events/stream/")
                && !"1".equals(background) && !"true".equalsIgnoreCase(background);
        return identities.find(sessionIdentity.userId())
                .map(Optional::of)
                .defaultIfEmpty(Optional.empty())
                .flatMap(current -> current
                        .filter(identity -> claimsMatch(claims, roles, identity))
                        .map(identity -> sessions.check(sessionIdentity, touch)
                                .flatMap(session -> rateLimit.filter(withIdentity(exchange, identity), identity, chain)))
                        .orElseGet(() -> reject(exchange, "UNAUTHORIZED",
                                "Account, customer or token scope is no longer active")))
                .onErrorResume(SessionException.class, error -> error.status() == HttpStatus.UNAUTHORIZED
                        ? reject(exchange, error.code(), error.getMessage())
                        : writeError(exchange, error.status(), error.code(), error.getMessage()));
    }

    private static boolean claimsMatch(Claims claims, List<?> roles, Identity identity) {
        Object tenantClaim = claims.get("tenantId");
        Long tenant = tenantClaim instanceof Number number && number.longValue() != 0L ? number.longValue() : null;
        Object customerClaim = claims.get("customerId");
        String customer = customerClaim instanceof String value && !value.isBlank() ? value : null;
        // Local controllers that still read signed scope claims receive a token whose
        // current database identity, scope and roles have already been checked here.
        return (tenantClaim == null || tenantClaim instanceof Number)
                && (customerClaim == null || customerClaim instanceof String)
                && identity.username().equals(claims.getSubject())
                && Objects.equals(tenant, identity.tenantId())
                && Objects.equals(customer, identity.customerId())
                && new HashSet<>(roles).equals(new HashSet<>(identity.roles()));
    }

    private static ServerWebExchange withIdentity(ServerWebExchange exchange, Identity identity) {
        var request = exchange.getRequest().mutate().headers(headers -> {
            headers.set("X-Auth-Username", identity.username());
            headers.set("X-Auth-UserId", Long.toString(identity.userId()));
            headers.set("X-Auth-Roles", String.join(",", identity.roles()));
            headers.set("X-Customer-Id", identity.customerId() == null ? "" : identity.customerId());
            headers.set("X-Tenant-Id", identity.tenantId() == null ? "" : identity.tenantId().toString());
        }).build();
        return exchange.mutate().request(request).build();
    }

    private Mono<Void> reject(ServerWebExchange exchange, String code, String message) {
        return rateLimit.filter(exchange, null, ignored -> writeError(exchange, HttpStatus.UNAUTHORIZED, code, message));
    }

    private Mono<Void> writeError(ServerWebExchange exchange, HttpStatus status, String code, String message) {
        var response = exchange.getResponse();
        response.setStatusCode(status);
        response.getHeaders().setContentType(MediaType.APPLICATION_JSON);
        String body = """
                {"error":"%s","code":"%s","message":"%s","timestamp":"%s"}
                """.formatted(status.getReasonPhrase(), code, message, Instant.now());
        return response.writeWith(Mono.just(response.bufferFactory().wrap(body.getBytes(StandardCharsets.UTF_8))));
    }
}
