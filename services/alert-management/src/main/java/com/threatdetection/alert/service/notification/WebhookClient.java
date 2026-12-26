package com.threatdetection.alert.service.notification;

import io.netty.resolver.AddressResolver;
import io.netty.resolver.AddressResolverGroup;
import io.netty.resolver.InetNameResolver;
import io.netty.util.concurrent.EventExecutor;
import io.netty.util.concurrent.Promise;
import org.springframework.http.ResponseEntity;
import org.springframework.http.client.reactive.ReactorClientHttpConnector;
import org.springframework.web.reactive.function.client.WebClient;
import reactor.core.publisher.Mono;
import reactor.core.scheduler.Schedulers;
import reactor.netty.http.client.HttpClient;

import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

final class WebhookClient {

    private static final List<String> INTERNAL_SERVICES = List.of(
            "alert-management", "customer-management", "api-gateway", "ml-detection", "tire",
            "postgres", "redis", "kafka", "data-ingestion", "threat-assessment", "threat-intelligence",
            "stream-processing", "config-server", "emqx", "logstash", "frontend", "zookeeper",
            "taskmanager", "flink-checkpoint-init", "topic-init", "host.docker.internal");
    private static final boolean IN_DOCKER = Files.exists(Path.of("/.dockerenv"));

    private static final ReactorClientHttpConnector CONNECTOR = new ReactorClientHttpConnector(
            HttpClient.create().followRedirect(false).responseTimeout(Duration.ofSeconds(10))
                    .resolver(new AddressResolverGroup<InetSocketAddress>() {
                        @Override
                        protected AddressResolver<InetSocketAddress> newResolver(EventExecutor executor) {
                            return new InetNameResolver(executor) {
                                @Override
                                protected void doResolve(String host, Promise<InetAddress> promise) {
                                    Schedulers.boundedElastic().schedule(() -> {
                                        try {
                                            promise.trySuccess(WebhookClient.resolve(host)[0]);
                                        } catch (Exception error) {
                                            promise.tryFailure(error);
                                        }
                                    });
                                }

                                @Override
                                protected void doResolveAll(String host, Promise<List<InetAddress>> promise) {
                                    Schedulers.boundedElastic().schedule(() -> {
                                        try {
                                            promise.trySuccess(Arrays.asList(WebhookClient.resolve(host)));
                                        } catch (Exception error) {
                                            promise.tryFailure(error);
                                        }
                                    });
                                }
                            }.asAddressResolver();
                        }
                    }));

    private WebhookClient() {}

    static Mono<ResponseEntity<Void>> post(WebClient.Builder builder, String url, Object body,
                                            Map<String, String> customHeaders, String idempotencyKey) {
        return Mono.fromCallable(() -> {
                    URI target = WebhookPolicy.destination(url);
                    resolve(target.getHost());
                    return target;
                }).subscribeOn(Schedulers.boundedElastic())
                .flatMap(target -> builder.clone().clientConnector(CONNECTOR).build().post().uri(target)
                        .headers(headers -> {
                            customHeaders.forEach((name, value) -> {
                                if (WebhookPolicy.isAllowedHeader(name)) headers.set(name, value);
                            });
                            if (idempotencyKey != null) headers.set("Idempotency-Key", idempotencyKey);
                        })
                        .bodyValue(body)
                        .retrieve()
                        .onStatus(status -> !status.is2xxSuccessful(),
                                response -> Mono.just(new IllegalStateException("Webhook returned an unsuccessful status")))
                        .toBodilessEntity())
                .onErrorMap(error -> new IllegalStateException("Webhook delivery failed"));
    }

    private static InetAddress[] resolve(String host) throws UnknownHostException {
        InetAddress[] addresses = WebhookPolicy.resolveAllowed(host);
        if (IN_DOCKER && Arrays.stream(addresses).anyMatch(address ->
                address.isSiteLocalAddress() || (address.getAddress().length == 16
                        && (address.getAddress()[0] & 0xfe) == 0xfc))) {
            List<InetAddress> targets = Arrays.asList(addresses);
            for (String service : INTERNAL_SERVICES) {
                try {
                    if (Arrays.stream(InetAddress.getAllByName(service)).anyMatch(targets::contains)) {
                        throw new IllegalArgumentException("Webhook destination is not permitted");
                    }
                } catch (UnknownHostException ignored) {
                    // Optional Compose services may be absent.
                }
            }
        }
        return addresses;
    }
}
