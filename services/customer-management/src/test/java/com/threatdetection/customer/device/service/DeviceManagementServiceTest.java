package com.threatdetection.customer.device.service;

import com.threatdetection.customer.device.model.DeviceMapping;
import com.threatdetection.customer.device.repository.DeviceMappingRepository;
import com.threatdetection.customer.device.repository.DeviceTelemetryRepository;
import com.threatdetection.customer.repository.CustomerRepository;
import com.threatdetection.customer.service.CustomerService;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.data.domain.PageImpl;
import org.springframework.data.domain.PageRequest;
import org.springframework.jdbc.core.JdbcTemplate;

import java.sql.SQLException;
import java.time.Instant;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class DeviceManagementServiceTest {
    @Test
    void attackCancellationKeepsHeartbeatAndTheNextReadCanEnrichTheBinding() {
        DeviceMappingRepository mappings = mock(DeviceMappingRepository.class);
        DeviceTelemetryRepository telemetry = mock(DeviceTelemetryRepository.class);
        CustomerRepository customers = mock(CustomerRepository.class);
        DeviceManagementService service = new DeviceManagementService(mappings, telemetry, customers,
                mock(CustomerService.class), mock(JdbcTemplate.class), new DeviceTelemetryPolicy(1800, 2100, 3900, 2100),
                mock(DeviceBackfillService.class));
        var pageable = PageRequest.of(0, 20);
        var mapping = DeviceMapping.builder().id(7L).devSerial("test-device").customerId("test-customer").isActive(true).build();
        when(customers.existsByCustomerId("test-customer")).thenReturn(true);
        when(mappings.findByCustomerIdAndIsActiveTrueAndUnbindTimeIsNull("test-customer", pageable))
                .thenReturn(new PageImpl<>(List.of(mapping), pageable, 1));
        Instant heartbeat = Instant.now();
        Instant attack = heartbeat.minusSeconds(5);
        when(telemetry.loadHeartbeats(List.of(7L)))
                .thenReturn(Map.of(7L, new DeviceTelemetryRepository.Heartbeat(heartbeat.plusSeconds(3600), heartbeat, 8)));
        when(telemetry.loadAttacks(List.of(7L)))
                .thenThrow(new DataAccessResourceFailureException("Cancelled", new SQLException("timeout", "57014")))
                .thenReturn(Map.of(7L, new DeviceTelemetryRepository.AttackSnapshot(attack, attack, 1, null)));

        var degraded = service.getCustomerDevices("test-customer", null, pageable);
        assertEquals(1, degraded.getTotalElements());
        assertEquals("test-device", degraded.getContent().getFirst().getDevSerial());
        var row = degraded.getContent().getFirst();
        assertEquals(heartbeat, row.getLastHeartbeatAt());
        assertEquals(heartbeat, row.getLastHeartbeatReceivedAt());
        assertEquals(heartbeat.plusSeconds(3600), row.getLastHeartbeatSentAt());
        assertEquals(8, row.getRealHostCount());
        assertEquals("ONLINE", row.getHeartbeatState());
        assertEquals(heartbeat, row.getLastIngestedAt());
        assertNull(row.getLastAttackAt());

        var recovered = service.getCustomerDevices("test-customer", null, pageable).getContent().getFirst();
        assertEquals(heartbeat, recovered.getLastHeartbeatAt());
        assertEquals(attack, recovered.getLastAttackAt());
        assertEquals(1L, recovered.getAttackEvents24h());
    }
    @Test
    void heartbeatHistoryIsBoundBeforePagingAndCountsOnlyWhenNeeded() {
        var mappings = mock(DeviceMappingRepository.class);
        var telemetry = mock(DeviceTelemetryRepository.class);
        var service = new DeviceManagementService(mappings, telemetry, mock(CustomerRepository.class),
                mock(CustomerService.class), mock(JdbcTemplate.class), new DeviceTelemetryPolicy(1800, 2100, 3900, 2100),
                mock(DeviceBackfillService.class));
        var bound = DeviceMapping.builder().id(7L).devSerial("TEST-DEVICE").customerId("customer-a").isActive(true).build();
        when(mappings.findFirstByDevSerialIgnoreCaseAndIsActiveTrueAndUnbindTimeIsNullOrderByBindTimeDescIdDesc("TEST-DEVICE"))
                .thenReturn(java.util.Optional.of(bound));

        org.junit.jupiter.api.Assertions.assertThrows(
                com.threatdetection.customer.device.exception.DeviceNotFoundException.class,
                () -> service.getDeviceHeartbeats("customer-b", "test-device", PageRequest.of(0, 1)));
        org.mockito.Mockito.verifyNoInteractions(telemetry);

        var now = Instant.now();
        var v2 = new com.threatdetection.customer.device.dto.DeviceHeartbeatResponse(
                "v2:2", "test-device", "V2", now.minusSeconds(3), now, null, 10, 4, null);
        var v1 = new com.threatdetection.customer.device.dto.DeviceHeartbeatResponse(
                "v1:2", "TEST-DEVICE", "V1", null, now.minusSeconds(1), null, 9, 12, true);
        when(telemetry.findHeartbeatHistory("customer-a", "TEST-DEVICE", 2, 0)).thenReturn(List.of(v2, v1));
        when(telemetry.findHeartbeatHistory("customer-a", "TEST-DEVICE", 2, 1)).thenReturn(List.of(v1));
        when(telemetry.countHeartbeats("customer-a", "TEST-DEVICE", 10000)).thenReturn(2L);
        var first = service.getDeviceHeartbeats("customer-a", "test-device", PageRequest.of(0, 1));
        assertEquals(List.of(v2), first.getContent());
        assertEquals(2, first.getTotalElements());
        var second = service.getDeviceHeartbeats("customer-a", "test-device", PageRequest.of(1, 1));
        assertEquals(List.of(v1), second.getContent());
        assertEquals(2, second.getTotalElements());
        org.mockito.Mockito.verify(telemetry).countHeartbeats("customer-a", "TEST-DEVICE", 10000);
    }
}
