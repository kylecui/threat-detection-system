package com.threatdetection.ingestion.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.threatdetection.ingestion.repository.DeviceStatusHistoryRepository;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.time.Instant;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class StatusEventPersistenceServiceTest {

    @ParameterizedTest
    @ValueSource(longs = {0L, -1L})
    void persistsExplicitHeartbeatTimestamps(long devEndTime) {
        var repository = mock(DeviceStatusHistoryRepository.class);
        var customerMappingService = mock(DevSerialToCustomerMappingService.class);
        when(customerMappingService.resolveCustomerId("serial-a")).thenReturn("customer-a");
        var service = new StatusEventPersistenceService(repository, customerMappingService, new ObjectMapper());

        service.consumeStatusEvent("""
                {
                    "devSerial": "serial-a",
                    "devStartTime": 0,
                    "devEndTime": %d,
                    "receivedAt": "2026-02-28T02:01:04Z"
                }
                """.formatted(devEndTime));

        verify(repository).insertHeartbeat("SERIAL-A", "customer-a", 0, 0, 0L, devEndTime,
                null, null, Instant.parse("2026-02-28T02:01:04Z"), null, null);
    }
}
