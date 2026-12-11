package com.threatdetection.gateway.auth.service;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.ReactiveStringRedisTemplate;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.http.HttpStatus;
import org.springframework.r2dbc.core.DatabaseClient;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import reactor.core.publisher.Mono;

import java.time.Duration;
import java.util.Arrays;
import java.util.List;
import java.util.Objects;
import java.util.UUID;
import java.util.function.Supplier;

/** A live database identity behind a short lived cache with transactional write fences. */
@Service
public class GatewayIdentityService {
    private static final String PREFIX = "tds:{auth-v1}:";
    private static final String REVISION_CLOCK = PREFIX + "revision-clock";
    private static final String READ_IDENTITY_SQL = """
            SELECT u.id, u.username, u.customer_id, u.tenant_id,
              ARRAY(SELECT r.name::text FROM auth_roles r JOIN auth_user_roles ur ON ur.role_id = r.id
                    WHERE ur.user_id = u.id ORDER BY r.name) AS roles
              FROM auth_users u
             WHERE u.id = :id AND u.enabled IS TRUE
               AND (u.tenant_id IS NULL OR EXISTS (
                    SELECT 1 FROM tenants t WHERE t.id = u.tenant_id AND t.status = 'ACTIVE'))
               AND (u.customer_id IS NULL OR btrim(u.customer_id) = '' OR EXISTS (
                    SELECT 1 FROM customers c WHERE c.customer_id = u.customer_id AND c.status = 'ACTIVE'
                      AND (u.tenant_id IS NULL OR c.tenant_id = u.tenant_id)))
            """;

    private static final RedisScript<String> READ_CACHE = RedisScript.of("""
            local revision = redis.call('GET', KEYS[2]) or '0'
            if redis.call('EXISTS', KEYS[3]) == 1 then return 'M:' .. revision end
            local value = redis.call('GET', KEYS[1])
            if value then
                local payload = cjson.decode(value)
                local fresh = true
                for _, scope in ipairs(payload.scopes) do
                    if (redis.call('GET', scope.key .. ':revision') or '0') ~= scope.revision
                        or redis.call('EXISTS', scope.key .. ':writers') == 1 then
                        fresh = false
                        break
                    end
                end
                if fresh then return 'H:' .. value end
                redis.call('UNLINK', KEYS[1])
            end
            return 'M:' .. revision
            """, String.class);

    private static final RedisScript<Long> WRITE_CACHE = RedisScript.of("""
            if (redis.call('GET', KEYS[2]) or '0') ~= ARGV[1]
                or redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
            local scopes = {}
            for i = 4, #KEYS do
                local key = KEYS[i]
                if redis.call('EXISTS', key .. ':writers') == 1 then return 0 end
                scopes[#scopes + 1] = {key=key, revision=redis.call('GET', key .. ':revision') or '0'}
            end
            local ttl = tonumber(ARGV[3])
            redis.call('SET', KEYS[1], cjson.encode({identity=cjson.decode(ARGV[2]), scopes=scopes}), 'EX', ttl)
            local now = redis.call('TIME')
            local millis = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
            for i = 4, #KEYS do
                local index = KEYS[i] .. ':accounts'
                redis.call('ZREMRANGEBYSCORE', index, '-inf', millis - ttl * 1000)
                redis.call('ZADD', index, millis, KEYS[1])
                local excess = redis.call('ZCARD', index) - 256
                if excess > 0 then redis.call('ZREMRANGEBYRANK', index, 0, excess - 1) end
                redis.call('EXPIRE', index, ttl)
            end
            return 1
            """, Long.class);

    private static final RedisScript<Long> BEGIN_WRITE = RedisScript.of("""
            redis.call('SADD', KEYS[1], ARGV[1])
            redis.call('INCR', KEYS[3])
            if #KEYS == 4 then redis.call('SET', KEYS[2], redis.call('GET', KEYS[3])) end
            local accounts = redis.call('ZRANGE', KEYS[4], 0, -1)
            for _, key in ipairs(accounts) do redis.call('UNLINK', key) end
            redis.call('DEL', KEYS[4])
            if #KEYS == 5 then redis.call('UNLINK', KEYS[5]) end
            return 1
            """, Long.class);

    private static final RedisScript<Long> END_WRITE = RedisScript.of("""
            redis.call('INCR', KEYS[3])
            if #KEYS == 4 then redis.call('SET', KEYS[2], redis.call('GET', KEYS[3])) end
            if #KEYS == 5 then redis.call('UNLINK', KEYS[5]) end
            return redis.call('SREM', KEYS[1], ARGV[1])
            """, Long.class);

    private final DatabaseClient database;
    private final ReactiveStringRedisTemplate redis;
    private final ObjectMapper json;
    private final int ttlSeconds;
    private final Duration redisTimeout;
    private final Counter dbLookups;
    private final Counter cacheHits;

    public GatewayIdentityService(DatabaseClient database, ReactiveStringRedisTemplate redis, ObjectMapper json,
                                  MeterRegistry meters, @Value("${gateway.auth-cache.ttl-seconds:30}") int ttlSeconds,
                                  @Value("${gateway.redis-operation-timeout-ms:250}") long timeoutMs) {
        if (ttlSeconds < 0 || ttlSeconds > 30 || timeoutMs < 1) {
            throw new IllegalArgumentException("Authorization cache TTL must be 0–30s and Redis timeout must be positive");
        }
        this.database = database;
        this.redis = redis;
        this.json = json;
        this.ttlSeconds = ttlSeconds;
        this.redisTimeout = Duration.ofMillis(timeoutMs);
        this.dbLookups = meters.counter("gateway.auth.database.lookups");
        this.cacheHits = meters.counter("gateway.auth.cache.hits");
    }

    public Mono<Identity> find(long userId) {
        if (ttlSeconds == 0) {
            return readDatabase(userId);
        }
        var keys = accountKeys(userId);
        return redis.execute(READ_CACHE, keys, List.of())
                .next()
                .timeout(redisTimeout)
                .onErrorReturn("")
                .defaultIfEmpty("")
                .flatMap(result -> {
                    if (result.startsWith("H:")) {
                        var identity = decode(result.substring(2), userId);
                        if (identity != null) {
                            cacheHits.increment();
                            return Mono.just(identity);
                        }
                        return readDatabase(userId);
                    }
                    if (result.startsWith("M:")) {
                        return readDatabase(userId).delayUntil(identity -> updateCache(identity, result.substring(2)));
                    }
                    return readDatabase(userId);
                });
    }

    public <T> Mono<T> withUserWrite(long userId, Supplier<Mono<T>> mutation) {
        return withWrite(userScope(userId), accountKey(userId), mutation);
    }

    public <T> Mono<T> withTenantWrite(long tenantId, Supplier<Mono<T>> mutation) {
        return withWrite(PREFIX + "t:" + tenantId, null, mutation);
    }

    private <T> Mono<T> withWrite(String scope, String accountKey, Supplier<Mono<T>> mutation) {
        if (ttlSeconds == 0) {
            return Mono.defer(mutation);
        }
        return Mono.defer(() -> {
            String writer = UUID.randomUUID().toString();
            var keys = new java.util.ArrayList<>(List.of(
                    scope + ":writers", scope + ":revision", REVISION_CLOCK, scope + ":accounts"));
            if (accountKey != null) {
                keys.add(accountKey);
            }
            Mono<Long> begin = redis.execute(BEGIN_WRITE, keys, List.of(writer))
                    .next()
                    .timeout(redisTimeout)
                    .filter(value -> value == 1L)
                    .switchIfEmpty(Mono.error(new IllegalStateException("Authorization fence not created")))
                    .onErrorMap(error -> new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,
                            "Authorization cache unavailable", error));
            return Mono.usingWhen(begin, ignored -> Mono.defer(mutation),
                    ignored -> finishWrite(keys, writer),
                    (ignored, error) -> finishWrite(keys, writer),
                    ignored -> Mono.empty()).cache();
        });
    }

    private Mono<Void> finishWrite(List<String> keys, String writer) {
        // A failed cleanup keeps the affected scope on database reads. A cancellation can leave
        // an uncertain commit, so usingWhen above deliberately retains the writer marker.
        return redis.execute(END_WRITE, keys, List.of(writer)).next()
                .timeout(redisTimeout)
                .onErrorResume(error -> Mono.empty())
                .then();
    }

    private Mono<Identity> readDatabase(long userId) {
        return Mono.defer(() -> {
            dbLookups.increment();
            return database.sql(READ_IDENTITY_SQL)
                    .bind("id", userId)
                    .map((row, metadata) -> {
                        String[] roles = row.get("roles", String[].class);
                        String customer = row.get("customer_id", String.class);
                        return new Identity(Objects.requireNonNull(row.get("id", Long.class)),
                                row.get("username", String.class), row.get("tenant_id", Long.class),
                                customer == null || customer.isBlank() ? null : customer,
                                roles == null ? List.of() : Arrays.asList(roles));
                    })
                    .one()
                    .filter(identity -> !identity.roles().isEmpty());
        });
    }

    private Mono<Void> updateCache(Identity identity, String revision) {
        return Mono.defer(() -> {
            String encoded;
            try {
                encoded = json.writeValueAsString(identity);
            } catch (JsonProcessingException error) {
                return Mono.empty();
            }
            var keys = new java.util.ArrayList<>(accountKeys(identity.userId()));
            if (identity.tenantId() != null) {
                keys.add(PREFIX + "t:" + identity.tenantId());
            }
            if (identity.customerId() != null) {
                keys.add(PREFIX + "c:" + identity.customerId());
            }
            return redis.execute(WRITE_CACHE, keys, List.of(revision, encoded, Integer.toString(ttlSeconds)))
                    .next()
                    .timeout(redisTimeout)
                    .onErrorResume(error -> Mono.empty())
                    .then();
        });
    }

    private Identity decode(String raw, long expectedUser) {
        try {
            JsonNode node = json.readTree(raw).path("identity");
            Identity identity = json.treeToValue(node, Identity.class);
            return identity.userId() == expectedUser && identity.username() != null && !identity.roles().isEmpty()
                    ? identity : null;
        } catch (JsonProcessingException | RuntimeException error) {
            return null;
        }
    }

    private static List<String> accountKeys(long userId) {
        return List.of(accountKey(userId), REVISION_CLOCK, userScope(userId) + ":writers");
    }

    private static String accountKey(long userId) {
        return PREFIX + "account:" + userId;
    }

    private static String userScope(long userId) {
        return PREFIX + "u:" + userId;
    }

    public record Identity(long userId, String username, Long tenantId, String customerId, List<String> roles) { }
}
