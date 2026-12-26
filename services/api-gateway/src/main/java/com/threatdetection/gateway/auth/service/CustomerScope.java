package com.threatdetection.gateway.auth.service;

import org.springframework.r2dbc.core.DatabaseClient;
import org.springframework.stereotype.Component;
import reactor.core.publisher.Mono;

@Component
public class CustomerScope {
    private final DatabaseClient databaseClient;

    public CustomerScope(DatabaseClient databaseClient) {
        this.databaseClient = databaseClient;
    }

    public Mono<Boolean> containsCustomer(Long tenantId, String customerId) {
        return belongsToTenant(tenantId, "customer_id", customerId);
    }

    public Mono<Boolean> containsEntity(Long tenantId, Long entityId) {
        return belongsToTenant(tenantId, "id", entityId);
    }

    private Mono<Boolean> belongsToTenant(Long tenantId, String column, Object key) {
        if (tenantId == null || tenantId <= 0 || key == null) return Mono.just(false);
        return databaseClient.sql("SELECT EXISTS (SELECT 1 FROM customers " +
                        "WHERE " + column + " = :customerId AND tenant_id = :tenantId) AS allowed")
                .bind("customerId", key)
                .bind("tenantId", tenantId)
                .map((row, metadata) -> Boolean.TRUE.equals(row.get("allowed", Boolean.class)))
                .one()
                .defaultIfEmpty(false);
    }
}
