package com.threatdetection.alert.controller;

import com.threatdetection.alert.model.Alert;
import com.threatdetection.alert.service.alert.AlertService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.util.Optional;

import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class AlertOwnershipTest {
    private final AlertService service = mock(AlertService.class);
    private MockMvc mvc;

    @BeforeEach
    void setUp() {
        var controller = new AlertController();
        ReflectionTestUtils.setField(controller, "alertService", service);
        mvc = MockMvcBuilders.standaloneSetup(controller).build();
    }

    @Test
    void alertReadRequiresTheAuthenticatedCustomerOrTenant() throws Exception {
        when(service.findById(12L)).thenReturn(Optional.of(Alert.builder().id(12L).build()));
        when(service.belongsToCustomer(12L, "mine")).thenReturn(true);
        mvc.perform(get("/api/v1/alerts/12").header("X-Auth-Roles", "CUSTOMER_USER")
                        .header("X-Customer-Id", "other"))
                .andExpect(status().isForbidden());
        mvc.perform(get("/api/v1/alerts/12").header("X-Auth-Roles", "CUSTOMER_USER")
                        .header("X-Customer-Id", "mine"))
                .andExpect(status().isOk());
        mvc.perform(get("/api/v1/alerts/12").header("X-Auth-Roles", "SUPER_ADMIN"))
                .andExpect(status().isOk());
    }

    @Test
    void singleAlertWritesRejectAnOutOfScopeTenant() throws Exception {
        var base = "/api/v1/alerts/12";
        mvc.perform(put(base + "/status").param("status", "RESOLVED")
                        .header("X-Auth-Roles", "TENANT_ADMIN").header("X-Tenant-Id", "42"))
                .andExpect(status().isForbidden());

        for (var endpoint : java.util.Map.of("resolve", "{\"resolvedBy\":\"tester\",\"resolution\":\"done\"}",
                "assign", "{\"assignedTo\":\"tester\"}", "escalate", "{\"reason\":\"review\"}",
                "cancel-escalation", "{}").entrySet()) {
            mvc.perform(post(base + "/" + endpoint.getKey()).header("X-Auth-Roles", "TENANT_ADMIN")
                            .header("X-Tenant-Id", "42").contentType(MediaType.APPLICATION_JSON).content(endpoint.getValue()))
                    .andExpect(status().isForbidden());
        }
        verify(service, times(5)).belongsToTenant(12L, 42L, "");
        verifyNoMoreInteractions(service);
    }

    @Test
    void platformStatisticsAndWritesRejectNonSuperAdmins() throws Exception {
        for (String endpoint : java.util.List.of("analytics", "notifications/analytics", "escalations/analytics")) {
            mvc.perform(get("/api/v1/alerts/" + endpoint).header("X-Auth-Roles", "TENANT_ADMIN"))
                    .andExpect(status().isForbidden());
        }
        mvc.perform(post("/api/v1/alerts/archive").header("X-Auth-Roles", "TENANT_ADMIN"))
                .andExpect(status().isForbidden());
        mvc.perform(post("/api/v1/alerts/notify/email").header("X-Auth-Roles", "TENANT_ADMIN")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"recipient\":\"fixture@example.invalid\",\"subject\":\"fixture\",\"content\":\"fixture\"}"))
                .andExpect(status().isForbidden());
        verifyNoInteractions(service);
    }
}
