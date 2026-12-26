package com.threatdetection.alert.service.notification;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.HttpStatus;
import org.springframework.web.reactive.function.client.ClientRequest;
import org.springframework.web.reactive.function.client.ClientResponse;
import org.springframework.web.reactive.function.client.WebClient;
import reactor.core.publisher.Mono;

import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.*;

class WebhookDeliveryValidationTest {
    @ParameterizedTest
    @ValueSource(strings = {"http://localhost/notify", "http://169.254.169.254/notify",
            "http://alert-management/notify", "http://[::1]/notify", "http://127.0.0.2/notify",
            "http://host.docker.internal/notify", "http://[fe80::1]/notify"})
    void unsafeDestinationsNeverReachTheTransport(String url) {
        var builder = WebClient.builder().exchangeFunction(request -> {
            throw new AssertionError("Disallowed destination reached the transport");
        });
        assertThatThrownBy(() -> WebhookClient.post(builder, url, Map.of(), Map.of(), null).block())
                .isInstanceOf(IllegalStateException.class);
    }

    @Test
    void keepsOrdinaryLanDeliveryAndDropsSensitiveHeaders() {
        AtomicReference<ClientRequest> outbound = new AtomicReference<>();
        var builder = WebClient.builder().exchangeFunction(request -> {
            outbound.set(request);
            return Mono.just(ClientResponse.create(HttpStatus.NO_CONTENT).build());
        });
        var headers = Map.of("x-AUTH-userId", "fixture", "x-internal-token", "fixture",
                "x-customer-id", "fixture", "X-TENANT-ID", "fixture", "hOSt", "fixture", "X-Event", "fixture");

        var response = WebhookClient.post(builder, "http://192.168.44.11/notify", Map.of(), headers, "event-1").block();

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.NO_CONTENT);
        assertThat(outbound.get().url().getHost()).isEqualTo("192.168.44.11");
        assertThat(outbound.get().headers()).doesNotContainKeys(
                "x-auth-userId", "x-internal-token", "x-customer-id", "X-TENANT-ID", "Host");
        assertThat(outbound.get().headers().getFirst("X-Event")).isEqualTo("fixture");
        assertThat(outbound.get().headers().getFirst("Idempotency-Key")).isEqualTo("event-1");
    }
}
