package com.threatdetection.gateway.filter;

import com.threatdetection.gateway.auth.service.GatewayIdentityService.Identity;
import io.netty.util.NetUtil;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.ReactiveStringRedisTemplate;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.server.reactive.ServerHttpRequest;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ServerWebExchange;
import org.springframework.web.server.WebFilterChain;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;
import reactor.core.scheduler.Schedulers;

import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Arrays;
import java.util.List;

/** Atomically rate limits verified identities and anonymous socket clients across gateways. */
@Component
public class RateLimitFilter {
    private static final String PREFIX = "tds:gateway-rate:v1:";
    private static final RedisScript<Long> TOKEN_BUCKET = RedisScript.of("""
            local clock = redis.call('TIME')
            local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
            local capacity = tonumber(ARGV[1]) * 1000
            local refill = tonumber(ARGV[2])
            local saved = redis.call('HMGET', KEYS[1], 'tokens', 'time')
            local previous = tonumber(saved[2]) or now
            local tokens = math.min(capacity, (tonumber(saved[1]) or capacity)
                                             + math.max(0, now - previous) * refill)
            local allowed = 0
            if tokens >= 1000 then
                tokens = tokens - 1000
                allowed = 1
            end
            redis.call('HSET', KEYS[1], 'tokens', tokens, 'time', math.max(now, previous))
            redis.call('PEXPIRE', KEYS[1], math.max(1000, math.ceil(capacity / refill)))
            return allowed
            """, Long.class);

    private final ReactiveStringRedisTemplate redis;
    private final boolean enabled;
    private final int anonymousCapacity;
    private final int anonymousRefill;
    private final int userCapacity;
    private final int userRefill;
    private final List<Network> trustedProxies;
    private final Mono<List<byte[]>> trustedProxyAddresses;
    private final Duration timeout;

    public RateLimitFilter(ReactiveStringRedisTemplate redis,
                           @Value("${gateway.rate-limit.enabled:true}") boolean enabled,
                           @Value("${gateway.rate-limit.capacity:100}") int anonymousCapacity,
                           @Value("${gateway.rate-limit.refill-rate:10}") int anonymousRefill,
                           @Value("${gateway.rate-limit.user-capacity:100}") int userCapacity,
                           @Value("${gateway.rate-limit.user-burst-bonus:100}") int userBurstBonus,
                           @Value("${gateway.rate-limit.user-refill-rate:10}") int userRefill,
                           @Value("${gateway.rate-limit.trusted-proxies:}") String trustedProxies,
                           @Value("${gateway.rate-limit.trusted-proxy-hosts:}") String trustedProxyHosts,
                           @Value("${gateway.redis-operation-timeout-ms:250}") long timeoutMs) {
        if (anonymousCapacity < 1 || anonymousRefill < 1 || userCapacity < 1 || userBurstBonus < 0 || userRefill < 1 || timeoutMs < 1) {
            throw new IllegalArgumentException("Rate limits and Redis timeout must be positive");
        }
        this.redis = redis;
        this.enabled = enabled;
        this.anonymousCapacity = anonymousCapacity;
        this.anonymousRefill = anonymousRefill;
        this.userCapacity = Math.addExact(userCapacity, userBurstBonus);
        this.userRefill = userRefill;
        this.trustedProxies = Arrays.stream(trustedProxies.split(","))
                .map(String::trim)
                .filter(value -> !value.isEmpty())
                .map(Network::parse)
                .toList();
        this.timeout = Duration.ofMillis(timeoutMs);
        this.trustedProxyAddresses = Flux.fromArray(trustedProxyHosts.split(","))
                .map(String::trim)
                .filter(host -> !host.isEmpty())
                .flatMap(host -> Mono.fromCallable(() -> InetAddress.getAllByName(host))
                        .subscribeOn(Schedulers.boundedElastic())
                        .timeout(timeout)
                        .onErrorResume(error -> Mono.empty()))
                .flatMap(Flux::fromArray)
                .map(InetAddress::getAddress)
                .collectList()
                .cache(Duration.ofSeconds(15));
    }

    public Mono<Void> filter(ServerWebExchange exchange, Identity authenticated, WebFilterChain chain) {
        if (!enabled) {
            return chain.filter(exchange);
        }
        boolean anonymous = authenticated == null;
        Mono<String> key = anonymous
                ? clientIp(exchange.getRequest()).map(ip -> PREFIX + "ip:" + ip)
                : Mono.just(PREFIX + "user:" + authenticated.userId() + ":tenant:" + authenticated.tenantId());
        List<String> args = List.of(Integer.toString(anonymous ? anonymousCapacity : userCapacity),
                Integer.toString(anonymous ? anonymousRefill : userRefill));
        return key.flatMap(bucket -> redis.execute(TOKEN_BUCKET, List.of(bucket), args)
                        .next()
                        .timeout(timeout)
                        .onErrorReturn(-1L)
                        .defaultIfEmpty(-1L))
                .flatMap(allowed -> {
                    if (allowed == 0L) {
                        return reject(exchange, HttpStatus.TOO_MANY_REQUESTS, "Too Many Requests");
                    }
                    // During a Redis outage, permit already verified accounts. Keep anonymous
                    // traffic behind the public limit, including login and invalid credentials.
                    if (allowed < 0L && anonymous) {
                        return reject(exchange, HttpStatus.SERVICE_UNAVAILABLE, "Rate limit unavailable");
                    }
                    return chain.filter(exchange);
                });
    }

    Mono<String> clientIp(ServerHttpRequest request) {
        String forwarded = request.getHeaders().getFirst("X-Forwarded-For");
        if (forwarded == null || forwarded.length() > 2048) {
            return Mono.just(clientIp(request, null, List.of()));
        }
        return trustedProxyAddresses.map(proxies -> clientIp(request, forwarded, proxies));
    }

    private String clientIp(ServerHttpRequest request, String forwarded, List<byte[]> proxies) {
        InetSocketAddress peer = request.getRemoteAddress();
        if (peer == null || peer.getAddress() == null) {
            return "unknown";
        }
        byte[] socket = peer.getAddress().getAddress();
        byte[] address = socket;
        if (forwarded != null && trusted(address, proxies)) {
            String[] hops = forwarded.split(",", -1);
            if (hops.length <= 16) {
                for (int i = hops.length - 1; i >= 0 && trusted(address, proxies); i--) {
                    byte[] hop = NetUtil.createByteArrayFromIpAddressString(hops[i].strip());
                    if (hop == null) {
                        address = socket;
                        break;
                    }
                    address = hop;
                }
            }
        }
        try {
            return InetAddress.getByAddress(address).getHostAddress();
        } catch (UnknownHostException impossible) {
            return "unknown";
        }
    }

    private boolean trusted(byte[] address, List<byte[]> proxies) {
        return trustedProxies.stream().anyMatch(network -> network.contains(address))
                || proxies.stream().anyMatch(proxy -> Arrays.equals(address, proxy));
    }

    private Mono<Void> reject(ServerWebExchange exchange, HttpStatus status, String message) {
        var response = exchange.getResponse();
        response.setStatusCode(status);
        response.getHeaders().setContentType(MediaType.APPLICATION_JSON);
        response.getHeaders().set(HttpHeaders.RETRY_AFTER, "1");
        byte[] body = ("{\"error\":\"" + message + "\"}").getBytes(StandardCharsets.UTF_8);
        return response.writeWith(Mono.just(response.bufferFactory().wrap(body)));
    }

    private record Network(byte[] address, int prefix) {
        static Network parse(String cidr) {
            String[] parts = cidr.split("/", -1);
            byte[] address = NetUtil.createByteArrayFromIpAddressString(parts[0]);
            if (address == null || parts.length > 2) {
                throw new IllegalArgumentException("Invalid trusted proxy CIDR: " + cidr);
            }
            int prefix = parts.length == 1 ? address.length * 8 : Integer.parseInt(parts[1]);
            if (prefix < 1 || prefix > address.length * 8) {
                throw new IllegalArgumentException("Invalid trusted proxy prefix: " + cidr);
            }
            return new Network(address, prefix);
        }

        boolean contains(byte[] peer) {
            if (peer.length != address.length) {
                return false;
            }
            int whole = prefix / 8;
            int remainder = prefix % 8;
            return Arrays.equals(address, 0, whole, peer, 0, whole)
                    && (remainder == 0 || ((address[whole] ^ peer[whole]) & (0xff << (8 - remainder))) == 0);
        }
    }
}
