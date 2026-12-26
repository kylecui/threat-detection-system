package com.threatdetection.gateway.auth.filter;

import org.junit.jupiter.api.Test;
import org.springframework.cloud.gateway.filter.GatewayFilterChain;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.mock.http.server.reactive.MockServerHttpRequest;
import org.springframework.mock.web.server.MockServerWebExchange;
import org.springframework.r2dbc.core.DatabaseClient;
import org.springframework.r2dbc.core.RowsFetchSpec;
import reactor.core.publisher.Mono;

import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiFunction;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class RbacAuthorizationFilterTest {

    private static final List<HttpMethod> METHODS = List.of(
            HttpMethod.GET,
            HttpMethod.POST,
            HttpMethod.PUT,
            HttpMethod.PATCH,
            HttpMethod.DELETE,
            HttpMethod.HEAD,
            HttpMethod.OPTIONS);

    private final RbacAuthorizationFilter filter =
            new RbacAuthorizationFilter(mock(DatabaseClient.class));

    @Test
    void notificationConfigurationRejectsEveryMethodForNonSuperAdminRoles() {
        for (String role : List.of("CUSTOMER_USER", "CUSTOMER_ADMIN", "TENANT_ADMIN")) {
            for (HttpMethod method : METHODS) {
                AtomicBoolean invoked = new AtomicBoolean(false);
                MockServerWebExchange exchange = exchange(method, role);
                GatewayFilterChain chain = ignored -> {
                    invoked.set(true);
                    return Mono.empty();
                };

                filter.filter(exchange, chain).block();

                assertThat(exchange.getResponse().getStatusCode())
                        .as("%s %s", role, method)
                        .isEqualTo(HttpStatus.FORBIDDEN);
                assertThat(invoked).as("downstream chain for %s %s", role, method).isFalse();
            }
        }
    }

    @Test
    void notificationConfigurationAllowsSuperAdminToReachGatewayRoute() {
        for (HttpMethod method : METHODS) {
            AtomicBoolean invoked = new AtomicBoolean(false);
            MockServerWebExchange exchange = exchange(method, "SUPER_ADMIN");

            filter.filter(exchange, ignored -> {
                invoked.set(true);
                return Mono.empty();
            }).block();

            assertThat(invoked).as("downstream chain for %s", method).isTrue();
            assertThat(exchange.getResponse().getStatusCode()).isNull();
        }
    }

    @Test
    void customerReadinessAlwaysUsesTheAuthenticatedCustomer() {
        var exchange = readiness("CUSTOMER_ADMIN", "?customer_id=other&customerId=also-other&customer_ids=other&customer_ids=third");
        filter.filter(exchange, scoped -> {
            var params = scoped.getRequest().getQueryParams();
            assertThat(params.get("customer_id")).containsExactly("customer-1");
            assertThat(params.get("customerId")).containsExactly("customer-1");
            assertThat(params.get("customer_ids")).containsExactly("customer-1");
            return Mono.empty();
        }).block();
        assertThat(exchange.getResponse().getStatusCode()).isNull();
    }

    @Test
    void tenantAggregateUsesTheAuthenticatedTenant() {
        var exchange = readiness("TENANT_ADMIN", "?tenant_id=99");
        filter.filter(exchange, scoped -> {
            var params = scoped.getRequest().getQueryParams();
            assertThat(params.get("tenant_id")).containsExactly("1");
            assertThat(params.containsKey("customer_id")).isFalse();
            return Mono.empty();
        }).block();
        assertThat(exchange.getResponse().getStatusCode()).isNull();
    }

    @Test
    @SuppressWarnings("unchecked")
    void tenantReadinessValidatesThePreferredCustomerAndNormalizesBothAliases() {
        var database = mock(DatabaseClient.class);
        var query = mock(DatabaseClient.GenericExecuteSpec.class);
        RowsFetchSpec<Boolean> rows = mock(RowsFetchSpec.class);
        when(database.sql(anyString())).thenReturn(query);
        when(query.bind("customerId", "customer-1")).thenReturn(query);
        when(query.bind("customerId", "other")).thenReturn(query);
        when(query.bind("tenantId", 1L)).thenReturn(query);
        when(query.map(any(BiFunction.class))).thenReturn(rows);
        when(rows.one()).thenReturn(Mono.just(true), Mono.just(false));
        var tenantFilter = new RbacAuthorizationFilter(database);

        var allowed = readiness("TENANT_ADMIN", "?customer_id=customer-1&customerId=customer-1");
        tenantFilter.filter(allowed, scoped -> {
            var params = scoped.getRequest().getQueryParams();
            assertThat(params.get("customer_id")).containsExactly("customer-1");
            assertThat(params.get("customerId")).containsExactly("customer-1");
            return Mono.empty();
        }).block();
        assertThat(allowed.getResponse().getStatusCode()).isNull();

        var denied = readiness("TENANT_ADMIN", "?customer_id=customer-1&customerId=other");
        when(rows.one()).thenReturn(Mono.just(true), Mono.just(false));
        var forwarded = new AtomicBoolean();
        tenantFilter.filter(denied, scoped -> {
            forwarded.set(true);
            return Mono.empty();
        }).block();
        assertThat(denied.getResponse().getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        assertThat(forwarded).isFalse();

        when(rows.one()).thenReturn(Mono.just(true), Mono.just(false));
        var plural = MockServerWebExchange.from(MockServerHttpRequest.get(
                        "/api/v1/assessment/grouped/tenant?customer_ids=customer-1,other")
                .header("X-Auth-Roles", "TENANT_ADMIN").header("X-Tenant-Id", "1").build());
        tenantFilter.filter(plural, ignored -> {
            throw new AssertionError("Cross-tenant request was forwarded");
        }).block();
        assertThat(plural.getResponse().getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
    }

    @Test
    void internalLogEndpointsAreClosedToExternalCallers() {
        for (String path : List.of("/api/v1/logs/batch", "/api/v1/logs/stats/reset")) {
            var request = MockServerWebExchange.from(MockServerHttpRequest.post(path)
                    .header("X-Auth-Roles", "SUPER_ADMIN").build());
            filter.filter(request, ignored -> { throw new AssertionError("Internal endpoint was forwarded"); }).block();
            assertThat(request.getResponse().getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        }
    }

    @Test
    void tenantAdminCanReadIntelligenceButCannotWriteIt() {
        for (HttpMethod method : List.of(HttpMethod.GET, HttpMethod.POST, HttpMethod.PUT, HttpMethod.DELETE)) {
            var request = MockServerWebExchange.from(MockServerHttpRequest
                    .method(method, "/api/v1/threat-intel/indicators/10")
                    .header("X-Auth-Roles", "TENANT_ADMIN").header("X-Tenant-Id", "1").build());
            AtomicBoolean forwarded = new AtomicBoolean();
            filter.filter(request, ignored -> { forwarded.set(true); return Mono.empty(); }).block();
            assertThat(forwarded.get()).isEqualTo(HttpMethod.GET.equals(method));
            if (!forwarded.get()) assertThat(request.getResponse().getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        }
    }

    private MockServerWebExchange readiness(String role, String query) {
        return MockServerWebExchange.from(MockServerHttpRequest
                .get("/api/v1/ml/train/data-readiness" + query)
                .header("X-Auth-Roles", role)
                .header("X-Customer-Id", "customer-1")
                .header("X-Tenant-Id", "1")
                .build());
    }

    private MockServerWebExchange exchange(HttpMethod method, String role) {
        return MockServerWebExchange.from(MockServerHttpRequest
                .method(method, "/api/notification-config/customer")
                .header("X-Auth-Roles", role)
                .header("X-Customer-Id", "customer-1")
                .header("X-Tenant-Id", "1")
                .build());
    }
}
