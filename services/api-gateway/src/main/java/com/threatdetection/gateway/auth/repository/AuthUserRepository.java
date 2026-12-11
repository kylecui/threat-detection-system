package com.threatdetection.gateway.auth.repository;

import com.threatdetection.gateway.auth.entity.AuthUser;
import org.springframework.data.r2dbc.repository.Query;
import org.springframework.data.r2dbc.repository.R2dbcRepository;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

public interface AuthUserRepository extends R2dbcRepository<AuthUser, Long> {

    Mono<AuthUser> findByUsername(String username);
    @Query("SELECT * FROM auth_users WHERE id = :id FOR UPDATE")
    Mono<AuthUser> lockById(Long id);

    Mono<Boolean> existsByUsername(String username);

    Flux<AuthUser> findByTenantId(Long tenantId);

    Flux<AuthUser> findByCustomerId(String customerId);

    Flux<AuthUser> findByTenantIdAndCustomerId(Long tenantId, String customerId);
}
