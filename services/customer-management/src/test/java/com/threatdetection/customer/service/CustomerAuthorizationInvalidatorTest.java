package com.threatdetection.customer.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.when;
import static org.mockito.Mockito.verify;

import java.util.List;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.http.HttpStatus;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.server.ResponseStatusException;

import static org.mockito.Mockito.mock;

class CustomerAuthorizationInvalidatorTest {
    private final StringRedisTemplate redis = mock(StringRedisTemplate.class);
    private final CustomerAuthorizationInvalidator invalidator = new CustomerAuthorizationInvalidator(redis);
    private final List<String> keys = List.of(
            "tds:{auth-v1}:c:customer-test:writers", "tds:{auth-v1}:c:customer-test:revision",
            "tds:{auth-v1}:revision-clock", "tds:{auth-v1}:c:customer-test:accounts");

    @BeforeEach
    void beginTransaction() {
        ReflectionTestUtils.setField(invalidator, "cacheTtl", 30L);
        TransactionSynchronizationManager.setActualTransactionActive(true);
        TransactionSynchronizationManager.initSynchronization();
    }

    @AfterEach
    void clearTransaction() {
        TransactionSynchronizationManager.clearSynchronization();
        TransactionSynchronizationManager.setActualTransactionActive(false);
    }

    @Test
    @SuppressWarnings({"unchecked", "rawtypes"})
    void deletesIndexedAccountSnapshotsBeforeWriteAndReleasesOwnFenceAfterCommit() {
        when(redis.execute(any(DefaultRedisScript.class), eq(keys), any(String.class))).thenReturn(1L);
        invalidator.begin("customer-test");

        ArgumentCaptor<DefaultRedisScript> begin = ArgumentCaptor.forClass(DefaultRedisScript.class);
        ArgumentCaptor<String> writer = ArgumentCaptor.forClass(String.class);
        verify(redis).execute(begin.capture(), eq(keys), writer.capture());
        assertThat(begin.getValue().getScriptAsString()).contains("SADD", "INCR", "UNLINK");
        List<TransactionSynchronization> synchronizations = TransactionSynchronizationManager.getSynchronizations();
        assertThat(synchronizations).hasSize(1);
        synchronizations.getFirst().afterCompletion(TransactionSynchronization.STATUS_COMMITTED);

        ArgumentCaptor<DefaultRedisScript> scripts = ArgumentCaptor.forClass(DefaultRedisScript.class);
        verify(redis, org.mockito.Mockito.times(2)).execute(scripts.capture(), eq(keys), eq(writer.getValue()));
        assertThat(scripts.getAllValues().getLast().getScriptAsString()).contains("INCR", "SREM");
    }

    @Test
    @SuppressWarnings({"unchecked", "rawtypes"})
    void cacheFailurePreventsUnsafeCustomerStatusMutation() {
        when(redis.execute(any(DefaultRedisScript.class), eq(keys), any(String.class)))
                .thenThrow(new DataAccessResourceFailureException("Redis unavailable"));
        assertThatThrownBy(() -> invalidator.begin("customer-test"))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        ex -> assertThat(ex.getStatusCode()).isEqualTo(HttpStatus.SERVICE_UNAVAILABLE));
    }
}

