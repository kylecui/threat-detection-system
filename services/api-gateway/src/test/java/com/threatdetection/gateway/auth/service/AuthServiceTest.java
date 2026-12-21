package com.threatdetection.gateway.auth.service;

import com.threatdetection.gateway.auth.dto.LoginRequest;
import com.threatdetection.gateway.auth.dto.LoginResponse;
import com.threatdetection.gateway.auth.entity.AuthRole;
import com.threatdetection.gateway.auth.entity.AuthUser;
import com.threatdetection.gateway.auth.repository.AuthRoleRepository;
import com.threatdetection.gateway.auth.repository.AuthUserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.r2dbc.core.DatabaseClient;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.util.ReflectionTestUtils;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;
import reactor.test.StepVerifier;

import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

class AuthServiceTest {
    private final AuthUserRepository users = mock(AuthUserRepository.class);
    private final AuthRoleRepository roles = mock(AuthRoleRepository.class);
    private final AuthSessionService sessions = mock(AuthSessionService.class);
    private final AccountLifecycleService lifecycle = mock(AccountLifecycleService.class);
    private final PasswordEncoder passwords = mock(PasswordEncoder.class);
    private final JwtTokenProvider tokens = new JwtTokenProvider();
    private final AuthService service = new AuthService(users, roles, tokens, passwords, mock(DatabaseClient.class), lifecycle, sessions);
    private final UUID sid = UUID.randomUUID();
    private final AuthSessionService.SessionIdentity identity = new AuthSessionService.SessionIdentity(sid, 42, "alice");
    private AuthSessionService.Session session;
    private AuthUser user;

    @BeforeEach
    void configure() {
        ReflectionTestUtils.setField(tokens, "secret", "test-signing-key-for-auth-service-only");
        ReflectionTestUtils.setField(tokens, "expirationMs", 1_800_000L);
        ReflectionTestUtils.setField(tokens, "refreshExpirationMs", 86_400_000L);
        tokens.init();
        user = AuthUser.builder().id(42L).username("alice").passwordHash("hash").enabled(true).build();
        when(users.findByUsername("alice")).thenReturn(Mono.just(user));
        when(users.findById(42L)).thenReturn(Mono.just(user));
        when(passwords.matches("pw", "hash")).thenReturn(true);
        when(lifecycle.isOperational(user)).thenReturn(Mono.just(true));
        when(roles.findRolesByUserId(42L)).thenReturn(Flux.just(AuthRole.builder().name("SUPER_ADMIN").build()));
        session = new AuthSessionService.Session(sid, System.currentTimeMillis() + 90_000);
        when(sessions.create(42, "alice")).thenReturn(Mono.just(session));
        when(sessions.check(identity, false)).thenReturn(Mono.just(session));
        when(sessions.idleTimeoutSeconds()).thenReturn(60L);
        when(sessions.absoluteTimeoutSeconds()).thenReturn(120L);
    }

    @Test
    void loginCreatesSessionAndIssuesBoundedAccessAndRefreshTokens() {
        var response = login();
        verify(sessions).create(42, "alice");
        assertThat(response.getIdleTimeoutSeconds()).isEqualTo(60);
        assertThat(response.getAbsoluteTimeoutSeconds()).isEqualTo(120);
        var access = tokens.parseToken(response.getToken());
        var refresh = tokens.parseToken(response.getRefreshToken());
        assertThat(access.get("type")).isEqualTo("access");
        assertThat(refresh.get("type")).isEqualTo("refresh");
        for (var claims : List.of(access, refresh)) {
            assertThat(AuthSessionService.identityFrom(claims)).isEqualTo(identity);
            assertThat(claims.getExpiration().getTime()).isLessThanOrEqualTo(session.absoluteExpiresAt());
        }
    }

    @Test
    void refreshKeepsSidAndAbsoluteDeadlineWithoutTouching() {
        var old = login();
        var response = service.refreshToken(old.getRefreshToken()).block();
        assertThat(response.getToken()).isNotEqualTo(old.getToken());
        assertThat(response.getRefreshToken()).isNotEqualTo(old.getRefreshToken());
        var refresh = tokens.parseToken(response.getRefreshToken());
        assertThat(AuthSessionService.identityFrom(refresh)).isEqualTo(identity);
        assertThat(refresh.getExpiration()).isEqualTo(tokens.parseToken(old.getRefreshToken()).getExpiration());
        verify(sessions).create(42, "alice");
        verify(sessions).check(identity, false);
        verify(sessions, never()).check(identity, true);
    }

    @Test
    void refreshRejectsAccessTokenRevokedSessionAndInactiveAccount() {
        var response = login();
        StepVerifier.create(service.refreshToken(response.getToken()))
                .expectError(AuthSessionService.SessionException.class).verify();
        verify(sessions, never()).check(any(), anyBoolean());
        when(sessions.check(identity, false)).thenReturn(Mono.error(AuthSessionService.expired()));
        StepVerifier.create(service.refreshToken(response.getRefreshToken()))
                .expectError(AuthSessionService.SessionException.class).verify();
        when(sessions.check(identity, false)).thenReturn(Mono.just(session));
        when(lifecycle.isOperational(user)).thenReturn(Mono.just(false));
        StepVerifier.create(service.refreshToken(response.getRefreshToken()))
                .expectErrorMessage("Account, tenant or customer is inactive or suspended").verify();
    }

    @Test
    void expiredJwtCanRevokeButCannotRefreshAndInvalidSignaturesCannotRevoke() {
        long now = System.currentTimeMillis();
        var expired = new AuthSessionService.Session(sid, now - 5_000);
        var expiredToken = tokens.generateRefreshToken(42L, "alice", expired, now - 30_000);
        when(sessions.revoke(identity)).thenReturn(Mono.empty());
        StepVerifier.create(service.refreshToken(expiredToken))
                .expectError(AuthSessionService.SessionException.class).verify();
        StepVerifier.create(service.logout(null, expiredToken + "invalid")).verifyComplete();
        verify(sessions, never()).revoke(any());
        StepVerifier.create(service.logout(null, expiredToken)).verifyComplete();
        verify(sessions).revoke(identity);
    }

    @Test
    void absoluteDeadlinePreventsNewTokensEvenIfLookupWasEarlier() {
        var response = login();
        when(sessions.check(identity, false)).thenReturn(
                Mono.just(new AuthSessionService.Session(sid, System.currentTimeMillis() - 1)));
        StepVerifier.create(service.refreshToken(response.getRefreshToken()))
                .expectError(AuthSessionService.SessionException.class).verify();
    }

    private LoginResponse login() {
        LoginRequest request = new LoginRequest();
        request.setUsername("alice");
        request.setPassword("pw");
        return service.login(request).block();
    }
}
