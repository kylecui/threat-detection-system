package com.threatdetection.customer.service;

import java.util.List;
import java.util.UUID;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DataAccessException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.server.ResponseStatusException;

@Component
@Slf4j
@RequiredArgsConstructor
final class CustomerAuthorizationInvalidator {
    private static final String PREFIX = "tds:{auth-v1}:";
    private static final DefaultRedisScript<Long> BEGIN = new DefaultRedisScript<>("""
            redis.call('SADD', KEYS[1], ARGV[1])
            redis.call('SET', KEYS[2], redis.call('INCR', KEYS[3]))
            for _, key in ipairs(redis.call('ZRANGE', KEYS[4], 0, -1)) do
              redis.call('UNLINK', key)
            end
            redis.call('DEL', KEYS[4])
            return 1
            """, Long.class);
    private static final DefaultRedisScript<Long> END = new DefaultRedisScript<>("""
            if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 1 then
              redis.call('SET', KEYS[2], redis.call('INCR', KEYS[3]))
              redis.call('SREM', KEYS[1], ARGV[1])
            end
            return 1
            """, Long.class);

    private final StringRedisTemplate redis;
    @Value("${AUTH_CACHE_TTL_SECONDS:30}")
    private long cacheTtl;

    void begin(String customerId) {
        if (cacheTtl == 0) {
            return;
        }
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Customer authorization requires an active transaction");
        }
        String scope = PREFIX + "c:" + customerId;
        List<String> keys = List.of(scope + ":writers", scope + ":revision",
                PREFIX + "revision-clock", scope + ":accounts");
        String writer = UUID.randomUUID().toString();
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override
            public void afterCompletion(int status) {
                try {
                    redis.execute(END, keys, writer);
                } catch (DataAccessException error) {
                    // Leaving the marker in place keeps authorization reads on the database.
                    log.warn("Customer authorization invalidation did not finish for {}", customerId);
                }
            }
        });
        try {
            if (!Long.valueOf(1).equals(redis.execute(BEGIN, keys, writer))) {
                throw cacheUnavailable();
            }
        } catch (DataAccessException error) {
            throw cacheUnavailable();
        }
    }

    private ResponseStatusException cacheUnavailable() {
        return new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Authorization cache unavailable for lifecycle changes");
    }
}

