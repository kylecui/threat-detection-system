package com.threatdetection.assessment.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.threatdetection.assessment.model.DeviceStatusHistory;
import com.threatdetection.assessment.repository.DeviceStatusHistoryRepository;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.time.Instant;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class DeviceHealthAlertConsumerTest {
    @Test
    void healthAnalysisUpsertsTheSameHeartbeatWithBothOriginalTimes() {
        var repository = mock(DeviceStatusHistoryRepository.class);
        var mapping = mock(DeviceSerialToCustomerMappingService.class);
        when(mapping.resolveCustomerId("SERIAL-A")).thenReturn("customer-a");
        Instant received = Instant.parse("2026-02-28T02:02:39.123456Z");
        Instant sent = Instant.parse("2026-02-28T02:01:02Z");
        String uid = "11111111-1111-4111-8111-111111111111";
        var previous = new DeviceStatusHistory();
        previous.setSentryCount(1);
        previous.setRealHostCount(4);
        when(repository.findPreviousHeartbeat("SERIAL-A", "customer-a", received, uid))
                .thenReturn(Optional.of(previous));
        var consumer = new DeviceHealthAlertConsumer(repository, mapping, new ObjectMapper());
        String body = """
                {"devSerial":"serial-a","sentryCount":2,"realHostCount":4,
                 "devStartTime":1700000000,"devEndTime":-1,"reportTime":1800000000,
                 "isHealthy":true,"isExpired":false,"isExpiringSoon":false,
                 "heartbeatUid":"%s","sentAt":"%s","receivedAt":"%s",
                 "rawTime":"2026-02-28 10:01:02","rawLog":"original"}
                """.formatted(uid, sent, received);

        consumer.consumeDeviceHealthAlert(body);

        var status = ArgumentCaptor.forClass(DeviceStatusHistory.class);
        verify(repository).upsertHeartbeatHealth(status.capture());
        verify(repository, never()).save(any());
        assertEquals(uid, status.getValue().getHeartbeatUid());
        assertEquals(received, status.getValue().getReceivedAt());
        assertEquals(received, status.getValue().getReportTime());
        assertEquals(sent, status.getValue().getSentAt());
        assertEquals("2026-02-28 10:01:02", status.getValue().getRawTime());
        assertEquals("original", status.getValue().getRawLog());
        assertTrue(status.getValue().getSentryCountChanged());
        assertFalse(status.getValue().getRealHostCountChanged());
    }

    @Test
    void aLegacyMessageRemainsReadableWithoutInventingASentTime() {
        var repository = mock(DeviceStatusHistoryRepository.class);
        var mapping = mock(DeviceSerialToCustomerMappingService.class);
        when(repository.findTopByDevSerialOrderByReportTimeDesc("SERIAL-A")).thenReturn(Optional.empty());
        var consumer = new DeviceHealthAlertConsumer(repository, mapping, new ObjectMapper());

        consumer.consumeDeviceHealthAlert("""
                {"devSerial":"serial-a","sentryCount":2,"realHostCount":4,
                 "devStartTime":1700000000,"devEndTime":-1,"reportTime":1800000000,
                 "isHealthy":true,"isExpired":false,"isExpiringSoon":false}
                """);

        var status = ArgumentCaptor.forClass(DeviceStatusHistory.class);
        verify(repository).save(status.capture());
        assertNull(status.getValue().getSentAt());
        assertEquals(Instant.ofEpochSecond(1800000000), status.getValue().getReceivedAt());
    }
}
