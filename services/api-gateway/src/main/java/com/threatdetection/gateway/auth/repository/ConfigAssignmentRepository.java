package com.threatdetection.gateway.auth.repository;

import com.threatdetection.gateway.auth.entity.ConfigAssignment;
import org.springframework.data.r2dbc.repository.Query;
import org.springframework.data.r2dbc.repository.R2dbcRepository;
import org.springframework.data.repository.query.Param;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

public interface ConfigAssignmentRepository extends R2dbcRepository<ConfigAssignment, Long> {

    Mono<ConfigAssignment> findByCustomerId(String customerId);

    @Query("SELECT * FROM config_assignments WHERE customer_id = :customerId FOR UPDATE")
    Mono<ConfigAssignment> findByCustomerIdForUpdate(@Param("customerId") String customerId);

    @Query("SELECT a.* FROM config_assignments a JOIN customers c ON c.customer_id = a.customer_id " +
            "WHERE c.tenant_id = :tenantId")
    Flux<ConfigAssignment> findAllByTenantId(@Param("tenantId") Long tenantId);

    Mono<Void> deleteByCustomerId(String customerId);
}
