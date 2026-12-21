package com.threatdetection.gateway.auth.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.redis.core.ReactiveStringRedisTemplate;
import org.springframework.data.redis.core.ReactiveValueOperations;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.http.HttpStatus;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;
import reactor.test.StepVerifier;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class AuthSessionServiceTest {
    private static final Clock CLOCK = Clock.fixed(Instant.ofEpochMilli(1_800_000_000_000L), ZoneOffset.UTC);
    private final ReactiveStringRedisTemplate redis = mock(ReactiveStringRedisTemplate.class);
    private final ObjectMapper json = new ObjectMapper();
    private final AuthSessionService service = new AuthSessionService(redis, json, 60_000, 120_000, 250, CLOCK);
    private final UUID sid = UUID.randomUUID();
    private final AuthSessionService.SessionIdentity identity = new AuthSessionService.SessionIdentity(sid, 42, "alice");

    @Test
    void rejectsInvalidWindowsAtStartup() {
        assertThatThrownBy(() -> new AuthSessionService(redis, json, 59_999, 120_000, 250, CLOCK))
                .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("AUTH_IDLE_TIMEOUT_MS");
        assertThatThrownBy(() -> new AuthSessionService(redis, json, 60_000, 59_999, 250, CLOCK))
                .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("AUTH_ABSOLUTE_TIMEOUT_MS");
    }

    @Test
    @SuppressWarnings("unchecked")
    void createsUniqueSessionWithIdleTtlAndInitialActivity() throws Exception {
        ReactiveValueOperations<String, String> values = mock(ReactiveValueOperations.class);
        when(redis.opsForValue()).thenReturn(values);
        when(values.setIfAbsent(anyString(), anyString(), eq(Duration.ofMinutes(1)))).thenReturn(Mono.just(true));
        var created = service.create(42, "alice").block();
        var value = ArgumentCaptor.forClass(String.class);
        verify(values).setIfAbsent(eq(key(created.sid())), value.capture(), eq(Duration.ofMinutes(1)));
        var saved = json.readTree(value.getValue());
        assertThat(saved.get("userId").asText()).isEqualTo("42");
        assertThat(saved.get("username").asText()).isEqualTo("alice");
        assertThat(saved.get("createdAt").asLong()).isEqualTo(CLOCK.millis());
        assertThat(saved.get("lastActivityAt").asLong()).isEqualTo(CLOCK.millis());
        assertThat(created.absoluteExpiresAt()).isEqualTo(CLOCK.millis() + 120_000);
        assertThat(service.create(42, "alice").block().sid()).isNotEqualTo(created.sid());
    }

    @Test
    @SuppressWarnings("unchecked")
    void sendsReadOrTouchWithDebounceAndUnchangedAbsoluteDeadline() {
        long created = CLOCK.millis() - 30_000;
        when(redis.execute(any(RedisScript.class), eq(List.of(key(sid))), anyList())).thenReturn(Flux.just("""
                {"userId":"42","username":"alice","createdAt":%d,"lastActivityAt":%d}
                """.formatted(created, CLOCK.millis())));
        for (boolean touch : List.of(false, true)) {
            StepVerifier.create(service.check(identity, touch))
                    .expectNext(new AuthSessionService.Session(sid, created + 120_000)).verifyComplete();
            verify(redis).execute(any(RedisScript.class), eq(List.of(key(sid))), eq(List.of(
                    "42", "alice", Long.toString(CLOCK.millis()), "60000", "120000", Boolean.toString(touch), "15000")));
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void reportsIdleExpiredAndExpiredScriptOutcomes() {
        when(redis.execute(any(RedisScript.class), anyList(), anyList()))
                .thenReturn(Flux.just("SESSION_IDLE_EXPIRED"), Flux.just("SESSION_EXPIRED"));
        assertError(service.check(identity, true), HttpStatus.UNAUTHORIZED, "SESSION_IDLE_EXPIRED");
        assertError(service.check(identity, false), HttpStatus.UNAUTHORIZED, "SESSION_EXPIRED");
    }

    @Test
    @SuppressWarnings("unchecked")
    void redisFailureAndTimeoutFailClosed() {
        when(redis.execute(any(RedisScript.class), anyList(), anyList()))
                .thenReturn(Flux.error(new IllegalStateException("unavailable")), Flux.never());
        assertError(service.check(identity, false), HttpStatus.SERVICE_UNAVAILABLE, "AUTH_SESSION_UNAVAILABLE");
        assertError(service.check(identity, true), HttpStatus.SERVICE_UNAVAILABLE, "AUTH_SESSION_UNAVAILABLE");
    }

    @Test
    void revokeIsIdempotentAndRedisFailureIsReported() {
        when(redis.delete(key(sid))).thenReturn(Mono.just(1L), Mono.just(0L), Mono.error(new IllegalStateException()));
        StepVerifier.create(service.revoke(identity)).verifyComplete();
        StepVerifier.create(service.revoke(identity)).verifyComplete();
        assertError(service.revoke(identity), HttpStatus.SERVICE_UNAVAILABLE, "AUTH_SESSION_UNAVAILABLE");
    }

    private static void assertError(Mono<?> operation, HttpStatus status, String code) {
        StepVerifier.create(operation).expectErrorSatisfies(error -> {
            assertThat(error).isInstanceOf(AuthSessionService.SessionException.class);
            var sessionError = (AuthSessionService.SessionException) error;
            assertThat(sessionError.status()).isEqualTo(status);
            assertThat(sessionError.code()).isEqualTo(code);
        }).verify();
    }

    private static String key(UUID id) {
        return "tds:auth:session:v1:" + id;
    }
}
