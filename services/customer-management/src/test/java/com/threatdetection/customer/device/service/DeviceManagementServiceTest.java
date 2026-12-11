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
    void postgresCancellationKeepsTheBindingPageAndTheNextReadCanEnrichIt() {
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
        when(telemetry.load(List.of(7L)))
                .thenThrow(new DataAccessResourceFailureException("Cancelled", new SQLException("timeout", "57014")))
                .thenReturn(Map.of(7L, new DeviceTelemetryRepository.Snapshot(heartbeat, 8, null, null, 0, null)));

        var degraded = service.getCustomerDevices("test-customer", null, pageable);
        assertEquals(1, degraded.getTotalElements());
        assertEquals("test-device", degraded.getContent().getFirst().getDevSerial());
        assertNull(degraded.getContent().getFirst().getLastHeartbeatAt());
        assertEquals(heartbeat, service.getCustomerDevices("test-customer", null, pageable)
                .getContent().getFirst().getLastHeartbeatAt());
    }
}
