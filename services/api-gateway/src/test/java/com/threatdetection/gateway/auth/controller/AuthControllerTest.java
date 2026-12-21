package com.threatdetection.gateway.auth.controller;

import com.threatdetection.gateway.auth.entity.AuthRole;
import com.threatdetection.gateway.auth.entity.AuthUser;
import com.threatdetection.gateway.auth.filter.JwtAuthenticationFilter;
import com.threatdetection.gateway.auth.repository.AuthRoleRepository;
import com.threatdetection.gateway.auth.repository.AuthUserRepository;
import com.threatdetection.gateway.auth.service.AccountLifecycleService;
import com.threatdetection.gateway.auth.service.AuthService;
import com.threatdetection.gateway.auth.service.AuthSessionService;
import com.threatdetection.gateway.auth.service.GatewayIdentityService;
import com.threatdetection.gateway.auth.service.JwtTokenProvider;
import com.threatdetection.gateway.filter.RateLimitFilter;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.r2dbc.core.DatabaseClient;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.reactive.server.WebTestClient;
import org.springframework.web.server.WebFilterChain;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.mockito.Mockito.*;

class AuthControllerTest {
    private final JwtTokenProvider tokens = new JwtTokenProvider();
    private final AuthSessionService sessions = mock(AuthSessionService.class);
    private final UUID sid = UUID.randomUUID();
    private final AuthSessionService.SessionIdentity identity = new AuthSessionService.SessionIdentity(sid, 42, "alice");
    private final AuthSessionService.Session session =
            new AuthSessionService.Session(sid, System.currentTimeMillis() + 120_000);
    private final AtomicBoolean active = new AtomicBoolean(true);
    private WebTestClient http;

    @BeforeEach
    void setUp() {
        ReflectionTestUtils.setField(tokens, "secret", "test-signing-key-for-auth-controller-only");
        ReflectionTestUtils.setField(tokens, "expirationMs", 60_000L);
        ReflectionTestUtils.setField(tokens, "refreshExpirationMs", 120_000L);
        tokens.init();

        var users = mock(AuthUserRepository.class);
        var roles = mock(AuthRoleRepository.class);
        var lifecycle = mock(AccountLifecycleService.class);
        var passwords = mock(PasswordEncoder.class);
        var user = AuthUser.builder().id(42L).username("alice").passwordHash("hash").enabled(true).build();
        when(users.findByUsername("alice")).thenReturn(Mono.just(user));
        when(users.findById(42L)).thenReturn(Mono.just(user));
        when(passwords.matches("pw", "hash")).thenReturn(true);
        when(lifecycle.isOperational(user)).thenReturn(Mono.just(true));
        when(roles.findRolesByUserId(42L)).thenReturn(Flux.just(AuthRole.builder().name("SUPER_ADMIN").build()));
        when(sessions.create(42, "alice")).thenReturn(Mono.just(session));
        when(sessions.idleTimeoutSeconds()).thenReturn(60L);
        when(sessions.absoluteTimeoutSeconds()).thenReturn(120L);
        when(sessions.check(eq(identity), anyBoolean())).thenAnswer(invocation ->
                active.get() ? Mono.just(session) : Mono.error(AuthSessionService.expired()));
        when(sessions.revoke(identity)).thenAnswer(invocation -> Mono.fromRunnable(() -> active.set(false)));

        var auth = new AuthService(users, roles, tokens, passwords, mock(DatabaseClient.class), lifecycle, sessions);
        var identities = mock(GatewayIdentityService.class);
        when(identities.find(42)).thenReturn(Mono.just(new GatewayIdentityService.Identity(42, "alice", null, null,
                List.of("SUPER_ADMIN"))));
        var rate = mock(RateLimitFilter.class);
        when(rate.filter(any(), any(), any())).thenAnswer(invocation ->
                invocation.getArgument(2, WebFilterChain.class).filter(invocation.getArgument(0)));
        http = WebTestClient.bindToController(new AuthController(auth, tokens))
                .webFilter(new JwtAuthenticationFilter(tokens, identities, rate, sessions)).build();
    }

    @Test
    void loginAndKeepaliveRequireAccessThenLogoutImmediatelyRevokesBothTokens() {
        http.post().uri("/api/v1/auth/login").bodyValue(Map.of("username", "alice", "password", "pw"))
                .exchange().expectStatus().isOk().expectBody()
                .jsonPath("$.idleTimeoutSeconds").isEqualTo(60)
                .jsonPath("$.absoluteTimeoutSeconds").isEqualTo(120)
                .jsonPath("$.token").isNotEmpty().jsonPath("$.refreshToken").isNotEmpty();

        var access = accessToken();
        var refresh = tokens.generateRefreshToken(42L, "alice", session, System.currentTimeMillis());
        http.post().uri("/api/v1/auth/keepalive").exchange().expectStatus().isUnauthorized();
        http.post().uri("/api/v1/auth/keepalive").headers(headers -> headers.setBearerAuth(refresh))
                .exchange().expectStatus().isUnauthorized();
        http.post().uri("/api/v1/auth/keepalive").headers(headers -> headers.setBearerAuth(access))
                .exchange().expectStatus().isNoContent();
        verify(sessions).check(identity, true);

        http.post().uri("/api/v1/auth/logout").headers(headers -> headers.setBearerAuth(access))
                .exchange().expectStatus().isNoContent();
        http.post().uri("/api/v1/auth/keepalive").headers(headers -> headers.setBearerAuth(access))
                .exchange().expectStatus().isUnauthorized().expectBody().jsonPath("$.code").isEqualTo("SESSION_EXPIRED");
        http.post().uri("/api/v1/auth/refresh").bodyValue(Map.of("refreshToken", refresh))
                .exchange().expectStatus().isUnauthorized().expectBody().jsonPath("$.code").isEqualTo("SESSION_EXPIRED");
        http.post().uri("/api/v1/auth/logout").bodyValue(Map.of("refreshToken", refresh))
                .exchange().expectStatus().isNoContent();
        verify(sessions, times(2)).revoke(identity);
    }

    @Test
    void malformedOrAbsentLogoutCredentialsAreIdempotent() {
        http.post().uri("/api/v1/auth/logout").exchange().expectStatus().isNoContent();
        http.post().uri("/api/v1/auth/logout").bodyValue(Map.of("refreshToken", "invalid"))
                .exchange().expectStatus().isNoContent();
        verify(sessions, never()).revoke(any());
    }

    private String accessToken() {
        return tokens.generateToken(42L, "alice", null, null, List.of("SUPER_ADMIN"), session, System.currentTimeMillis());
    }
}
