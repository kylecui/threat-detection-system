package com.threatdetection.gateway.auth.controller;

import com.threatdetection.gateway.auth.entity.ConfigAssignment;
import com.threatdetection.gateway.auth.entity.EntityGroup;
import com.threatdetection.gateway.auth.entity.LlmProvider;
import com.threatdetection.gateway.auth.entity.UserConfig;
import com.threatdetection.gateway.auth.repository.*;
import com.threatdetection.gateway.auth.service.CustomerScope;
import com.threatdetection.gateway.auth.service.JwtTokenProvider;
import com.threatdetection.gateway.auth.service.LlmRuntimeConfigService;
import com.threatdetection.gateway.auth.service.SecretEncryptionService;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.mock.http.server.reactive.MockServerHttpRequest;
import org.springframework.mock.web.server.MockServerWebExchange;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

class ConfigOwnershipTest {
    private final JwtTokenProvider jwt = mock(JwtTokenProvider.class);
    private final CustomerScope scope = mock(CustomerScope.class);
    private final ConfigAssignmentRepository assignments = mock(ConfigAssignmentRepository.class);
    private final UserConfigRepository configs = mock(UserConfigRepository.class);
    private final LlmProviderRepository providers = mock(LlmProviderRepository.class);

    @Test
    void userCannotBindAnotherTenantsProvider() {
        when(assignments.findByCustomerId("mine")).thenReturn(Mono.empty());
        when(providers.findById(9L)).thenReturn(Mono.just(foreignProvider()));

        var controller = new UserConfigController(configs, assignments, providers, jwt);
        var result = controller.saveMyConfig(Map.of("llmProviderId", 9L), caller("CUSTOMER_ADMIN")).block();

        assertThat(result.getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        verifyNoInteractions(configs);
    }

    @Test
    void runtimeIgnoresAStoredForeignProviderBeforeDecryption() {
        var encryption = mock(SecretEncryptionService.class);
        when(assignments.findByCustomerId("mine")).thenReturn(Mono.empty());
        when(configs.findByUserId(7L)).thenReturn(Mono.just(UserConfig.builder()
                .userId(7L).llmProviderId(9L).useOwnLlm(true).build()));
        when(providers.findById(9L)).thenReturn(Mono.just(foreignProvider()));
        var runtime = new LlmRuntimeConfigService(configs, assignments, providers,
                mock(SystemConfigRepository.class), encryption);

        var result = runtime.resolve(7L, "mine", 42L).block();

        assertThat(result).containsEntry("configured", false);
        assertThat(result).containsEntry("source", "user_own_unavailable");
        verifyNoInteractions(encryption);
    }

    @Test
    void assignmentOperationsAreScopedToTheTenant() {
        when(scope.containsCustomer(42L, "other")).thenReturn(Mono.just(false));
        var controller = new ConfigAssignmentController(assignments, providers, jwt, scope);
        var caller = caller("TENANT_ADMIN");

        assertThat(controller.getAssignment("other", caller).block().getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        assertThat(controller.assign("other", Map.of(), caller).block().getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        assertThat(controller.unassign("other", caller).block().getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        verifyNoInteractions(assignments);

        when(assignments.findAllByTenantId(42L)).thenReturn(Flux.just(
                ConfigAssignment.builder().customerId("mine").build()));
        assertThat(controller.listAll(caller).block().getBody()).singleElement()
                .satisfies(row -> assertThat(row).containsEntry("customerId", "mine"));
        verify(assignments, never()).findAll();
    }

    @Test
    void inheritanceAndGroupMembershipRejectForeignCustomerIds() {
        when(scope.containsEntity(42L, 17L)).thenReturn(Mono.just(false));
        var rules = mock(ConfigInheritanceRepository.class);
        var inheritance = new ConfigInheritanceController(rules, jwt, scope);
        var caller = caller("TENANT_ADMIN");
        assertThat(inheritance.getEntityLocks("customer", 17L, caller).block().getStatusCode())
                .isEqualTo(HttpStatus.FORBIDDEN);
        assertThat(inheritance.upsertLockMode("customer", 17L, "llm", Map.of("lockMode", "default"), caller)
                .block().getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        assertThat(inheritance.deleteAllEntityLocks("customer", 17L, caller).block().getStatusCode())
                .isEqualTo(HttpStatus.FORBIDDEN);
        verifyNoInteractions(rules);

        var groups = mock(EntityGroupRepository.class);
        var members = mock(EntityGroupMemberRepository.class);
        when(groups.findById(3L)).thenReturn(Mono.just(EntityGroup.builder().id(3L).tenantId(42L).build()));
        var entityGroup = new EntityGroupController(groups, members, rules, jwt, scope);
        for (String type : List.of("customer", "tenant")) {
            assertThat(entityGroup.addMember(3L, Map.of("entityType", type, "entityId", 17L), caller)
                    .block().getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        }
        verifyNoInteractions(members);
    }

    private LlmProvider foreignProvider() {
        return LlmProvider.builder().id(9L).enabled(true).ownerType("TENANT").ownerId(99L)
                .apiKey("fixture").build();
    }

    private MockServerWebExchange caller(String role) {
        when(jwt.validateToken("test-token")).thenReturn(true);
        when(jwt.getUserIdFromToken("test-token")).thenReturn(7L);
        when(jwt.getTenantIdFromToken("test-token")).thenReturn(42L);
        when(jwt.getCustomerIdFromToken("test-token")).thenReturn("mine");
        when(jwt.getRolesFromToken("test-token")).thenReturn(List.of(role));
        return MockServerWebExchange.from(MockServerHttpRequest.get("/test")
                .header(HttpHeaders.AUTHORIZATION, "Bearer test-token"));
    }
}
