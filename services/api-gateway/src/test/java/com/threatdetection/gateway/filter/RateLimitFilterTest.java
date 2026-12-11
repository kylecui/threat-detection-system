package com.threatdetection.gateway.filter;

import com.threatdetection.gateway.auth.service.GatewayIdentityService.Identity;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.ReactiveStringRedisTemplate;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.http.HttpStatus;
import org.springframework.mock.http.server.reactive.MockServerHttpRequest;
import org.springframework.mock.web.server.MockServerWebExchange;
import org.springframework.web.server.WebFilterChain;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;
import reactor.test.StepVerifier;

import java.net.InetSocketAddress;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class RateLimitFilterTest {
    private final ReactiveStringRedisTemplate redis = mock(ReactiveStringRedisTemplate.class);
    private final RateLimitFilter filter = new RateLimitFilter(redis, true, 100, 10, 50, 0, 5,
            "172.18.0.8/32", "", 250);
    private final WebFilterChain accept = exchange -> {
        exchange.getResponse().setStatusCode(HttpStatus.OK);
        return Mono.empty();
    };

    @Test
    void sameNatUsesIndependentAuthenticatedBuckets() {
        var first = exchange("203.0.113.4", "");
        var second = exchange("203.0.113.4", "");
        when(redis.execute(org.mockito.ArgumentMatchers.<RedisScript<Long>>any(),
                eq(List.of("tds:gateway-rate:v1:user:41:tenant:12")), eq(List.of("50", "5"))))
                .thenReturn(Flux.just(0L));
        when(redis.execute(org.mockito.ArgumentMatchers.<RedisScript<Long>>any(),
                eq(List.of("tds:gateway-rate:v1:user:42:tenant:12")), eq(List.of("50", "5"))))
                .thenReturn(Flux.just(1L));

        StepVerifier.create(filter.filter(first, identity(41), accept)).verifyComplete();
        StepVerifier.create(filter.filter(second, identity(42), accept)).verifyComplete();

        assertThat(first.getResponse().getStatusCode()).isEqualTo(HttpStatus.TOO_MANY_REQUESTS);
        assertThat(second.getResponse().getStatusCode()).isEqualTo(HttpStatus.OK);
    }

    @Test
    void directAndProxiedClientsCannotSelectTheirOwnForwardedBucket() {
        assertThat(filter.clientIp(exchange("203.0.113.4", "192.0.2.88").getRequest()).block())
                .isEqualTo("203.0.113.4");
        assertThat(filter.clientIp(exchange("172.18.0.8", "192.0.2.88, 203.0.113.4").getRequest()).block())
                .isEqualTo("203.0.113.4");
        assertThat(filter.clientIp(exchange("172.18.0.8", "203.0.113.4, invalid").getRequest()).block())
                .isEqualTo("172.18.0.8");
        verifyNoInteractions(redis);
    }

    @Test
    void redisOutageBlocksAnonymousAndPreservesAlreadyVerifiedTraffic() {
        when(redis.execute(org.mockito.ArgumentMatchers.<RedisScript<Long>>any(), any(), any()))
                .thenReturn(Flux.error(new IllegalStateException("redis unavailable")));
        var anonymous = exchange("203.0.113.4", "");
        var authenticated = exchange("203.0.113.4", "");

        StepVerifier.create(filter.filter(anonymous, null, accept)).verifyComplete();
        StepVerifier.create(filter.filter(authenticated, identity(41), accept)).verifyComplete();

        assertThat(anonymous.getResponse().getStatusCode()).isEqualTo(HttpStatus.SERVICE_UNAVAILABLE);
        assertThat(authenticated.getResponse().getStatusCode()).isEqualTo(HttpStatus.OK);
    }

    private static MockServerWebExchange exchange(String peerIp, String forwarded) {
        var builder = MockServerHttpRequest.get("/api/v1/alerts")
                .remoteAddress(new InetSocketAddress(peerIp, 8010));
        if (!forwarded.isEmpty()) {
            builder.header("X-Forwarded-For", forwarded);
        }
        return MockServerWebExchange.from(builder.build());
    }

    private static Identity identity(long id) {
        return new Identity(id, "alice", 12L, null, List.of("TENANT_ADMIN"));
    }
}
