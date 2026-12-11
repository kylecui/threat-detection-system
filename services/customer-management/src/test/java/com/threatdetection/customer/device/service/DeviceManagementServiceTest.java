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
                .thenReturn(Map.of(7L, new DeviceTelemetryRepository.Heartbeat(heartbeat, 8)));
        when(telemetry.loadAttacks(List.of(7L)))
                .thenThrow(new DataAccessResourceFailureException("Cancelled", new SQLException("timeout", "57014")))
                .thenReturn(Map.of(7L, new DeviceTelemetryRepository.AttackSnapshot(attack, attack, 1, null)));

        var degraded = service.getCustomerDevices("test-customer", null, pageable);
        assertEquals(1, degraded.getTotalElements());
        assertEquals("test-device", degraded.getContent().getFirst().getDevSerial());
        var row = degraded.getContent().getFirst();
        assertEquals(heartbeat, row.getLastHeartbeatAt());
        assertEquals(8, row.getRealHostCount());
        assertEquals("ONLINE", row.getHeartbeatState());
        assertEquals(heartbeat, row.getLastIngestedAt());
        assertNull(row.getLastAttackAt());

        var recovered = service.getCustomerDevices("test-customer", null, pageable).getContent().getFirst();
        assertEquals(heartbeat, recovered.getLastHeartbeatAt());
        assertEquals(attack, recovered.getLastAttackAt());
        assertEquals(1L, recovered.getAttackEvents24h());
    }
}
