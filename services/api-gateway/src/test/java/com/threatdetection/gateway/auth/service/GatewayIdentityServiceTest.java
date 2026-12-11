package com.threatdetection.gateway.auth.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.threatdetection.gateway.auth.service.GatewayIdentityService.Identity;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.ReactiveStringRedisTemplate;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.r2dbc.core.DatabaseClient;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;
import reactor.test.StepVerifier;

import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class GatewayIdentityServiceTest {
    private final DatabaseClient database = mock(DatabaseClient.class);
    private final ReactiveStringRedisTemplate redis = mock(ReactiveStringRedisTemplate.class);
    private final SimpleMeterRegistry meters = new SimpleMeterRegistry();
    private final GatewayIdentityService identities = new GatewayIdentityService(
            database, redis, new ObjectMapper(), meters, 30, 250);

    @Test
    void cachedSnapshotDoesNotQueryPostgresOrReadRoleClaims() {
        when(redis.execute(org.mockito.ArgumentMatchers.<RedisScript<String>>any(),
                eq(List.of("tds:{auth-v1}:account:41", "tds:{auth-v1}:revision-clock",
                        "tds:{auth-v1}:u:41:writers")), eq(List.of())))
                .thenReturn(Flux.just("""
                        H:{"identity":{"userId":41,"username":"alice","tenantId":2,"customerId":"fixture",
                        "roles":["CUSTOMER_USER"]},"scopes":[]}
                        """));

        StepVerifier.create(identities.find(41)).expectNext(
                new Identity(41, "alice", 2L, "fixture", List.of("CUSTOMER_USER")))
                .verifyComplete();

        verifyNoInteractions(database);
        assertThat(meters.get("gateway.auth.cache.hits").counter().count()).isEqualTo(1);
        assertThat(meters.get("gateway.auth.database.lookups").counter().count()).isZero();
    }

    @Test
    void userWriteFencesTheAccountBeforeMutationAndFreesItAfterward() {
        var steps = new ArrayList<String>();
        when(redis.execute(org.mockito.ArgumentMatchers.<RedisScript<Long>>any(), anyList(), anyList()))
                .thenAnswer(call -> {
                    RedisScript<Long> script = call.getArgument(0);
                    List<String> keys = call.getArgument(1);
                    assertThat(keys).containsExactly("tds:{auth-v1}:u:41:writers",
                            "tds:{auth-v1}:u:41:revision", "tds:{auth-v1}:revision-clock",
                            "tds:{auth-v1}:u:41:accounts", "tds:{auth-v1}:account:41");
                    return Flux.defer(() -> {
                        steps.add(script.getScriptAsString().contains("SADD") ? "begin" : "end");
                        return Flux.just(1L);
                    });
                });

        StepVerifier.create(identities.withUserWrite(41, () -> Mono.fromSupplier(() -> {
            steps.add("mutation");
            return "updated";
        }))).expectNext("updated").verifyComplete();

        assertThat(steps).containsExactly("begin", "mutation", "end");
    }

    @Test
    void lifecycleWriterNeverMutatesWhenRedisFenceCannotBeEstablished() {
        when(redis.execute(org.mockito.ArgumentMatchers.<RedisScript<Long>>any(), any(), any()))
                .thenReturn(Flux.error(new IllegalStateException("Redis unavailable")));

        StepVerifier.create(identities.withTenantWrite(2,
                () -> Mono.error(new AssertionError("Database mutation must not run"))))
                .expectErrorMatches(error -> error instanceof org.springframework.web.server.ResponseStatusException
                        && error.getMessage().contains("503"))
                .verify();
    }
}
