package com.threatdetection.customer.device.controller;

import com.threatdetection.customer.device.dto.DeviceHeartbeatResponse;
import com.threatdetection.customer.device.service.DeviceManagementService;
import org.junit.jupiter.api.Test;
import org.springframework.data.domain.PageImpl;
import org.springframework.data.domain.PageRequest;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.time.Instant;
import java.util.List;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class DeviceManagementControllerTest {
    @Test
    void heartbeatRouteClampsPaginationAndReturnsBothClocks() throws Exception {
        var service = mock(DeviceManagementService.class);
        var safePage = PageRequest.of(0, 100);
        var received = Instant.parse("2026-02-28T02:01:07Z");
        var sent = Instant.parse("2026-02-28T02:01:02Z");
        when(service.getDeviceHeartbeats("customer-a", "serial-a", safePage)).thenReturn(new PageImpl<>(List.of(
                new DeviceHeartbeatResponse("v1:8", "serial-a", "V1", sent, received, "2026-02-28 10:01:02", 3, 7, true)),
                safePage, 1));

        MockMvcBuilders.standaloneSetup(new DeviceManagementController(service)).build()
                .perform(get("/api/v1/customers/customer-a/devices/serial-a/heartbeats?page=-1&size=300"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.size").value(100))
                .andExpect(jsonPath("$.number").value(0))
                .andExpect(jsonPath("$.content[0].id").value("v1:8"))
                .andExpect(jsonPath("$.content[0].protocol").value("V1"))
                .andExpect(jsonPath("$.content[0].sentAt").exists())
                .andExpect(jsonPath("$.content[0].receivedAt").exists());
    }
}
