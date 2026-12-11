package com.threatdetection.assessment.service;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.threatdetection.assessment.dto.OverviewSnapshotResponse;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DataAccessException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import java.util.function.Supplier;

@Component
public class OverviewSnapshotCache {
    private static final Logger log = LoggerFactory.getLogger(OverviewSnapshotCache.class);
    private static final String PREFIX = "tds:overview:v1:";
    private static final Duration LOCK_TTL = Duration.ofSeconds(10);
    private static final DefaultRedisScript<Long> UNLOCK = new DefaultRedisScript<>(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0", Long.class);

    private final ObjectProvider<StringRedisTemplate> redis;
    private final ObjectMapper mapper;
    private final Duration ttl;

    public OverviewSnapshotCache(ObjectProvider<StringRedisTemplate> redis, ObjectMapper mapper,
                                 @Value("${overview.cache-ttl-seconds:20}") int ttlSeconds) {
        this.redis = redis;
        this.mapper = mapper;
        this.ttl = Duration.ofSeconds(Math.max(15, Math.min(ttlSeconds, 30)));
    }

    public OverviewSnapshotResponse get(String scope, int hours, Supplier<OverviewSnapshotResponse> loader) {
        StringRedisTemplate template = redis.getIfAvailable();
        if (template == null) {
            return loader.get();
        }
        String key;
        String token = UUID.randomUUID().toString();
        try {
            String generation = template.opsForValue().get(PREFIX + "gen:" + scope);
            key = PREFIX + scope + ":" + (generation == null ? "0" : generation) + ":" + hours;
            long deadline = System.nanoTime() + Duration.ofMillis(650).toNanos();
            while (true) {
                String cached = template.opsForValue().get(key);
                if (cached != null) {
                    return mapper.readValue(cached, OverviewSnapshotResponse.class);
                }
                if (Boolean.TRUE.equals(template.opsForValue().setIfAbsent(key + ":lock", token, LOCK_TTL))) {
                    break;
                }
                if (System.nanoTime() >= deadline) {
                    return loader.get();
                }
                Thread.sleep(25);
            }
        } catch (DataAccessException | JsonProcessingException unavailable) {
            log.debug("Overview cache unavailable for {}", scope, unavailable);
            return loader.get();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Interrupted while waiting for overview snapshot", interrupted);
        }
        try {
            try {
                String cached = template.opsForValue().get(key);
                if (cached != null) {
                    return mapper.readValue(cached, OverviewSnapshotResponse.class);
                }
            } catch (DataAccessException | JsonProcessingException unavailable) {
                log.debug("Unable to read overview snapshot for {}", scope, unavailable);
            }
            OverviewSnapshotResponse snapshot = loader.get();
            try {
                template.opsForValue().set(key, mapper.writeValueAsString(snapshot), ttl);
            } catch (DataAccessException | JsonProcessingException unavailable) {
                log.debug("Unable to store overview snapshot for {}", scope, unavailable);
            }
            return snapshot;
        } finally {
            try {
                template.execute(UNLOCK, List.of(key + ":lock"), token);
            } catch (DataAccessException unavailable) {
                log.debug("Overview cache lock expires automatically for {}", scope, unavailable);
            }
        }
    }

    public void invalidate(String scope) {
        StringRedisTemplate template = redis.getIfAvailable();
        if (template != null) {
            try {
                template.opsForValue().increment(PREFIX + "gen:" + scope);
            } catch (DataAccessException unavailable) {
                log.warn("Overview cache invalidation failed for {}; existing entries expire within {}s",
                        scope, ttl.toSeconds());
            }
        }
    }

    static String customerScope(String customerId) {
        return "customer:" + Base64.getUrlEncoder().withoutPadding()
                .encodeToString(customerId.getBytes(StandardCharsets.UTF_8));
    }

    static String tenantScope(long tenantId) {
        return "tenant:" + tenantId;
    }
}
