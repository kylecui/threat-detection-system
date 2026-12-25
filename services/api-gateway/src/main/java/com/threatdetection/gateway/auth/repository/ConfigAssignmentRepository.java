package com.threatdetection.gateway.auth.repository;

import com.threatdetection.gateway.auth.entity.ConfigAssignment;
import org.springframework.data.r2dbc.repository.Query;
import org.springframework.data.r2dbc.repository.R2dbcRepository;
import org.springframework.data.repository.query.Param;
import reactor.core.publisher.Mono;

public interface ConfigAssignmentRepository extends R2dbcRepository<ConfigAssignment, Long> {

    Mono<ConfigAssignment> findByCustomerId(String customerId);

    @Query("SELECT * FROM config_assignments WHERE customer_id = :customerId FOR UPDATE")
    Mono<ConfigAssignment> findByCustomerIdForUpdate(@Param("customerId") String customerId);

    Mono<Void> deleteByCustomerId(String customerId);
}
