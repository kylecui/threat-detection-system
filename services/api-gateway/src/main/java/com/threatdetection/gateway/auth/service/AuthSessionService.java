package com.threatdetection.gateway.auth.service;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.jsonwebtoken.Claims;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.ReactiveStringRedisTemplate;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import reactor.core.publisher.Mono;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.UUID;

@Service
public class AuthSessionService {
    private static final String PREFIX = "tds:auth:session:v1:";
    private static final long TOUCH_INTERVAL_MS = 15_000;
    // Check and touch atomically so an in-flight request cannot recreate a revoked session.
    private static final RedisScript<String> CHECK = RedisScript.of("""
            local value = redis.call('GET', KEYS[1])
            if not value then return 'SESSION_EXPIRED' end
            local session = cjson.decode(value)
            if session.userId ~= ARGV[1] or session.username ~= ARGV[2] then
                return 'SESSION_EXPIRED'
            end
            local now = tonumber(ARGV[3])
            local idle = tonumber(ARGV[4])
            local remaining = session.createdAt + tonumber(ARGV[5]) - now
            if remaining <= 0 then
                redis.call('DEL', KEYS[1])
                return 'SESSION_EXPIRED'
            end
            local elapsed = now - session.lastActivityAt
            if elapsed >= idle then
                redis.call('DEL', KEYS[1])
                return 'SESSION_IDLE_EXPIRED'
            end
            if ARGV[6] == 'true' and elapsed >= tonumber(ARGV[7]) then
                session.lastActivityAt = now
                value = cjson.encode(session)
                redis.call('SET', KEYS[1], value, 'PX', math.min(idle, remaining))
            end
            return value
            """, String.class);

    private final ReactiveStringRedisTemplate redis;
    private final ObjectMapper json;
    private final Clock clock;
    private final long idleMs;
    private final long absoluteMs;
    private final Duration redisTimeout;

    @Autowired
    public AuthSessionService(ReactiveStringRedisTemplate redis, ObjectMapper json,
                              @Value("${auth.idle-timeout-ms:1800000}") long idleMs,
                              @Value("${auth.absolute-timeout-ms:86400000}") long absoluteMs,
                              @Value("${gateway.redis-operation-timeout-ms:250}") long redisTimeoutMs) {
        this(redis, json, idleMs, absoluteMs, redisTimeoutMs, Clock.systemUTC());
    }

    AuthSessionService(ReactiveStringRedisTemplate redis, ObjectMapper json,
                       long idleMs, long absoluteMs, long redisTimeoutMs, Clock clock) {
        if (idleMs < 60_000) throw new IllegalArgumentException("AUTH_IDLE_TIMEOUT_MS must be at least 60000");
        if (absoluteMs < idleMs) throw new IllegalArgumentException("AUTH_ABSOLUTE_TIMEOUT_MS must be at least AUTH_IDLE_TIMEOUT_MS");
        Math.addExact(clock.millis(), absoluteMs);
        this.redis = redis;
        this.json = json;
        this.clock = clock;
        this.idleMs = idleMs;
        this.absoluteMs = absoluteMs;
        this.redisTimeout = Duration.ofMillis(Math.max(1, redisTimeoutMs));
    }

    public long idleTimeoutSeconds() { return idleMs / 1000; }

    public long absoluteTimeoutSeconds() { return absoluteMs / 1000; }

    public Mono<Session> create(long userId, String username) {
        return Mono.defer(() -> {
            long now = clock.millis();
            UUID sid = UUID.randomUUID();
            String value = serialize(new StoredSession(Long.toString(userId), username, now, now));
            return redis.opsForValue().setIfAbsent(PREFIX + sid, value, Duration.ofMillis(idleMs))
                    .filter(Boolean.TRUE::equals)
                    .map(written -> new Session(sid, Math.addExact(now, absoluteMs)));
        }).timeout(redisTimeout).switchIfEmpty(Mono.error(unavailable()))
                .onErrorMap(error -> !(error instanceof SessionException), error -> unavailable());
    }

    public Mono<Session> check(SessionIdentity identity, boolean touch) {
        return Mono.defer(() -> redis.execute(CHECK, List.of(PREFIX + identity.sid()), List.of(
                        Long.toString(identity.userId()), identity.username(), Long.toString(clock.millis()),
                        Long.toString(idleMs), Long.toString(absoluteMs), Boolean.toString(touch),
                        Long.toString(TOUCH_INTERVAL_MS))).single())
                .timeout(redisTimeout)
                .map(value -> switch (value) {
                    case "SESSION_EXPIRED" -> throw expired();
                    case "SESSION_IDLE_EXPIRED" -> throw new SessionException(HttpStatus.UNAUTHORIZED,
                            "SESSION_IDLE_EXPIRED", "Session idle timeout elapsed");
                    default -> new Session(identity.sid(), Math.addExact(deserialize(value).createdAt(), absoluteMs));
                })
                .onErrorMap(error -> !(error instanceof SessionException), error -> unavailable());
    }

    public Mono<Void> revoke(SessionIdentity identity) {
        return Mono.defer(() -> redis.delete(PREFIX + identity.sid()))
                .timeout(redisTimeout).onErrorMap(error -> unavailable()).then();
    }

    public static SessionIdentity identityFrom(Claims claims) {
        if (!(claims.get("sid") instanceof String sid) || !(claims.get("userId") instanceof Number userId)
                || userId.longValue() <= 0 || claims.getSubject() == null || claims.getSubject().isBlank()) return null;
        try {
            UUID uuid = UUID.fromString(sid);
            return uuid.toString().equals(sid) ? new SessionIdentity(uuid, userId.longValue(), claims.getSubject()) : null;
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    public static SessionException expired() {
        return new SessionException(HttpStatus.UNAUTHORIZED, "SESSION_EXPIRED", "Session has expired");
    }

    private static SessionException unavailable() {
        return new SessionException(HttpStatus.SERVICE_UNAVAILABLE, "AUTH_SESSION_UNAVAILABLE", "Session service is unavailable");
    }

    private String serialize(StoredSession value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw unavailable();
        }
    }

    private StoredSession deserialize(String value) {
        try {
            return json.readValue(value, StoredSession.class);
        } catch (JsonProcessingException error) {
            throw unavailable();
        }
    }

    public record Session(UUID sid, long absoluteExpiresAt) {}
    public record SessionIdentity(UUID sid, long userId, String username) {}
    private record StoredSession(String userId, String username, long createdAt, long lastActivityAt) {}

    public static final class SessionException extends RuntimeException {
        private final HttpStatus status;
        private final String code;

        private SessionException(HttpStatus status, String code, String message) {
            super(message);
            this.status = status;
            this.code = code;
        }

        public HttpStatus status() { return status; }
        public String code() { return code; }
    }
}
