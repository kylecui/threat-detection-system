package com.threatdetection.assessment.controller;

import com.threatdetection.assessment.dto.ThreatAssessmentDetailResponse;
import com.threatdetection.assessment.service.ThreatQueryService;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class AssessmentOwnershipTest {
    @Test
    void verifiesCustomerAndTenantAndAllowsPlatformRead() throws Exception {
        var query = mock(ThreatQueryService.class);
        when(query.getAssessmentDetail(12L)).thenReturn(
                ThreatAssessmentDetailResponse.builder().customerId("mine").build());
        when(query.customerBelongsToTenant("mine", 42L)).thenReturn(true);
        var mvc = MockMvcBuilders.standaloneSetup(new AssessmentController(query, null)).build();
        String path = "/api/v1/assessment/12";

        mvc.perform(get(path).header("X-Auth-Roles", "CUSTOMER_ADMIN").header("X-Customer-Id", "other"))
                .andExpect(status().isForbidden());
        mvc.perform(get(path).header("X-Auth-Roles", "CUSTOMER_USER").header("X-Customer-Id", "mine"))
                .andExpect(status().isOk());
        mvc.perform(get(path).header("X-Auth-Roles", "TENANT_ADMIN").header("X-Tenant-Id", "99"))
                .andExpect(status().isForbidden());
        mvc.perform(get(path).header("X-Auth-Roles", "TENANT_ADMIN").header("X-Tenant-Id", "42"))
                .andExpect(status().isOk());
        mvc.perform(get(path).header("X-Auth-Roles", "SUPER_ADMIN")).andExpect(status().isOk());
    }
}
