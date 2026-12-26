package com.threatdetection.customer.notification.service;

import com.threatdetection.customer.notification.dto.NotificationConfigRequest;
import com.threatdetection.customer.notification.model.NotificationConfig;
import com.threatdetection.customer.notification.repository.NotificationConfigRepository;
import com.threatdetection.customer.repository.CustomerRepository;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

class WebhookConfigValidationTest {
    private final CustomerRepository customers = mock(CustomerRepository.class);
    private final NotificationConfigRepository configs = mock(NotificationConfigRepository.class);
    private final NotificationConfigService service = new NotificationConfigService(configs, customers);

    @ParameterizedTest
    @ValueSource(strings = {"http://localhost/notify", "http://169.254.169.254/notify",
            "http://alert-management/notify", "http://[::1]/notify", "http://metadata.google.internal/notify"})
    void eachWebhookFieldRejectsUnsafeDestinations(String url) {
        when(customers.existsByCustomerId("mine")).thenReturn(true);
        when(configs.findByCustomerId("mine")).thenReturn(Optional.empty());
        var request = new NotificationConfigRequest();
        request.setWebhookUrl(url);
        assertThatThrownBy(() -> service.createOrUpdateConfig("mine", request))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST));
        request.setWebhookUrl(null);
        request.setSlackWebhookUrl(url);
        assertThatThrownBy(() -> service.createOrUpdateConfig("mine", request))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST));
        verify(configs, never()).save(any());
    }

    @Test
    void acceptsLanDestinationAndDropsIdentityHeadersBeforeSaving() {
        when(customers.existsByCustomerId("mine")).thenReturn(true);
        when(configs.findByCustomerId("mine")).thenReturn(Optional.empty());
        when(configs.save(any(NotificationConfig.class))).thenAnswer(invocation -> invocation.getArgument(0));
        var request = new NotificationConfigRequest();
        request.setWebhookUrl("http://192.168.44.11/notify");
        request.setWebhookHeaders(Map.of("x-AUTH-Roles", "fixture", "X-INTERNAL-SERVICE", "fixture",
                "X-Customer-ID", "fixture", "X-Tenant-ID", "fixture", "hOsT", "fixture", "X-Correlation-Id", "good"));

        var response = service.createOrUpdateConfig("mine", request);

        assertThat(response.getWebhookUrl()).isEqualTo(request.getWebhookUrl());
        assertThat(response.getWebhookHeaders()).isEqualTo(Map.of("X-Correlation-Id", "good"));
    }
}
