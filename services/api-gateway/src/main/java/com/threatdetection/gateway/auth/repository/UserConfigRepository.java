package com.threatdetection.gateway.auth.repository;

import com.threatdetection.gateway.auth.entity.UserConfig;
import org.springframework.data.r2dbc.repository.Query;
import org.springframework.data.r2dbc.repository.R2dbcRepository;
import org.springframework.data.repository.query.Param;
import reactor.core.publisher.Mono;

public interface UserConfigRepository extends R2dbcRepository<UserConfig, Long> {

    Mono<UserConfig> findByUserId(Long userId);

    @Query("SELECT * FROM user_configs WHERE user_id = :userId FOR UPDATE")
    Mono<UserConfig> findByUserIdForUpdate(@Param("userId") Long userId);

    Mono<Void> deleteByUserId(Long userId);
}
