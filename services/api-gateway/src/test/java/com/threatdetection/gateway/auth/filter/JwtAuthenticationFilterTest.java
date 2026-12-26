package com.threatdetection.gateway.auth.filter;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;

import com.threatdetection.gateway.auth.service.AuthSessionService;
import com.threatdetection.gateway.auth.service.AuthSessionService.SessionException;
import com.threatdetection.gateway.auth.service.GatewayIdentityService;
import com.threatdetection.gateway.auth.service.GatewayIdentityService.Identity;
import com.threatdetection.gateway.auth.service.JwtTokenProvider;
import com.threatdetection.gateway.filter.RateLimitFilter;
import io.jsonwebtoken.Claims;
import io.jsonwebtoken.ExpiredJwtException;
import io.jsonwebtoken.MalformedJwtException;
import io.jsonwebtoken.Jwts;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.buffer.DataBuffer;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.mock.http.server.reactive.MockServerHttpRequest;
import org.springframework.mock.web.server.MockServerWebExchange;
import org.springframework.web.server.ServerWebExchange;
import org.springframework.web.server.WebFilterChain;
import reactor.core.publisher.Mono;
import reactor.test.StepVerifier;

class JwtAuthenticationFilterTest {

    private JwtTokenProvider jwtTokenProvider;
    private GatewayIdentityService identities;
    private RateLimitFilter rateLimit;
    private JwtAuthenticationFilter filter;
    private AuthSessionService sessions;
    private final UUID sid = UUID.randomUUID();

    @BeforeEach
    void setUp() {
        jwtTokenProvider = mock(JwtTokenProvider.class);
        identities = mock(GatewayIdentityService.class);
        rateLimit = mock(RateLimitFilter.class);
        when(rateLimit.filter(any(), any(), any())).thenAnswer(call ->
                call.getArgument(2, WebFilterChain.class).filter(call.getArgument(0)));
        sessions = mock(AuthSessionService.class);
        when(sessions.check(any(), org.mockito.ArgumentMatchers.anyBoolean())).thenReturn(Mono.just(new AuthSessionService.Session(sid, Long.MAX_VALUE)));
        filter = new JwtAuthenticationFilter(jwtTokenProvider, identities, rateLimit, sessions);
    }

    @Test
    void successfulAuthenticatedResponseMustNotBeRewrittenAsUnauthorized() {
        Identity user = activeUser();
        Claims claims = baseClaims(user.userId(), user.username());
        MockServerWebExchange exchange = authenticatedExchange("/api/v1/customers?page=0&size=20");
        AtomicReference<ServerWebExchange> downstreamExchange = new AtomicReference<>();

        when(jwtTokenProvider.parseToken("valid-token")).thenReturn(claims);
        when(identities.find(user.userId())).thenReturn(Mono.just(user));

        WebFilterChain chain = routedExchange -> {
            downstreamExchange.set(routedExchange);
            routedExchange.getResponse().setStatusCode(HttpStatus.OK);
            DataBuffer body = routedExchange.getResponse().bufferFactory()
                    .wrap("{\"content\":[]}".getBytes(StandardCharsets.UTF_8));
            return routedExchange.getResponse().writeWith(Mono.just(body));
        };

        StepVerifier.create(filter.filter(exchange, chain)).verifyComplete();

        verify(sessions).check(eq(new AuthSessionService.SessionIdentity(sid, 1, "admin")), eq(true));
        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(exchange.getResponse().getBodyAsString().block()).isEqualTo("{\"content\":[]}");
        assertThat(downstreamExchange.get()).isNotNull();
        assertThat(downstreamExchange.get().getRequest().getHeaders().getFirst("X-Auth-Username"))
                .isEqualTo("admin");
        assertThat(downstreamExchange.get().getRequest().getHeaders().getFirst("X-Auth-Roles"))
                .isEqualTo("SUPER_ADMIN");
    }

    @Test
    void internalServiceIdentityIsRemovedBeforeRouting() {
        Identity user = activeUser();
        when(jwtTokenProvider.parseToken("valid-token")).thenReturn(baseClaims(user.userId(), user.username()));
        when(identities.find(user.userId())).thenReturn(Mono.just(user));
        var exchange = MockServerWebExchange.from(MockServerHttpRequest.post("/api/v1/logs/batch")
                .header(HttpHeaders.AUTHORIZATION, "Bearer valid-token")
                .header("x-INTERNAL-service", "true").build());
        AtomicReference<ServerWebExchange> captured = new AtomicReference<>();
        filter.filter(exchange, routed -> { captured.set(routed); return Mono.empty(); }).block();
        assertThat(captured.get().getRequest().getHeaders()).doesNotContainKey("X-Internal-Service");
    }

    @Test
    void missingAccountReturns401BeforeCallingDownstream() {
        Claims claims = baseClaims(1L, "deleted-admin");
        MockServerWebExchange exchange = authenticatedExchange("/api/v1/users");
        WebFilterChain chain = mock(WebFilterChain.class);

        when(jwtTokenProvider.parseToken("valid-token")).thenReturn(claims);
        when(identities.find(1L)).thenReturn(Mono.empty());

        StepVerifier.create(filter.filter(exchange, chain)).verifyComplete();

        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(exchange.getResponse().getBodyAsString().block())
                .contains("\"code\":\"UNAUTHORIZED\"")
                .contains("Account, customer or token scope is no longer active");
        verify(chain, never()).filter(org.mockito.ArgumentMatchers.any());
    }

    @Test
    void staleSignedRoleCannotAuthorizeLocalEndpoint() {
        Identity downgraded = new Identity(1L, "admin", null, null, List.of("CUSTOMER_USER"));
        Claims claims = baseClaims(1L, "admin");
        MockServerWebExchange exchange = authenticatedExchange("/api/v1/tenants");
        WebFilterChain chain = mock(WebFilterChain.class);

        when(jwtTokenProvider.parseToken("valid-token")).thenReturn(claims);
        when(identities.find(1L)).thenReturn(Mono.just(downgraded));

        StepVerifier.create(filter.filter(exchange, chain)).verifyComplete();

        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(exchange.getResponse().getBodyAsString().block())
                .contains("Account, customer or token scope is no longer active");
        verify(chain, never()).filter(org.mockito.ArgumentMatchers.any());
    }

    @Test
    void missingBearerTokenReturnsStableUnauthorizedResponse() {
        MockServerWebExchange exchange = MockServerWebExchange.from(
                MockServerHttpRequest.get("/api/v1/alerts").build());
        WebFilterChain chain = mock(WebFilterChain.class);

        StepVerifier.create(filter.filter(exchange, chain)).verifyComplete();

        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(exchange.getResponse().getBodyAsString().block())
                .contains("\"code\":\"UNAUTHORIZED\"");
        verify(chain, never()).filter(org.mockito.ArgumentMatchers.any());
    }

    @Test
    void expiredBearerTokenReturnsStableTokenExpiredResponse() {
        MockServerWebExchange exchange = authenticatedExchange("/api/v1/alerts");
        WebFilterChain chain = mock(WebFilterChain.class);
        when(jwtTokenProvider.parseToken("valid-token"))
                .thenThrow(mock(ExpiredJwtException.class));

        StepVerifier.create(filter.filter(exchange, chain)).verifyComplete();

        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(exchange.getResponse().getBodyAsString().block())
                .contains("\"code\":\"TOKEN_EXPIRED\"");
        verify(chain, never()).filter(org.mockito.ArgumentMatchers.any());
    }

    @Test
    void malformedBearerTokenReturnsStableTokenInvalidResponse() {
        MockServerWebExchange exchange = authenticatedExchange("/api/v1/alerts");
        WebFilterChain chain = mock(WebFilterChain.class);
        when(jwtTokenProvider.parseToken("valid-token"))
                .thenThrow(new MalformedJwtException("bad token"));

        StepVerifier.create(filter.filter(exchange, chain)).verifyComplete();

        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(exchange.getResponse().getBodyAsString().block())
                .contains("\"code\":\"TOKEN_INVALID\"");
        verify(chain, never()).filter(org.mockito.ArgumentMatchers.any());
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.CsvSource({
            "/api/v1/alerts,1", "/api/v1/alerts,TRUE", "/api/v1/device-control/customer/serial/events/stream,''"
    })
    void backgroundRequestsAndSseDoNotTouch(String path, String header) {
        when(jwtTokenProvider.parseToken("valid-token")).thenReturn(baseClaims(1L, "admin"));
        when(identities.find(1L)).thenReturn(Mono.just(activeUser()));
        var exchange = MockServerWebExchange.from(MockServerHttpRequest.get(path)
                .header(HttpHeaders.AUTHORIZATION, "Bearer valid-token").header("X-TDS-Background", header).build());
        StepVerifier.create(filter.filter(exchange, request -> Mono.empty())).verifyComplete();
        verify(sessions).check(any(), eq(false));
        verify(sessions, never()).check(any(), eq(true));
    }

    @Test
    void tokensWithoutSidAreInvalidBeforeIdentityOrSessionLookups() {
        Claims claims = baseClaims(1L, "admin");
        claims.remove("sid");
        when(jwtTokenProvider.parseToken("valid-token")).thenReturn(claims);
        var exchange = authenticatedExchange("/api/v1/alerts");
        StepVerifier.create(filter.filter(exchange, request -> Mono.error(new AssertionError()))).verifyComplete();
        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(exchange.getResponse().getBodyAsString().block()).contains("TOKEN_INVALID");
        verify(sessions, never()).check(any(), org.mockito.ArgumentMatchers.anyBoolean());
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.CsvSource({"SESSION_IDLE_EXPIRED,401", "SESSION_EXPIRED,401", "AUTH_SESSION_UNAVAILABLE,503"})
    void sessionFailureRejectsRequests(String code, int status) {
        when(jwtTokenProvider.parseToken("valid-token")).thenReturn(baseClaims(1L, "admin"));
        when(identities.find(1L)).thenReturn(Mono.just(activeUser()));
        SessionException failure = mock(SessionException.class);
        when(failure.status()).thenReturn(HttpStatus.valueOf(status));
        when(failure.code()).thenReturn(code);
        when(failure.getMessage()).thenReturn("Session check failed");
        when(sessions.check(any(), eq(true))).thenReturn(Mono.error(failure));
        var exchange = authenticatedExchange("/api/v1/alerts");
        StepVerifier.create(filter.filter(exchange, request -> Mono.error(new AssertionError()))).verifyComplete();
        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.valueOf(status));
        assertThat(exchange.getResponse().getBodyAsString().block()).contains(code);
    }

    private MockServerWebExchange authenticatedExchange(String path) {
        return MockServerWebExchange.from(MockServerHttpRequest.get(path)
                .header(HttpHeaders.AUTHORIZATION, "Bearer valid-token")
                .build());
    }

    private Identity activeUser() {
        return new Identity(1L, "admin", null, null, List.of("SUPER_ADMIN"));
    }

    private Claims baseClaims(Long userId, String username) {
        Claims claims = Jwts.claims();
        claims.setSubject(username);
        claims.put("userId", userId);
        claims.put("type", "access");
        claims.put("sid", sid.toString());
        claims.put("roles", List.of("SUPER_ADMIN"));
        return claims;
    }
}
