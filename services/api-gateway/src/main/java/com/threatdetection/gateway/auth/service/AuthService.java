package com.threatdetection.gateway.auth.service;

import com.threatdetection.gateway.auth.dto.LoginRequest;
import com.threatdetection.gateway.auth.dto.LoginResponse;
import com.threatdetection.gateway.auth.dto.BootstrapRequest;
import com.threatdetection.gateway.auth.entity.AuthRole;
import com.threatdetection.gateway.auth.entity.AuthUser;
import com.threatdetection.gateway.auth.repository.AuthRoleRepository;
import com.threatdetection.gateway.auth.repository.AuthUserRepository;
import com.threatdetection.gateway.auth.validation.PasswordPolicy;
import com.threatdetection.gateway.auth.service.AuthSessionService.Session;
import com.threatdetection.gateway.auth.service.AuthSessionService.SessionIdentity;
import io.jsonwebtoken.Claims;
import io.jsonwebtoken.JwtException;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.r2dbc.core.DatabaseClient;
import org.springframework.stereotype.Service;
import reactor.core.publisher.Mono;

import java.util.List;
import java.util.stream.Collectors;

/**
 * Authentication service — login, refresh, user info
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class AuthService {

    private final AuthUserRepository userRepository;
    private final AuthRoleRepository roleRepository;
    private final JwtTokenProvider jwtTokenProvider;
    private final PasswordEncoder passwordEncoder;
    private final DatabaseClient databaseClient;
    private final AccountLifecycleService accountLifecycleService;
    private final AuthSessionService sessions;

    public Mono<Boolean> needsBootstrap() {
        return userRepository.count().map(count -> count == 0L);
    }

    /**
     * Atomically creates the first SUPER_ADMIN. A PostgreSQL advisory lock and
     * the empty-table predicate make concurrent bootstrap attempts safe.
     */
    public Mono<AuthUser> bootstrap(BootstrapRequest request) {
        validateBootstrapRequest(request);
        String username = request.getUsername().trim();
        String passwordHash = passwordEncoder.encode(request.getPassword());
        String displayName = request.getDisplayName() == null ? "" : request.getDisplayName().trim();
        String email = request.getEmail() == null ? "" : request.getEmail().trim();

        String sql = "WITH bootstrap_lock AS MATERIALIZED (" +
                "SELECT pg_advisory_xact_lock(7301162026)), " +
                "new_user AS (" +
                "INSERT INTO auth_users (username, password_hash, display_name, email, customer_id, enabled) " +
                "SELECT :username, :passwordHash, :displayName, :email, NULL, TRUE FROM bootstrap_lock " +
                "WHERE NOT EXISTS (SELECT 1 FROM auth_users) RETURNING id), " +
                "role_link AS (" +
                "INSERT INTO auth_user_roles (user_id, role_id) " +
                "SELECT new_user.id, auth_roles.id FROM new_user JOIN auth_roles ON auth_roles.name = 'SUPER_ADMIN' " +
                "RETURNING user_id) SELECT user_id FROM role_link";

        return databaseClient.sql(sql)
                .bind("username", username)
                .bind("passwordHash", passwordHash)
                .bind("displayName", displayName)
                .bind("email", email)
                .map((row, metadata) -> row.get("user_id", Long.class))
                .one()
                .switchIfEmpty(Mono.error(new BootstrapAlreadyCompletedException()))
                .flatMap(userRepository::findById)
                .doOnSuccess(user -> log.info("Initial SUPER_ADMIN created: user={}", user.getUsername()));
    }

    private void validateBootstrapRequest(BootstrapRequest request) {
        if (request == null || request.getUsername() == null ||
                !request.getUsername().trim().matches("[A-Za-z0-9_.-]{3,64}")) {
            throw new IllegalArgumentException("Username must be 3-64 characters using letters, digits, dot, underscore or hyphen");
        }
        String password = request.getPassword();
        if (!PasswordPolicy.isValid(password)) {
            throw new IllegalArgumentException("Password must be " + PasswordPolicy.DESCRIPTION);
        }
    }

    public static final class BootstrapAlreadyCompletedException extends RuntimeException {
        public BootstrapAlreadyCompletedException() {
            super("Platform bootstrap has already been completed");
        }
    }

    public Mono<LoginResponse> login(LoginRequest request) {
        return userRepository.findByUsername(request.getUsername())
                .switchIfEmpty(Mono.error(new RuntimeException("Invalid credentials")))
                .flatMap(user -> {
                    if (!user.getEnabled()) {
                        return Mono.error(new RuntimeException("Account disabled"));
                    }
                    if (!passwordEncoder.matches(request.getPassword(), user.getPasswordHash())) {
                        log.warn("Login failed for user: {}", request.getUsername());
                        return Mono.error(new RuntimeException("Invalid credentials"));
                    }
                    return requireOperationalAccount(user)
                            .flatMap(active -> sessions.create(active.getId(), active.getUsername())
                                    .flatMap(session -> buildLoginResponse(active, session)));
                });
    }

    public Mono<LoginResponse> refreshToken(String refreshToken) {
        return Mono.defer(() -> {
            Claims claims = jwtTokenProvider.parseToken(refreshToken);
            SessionIdentity identity = AuthSessionService.identityFrom(claims);
            if (identity == null || !"refresh".equals(claims.get("type"))) {
                return Mono.error(AuthSessionService.expired());
            }
            return sessions.check(identity, false)
                    .flatMap(session -> userRepository.findById(identity.userId())
                            .filter(user -> identity.username().equals(user.getUsername()))
                            .switchIfEmpty(Mono.error(AuthSessionService.expired()))
                            .flatMap(this::requireOperationalAccount)
                            .flatMap(user -> buildLoginResponse(user, session)));
        }).onErrorMap(error -> error instanceof JwtException || error instanceof IllegalArgumentException,
                error -> AuthSessionService.expired());
    }

    public Mono<Void> logout(String bearer, String refreshToken) {
        return Mono.defer(() -> {
            SessionIdentity identity = revocableIdentity(bearer, "access");
            if (identity == null) identity = revocableIdentity(refreshToken, "refresh");
            return identity == null ? Mono.empty() : sessions.revoke(identity);
        });
    }

    private SessionIdentity revocableIdentity(String token, String type) {
        if (token == null || token.isBlank()) return null;
        try {
            Claims claims = jwtTokenProvider.parseForRevocation(token);
            return type.equals(claims.get("type")) ? AuthSessionService.identityFrom(claims) : null;
        } catch (JwtException | IllegalArgumentException ignored) {
            return null;
        }
    }

    public Mono<LoginResponse.UserInfo> getUserInfo(String username) {
        return userRepository.findByUsername(username)
                .switchIfEmpty(Mono.error(new RuntimeException("User not found")))
                .flatMap(user -> roleRepository.findRolesByUserId(user.getId())
                        .map(AuthRole::getName)
                        .collectList()
                        .map(roles -> LoginResponse.UserInfo.builder()
                                .id(user.getId())
                                .username(user.getUsername())
                                .displayName(user.getDisplayName())
                                .email(user.getEmail())
                                .customerId(user.getCustomerId())
                                .tenantId(user.getTenantId())
                                .roles(roles)
                                .build()));
    }

    private Mono<LoginResponse> buildLoginResponse(AuthUser user, Session session) {
        return roleRepository.findRolesByUserId(user.getId())
                .map(AuthRole::getName)
                .collectList()
                .map(roles -> {
                    long now = System.currentTimeMillis();
                    String token = jwtTokenProvider.generateToken(
                            user.getId(), user.getUsername(), user.getCustomerId(),
                            user.getTenantId(), roles, session, now);
                    String refreshToken = jwtTokenProvider.generateRefreshToken(user.getId(), user.getUsername(), session, now);

                    log.info("Login successful: user={}, roles={}, customerId={}, tenantId={}",
                            user.getUsername(), roles, user.getCustomerId(), user.getTenantId());

                    return LoginResponse.builder()
                            .token(token)
                            .refreshToken(refreshToken)
                            .expiresIn(Math.min(jwtTokenProvider.getExpirationMs(), session.absoluteExpiresAt() - now) / 1000)
                            .idleTimeoutSeconds(sessions.idleTimeoutSeconds())
                            .absoluteTimeoutSeconds(sessions.absoluteTimeoutSeconds())
                            .user(LoginResponse.UserInfo.builder()
                                    .id(user.getId())
                                    .username(user.getUsername())
                                    .displayName(user.getDisplayName())
                                    .email(user.getEmail())
                                    .customerId(user.getCustomerId())
                                    .tenantId(user.getTenantId())
                                    .roles(roles)
                                    .build())
                            .build();
                });
    }

    private Mono<AuthUser> requireOperationalAccount(AuthUser user) {
        return accountLifecycleService.isOperational(user)
                .flatMap(active -> active
                        ? Mono.just(user)
                        : Mono.error(new RuntimeException(
                                "Account, tenant or customer is inactive or suspended")));
    }
}
