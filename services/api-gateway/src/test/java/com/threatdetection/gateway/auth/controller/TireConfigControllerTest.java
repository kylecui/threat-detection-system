package com.threatdetection.gateway.auth.controller;

import com.threatdetection.gateway.auth.entity.ConfigAssignment;
import com.threatdetection.gateway.auth.entity.TireCustomPlugin;
import com.threatdetection.gateway.auth.entity.UserConfig;
import com.threatdetection.gateway.auth.repository.ConfigAssignmentRepository;
import com.threatdetection.gateway.auth.repository.LlmProviderRepository;
import com.threatdetection.gateway.auth.repository.TireCustomPluginRepository;
import com.threatdetection.gateway.auth.repository.UserConfigRepository;
import com.threatdetection.gateway.auth.service.JwtTokenProvider;
import io.r2dbc.postgresql.codec.Json;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.mock.http.server.reactive.MockServerHttpRequest;
import org.springframework.mock.web.server.MockServerWebExchange;
import reactor.core.publisher.Mono;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class TireConfigControllerTest {

    private final JwtTokenProvider jwt = mock(JwtTokenProvider.class);
    private final LlmProviderRepository providers = mock(LlmProviderRepository.class);
    private final ConfigAssignmentRepository assignments = mock(ConfigAssignmentRepository.class);
    private final UserConfigRepository configs = mock(UserConfigRepository.class);

    @Test
    void updatesAssignmentWithoutReplacingMaskedOrOmittedKeys() {
        ConfigAssignment existing = ConfigAssignment.builder().id(9L).customerId("customer-a")
                .tireApiKeys(existingKeys()).build();
        when(assignments.findByCustomerIdForUpdate("customer-a")).thenReturn(Mono.just(existing));
        when(assignments.save(any(ConfigAssignment.class))).thenAnswer(invocation -> Mono.just(invocation.getArgument(0)));

        var response = new ConfigAssignmentController(assignments, providers, jwt,
                        mock(com.threatdetection.gateway.auth.service.CustomerScope.class))
                .assign("customer-a", Map.of("tireApiKeys", updates()), exchange("SUPER_ADMIN")).block();

        assertEquals(HttpStatus.OK, response.getStatusCode());
        assertEquals(9L, existing.getId());
        assertMerged(existing.getTireApiKeys());
    }

    @Test
    void updatesPersonalKeysAndReturnsStoredSwitches() {
        UserConfig existing = UserConfig.builder().id(3L).userId(7L).tireApiKeys(existingKeys()).build();
        when(configs.findByUserIdForUpdate(7L)).thenReturn(Mono.just(existing));
        when(configs.findByUserId(7L)).thenReturn(Mono.just(existing));
        when(configs.save(any(UserConfig.class))).thenAnswer(invocation -> Mono.just(invocation.getArgument(0)));
        when(assignments.findByCustomerId("customer-a")).thenReturn(Mono.empty());
        UserConfigController controller = new UserConfigController(configs, assignments, providers, jwt);

        var saved = controller.saveMyConfig(Map.of("tireApiKeys", updates(), "useOwnLlm", true, "useOwnTire", true),
                exchange("CUSTOMER_USER")).block();
        assertEquals(HttpStatus.OK, saved.getStatusCode());
        assertMerged(existing.getTireApiKeys());

        var read = controller.getMyConfig(exchange("CUSTOMER_USER")).block();
        assertEquals(HttpStatus.OK, read.getStatusCode());
        assertEquals(true, read.getBody().get("useOwnLlm"));
        assertEquals(true, read.getBody().get("useOwnTire"));
        assertEquals(Map.of("masked", "••••••", "omitted", "••••••", "replace", "••••••"),
                read.getBody().get("tireApiKeys"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "  "})
    void blankPluginKeyLeavesTheOriginalValue(String value) {
        TireCustomPluginRepository plugins = mock(TireCustomPluginRepository.class);
        TireCustomPlugin plugin = TireCustomPlugin.builder().id(11L).ownerType("SYSTEM").apiKey("old-key").build();
        when(plugins.findById(11L)).thenReturn(Mono.just(plugin));
        when(plugins.save(plugin)).thenReturn(Mono.just(plugin));

        var response = new TirePluginController(plugins, jwt)
                .update(11L, Map.of("apiKey", value), exchange("SUPER_ADMIN")).block();

        assertEquals(HttpStatus.OK, response.getStatusCode());
        assertEquals("old-key", plugin.getApiKey());
        assertEquals("••••••", response.getBody().get("apiKey"));
    }

    private MockServerWebExchange exchange(String role) {
        when(jwt.validateToken("test-token")).thenReturn(true);
        when(jwt.getRolesFromToken("test-token")).thenReturn(List.of(role));
        when(jwt.getUserIdFromToken("test-token")).thenReturn(7L);
        when(jwt.getCustomerIdFromToken("test-token")).thenReturn("customer-a");
        return MockServerWebExchange.from(
                MockServerHttpRequest.get("/test").header(HttpHeaders.AUTHORIZATION, "Bearer test-token"));
    }

    private static Json existingKeys() {
        return Json.of("""
                {"masked":"masked-original","omitted":"omitted-original","clear":"to-clear",
                 "remove":"to-remove","replace":"stale"}
                """);
    }

    private static Map<String, String> updates() {
        Map<String, String> changes = new HashMap<>();
        changes.put("masked", "••••••");
        changes.put("unknown-mask", "••••••");
        changes.put("clear", "");
        changes.put("remove", null);
        changes.put("replace", "new,value");
        return changes;
    }

    private static void assertMerged(Json keys) {
        Map<String, String> merged = TireApiKeys.parseUpdates(keys.asString());
        assertEquals("masked-original", merged.get("masked"));
        assertEquals("omitted-original", merged.get("omitted"));
        assertEquals("new,value", merged.get("replace"));
        assertFalse(merged.containsKey("clear"));
        assertFalse(merged.containsKey("remove"));
        assertFalse(merged.containsKey("unknown-mask"));
        assertEquals(3, merged.size());
    }
}
