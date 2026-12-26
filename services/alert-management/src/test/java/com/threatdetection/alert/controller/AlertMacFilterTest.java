package com.threatdetection.alert.controller;

import com.threatdetection.alert.model.Alert;
import com.threatdetection.alert.model.AlertSeverity;
import com.threatdetection.alert.repository.AlertRepository;
import com.threatdetection.alert.service.alert.AlertService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageImpl;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class AlertMacFilterTest {
    private static final String PATH = "/api/v1/alerts";
    private static final String MAC = "aa:bb:cc:dd:ee:10";
    private static final PageRequest PAGE = PageRequest.of(0, 20, Sort.by(Sort.Direction.DESC, "created_at"));

    private final AlertRepository repository = mock(AlertRepository.class);
    private MockMvc mvc;

    @BeforeEach
    void setUp() {
        AlertService service = new AlertService();
        ReflectionTestUtils.setField(service, "alertRepository", repository);
        AlertController controller = new AlertController();
        ReflectionTestUtils.setField(controller, "alertService", service);
        mvc = MockMvcBuilders.standaloneSetup(controller).build();
    }

    @Test
    void forwardsMacAndExistingFiltersBeforePagination() throws Exception {
        Alert alert = Alert.builder().attackMac("AA:BB:CC:DD:EE:10").severity(AlertSeverity.HIGH).build();
        when(repository.findAlertsByMac("customer-a", null, "HIGH", null, null, MAC, PAGE))
                .thenReturn(new PageImpl<>(List.of(alert), PAGE, 1));

        mvc.perform(get(PATH).param("customerId", "customer-a").param("severity", "HIGH")
                        .param("attackMac", " " + MAC + " "))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.content[0].attackMac").value("AA:BB:CC:DD:EE:10"));
        verify(repository).findAlertsByMac("customer-a", null, "HIGH", null, null, MAC, PAGE);
        assertTrue(AlertRepository.MAC_LIST_FILTER.contains("UPPER(attack_mac) = UPPER(:attackMac)"));
    }

    @Test
    void retainsTenantScopeWhenFilteringMac() throws Exception {
        when(repository.findForTenant(42L, "customer-a", null, null, null, null, MAC, PAGE))
                .thenReturn(Page.empty(PAGE));

        mvc.perform(get(PATH).param("customerId", "customer-a").param("attackMac", MAC)
                        .header("X-Auth-Roles", "TENANT_ADMIN").header("X-Tenant-Id", "42"))
                .andExpect(status().isOk());
        verify(repository).findForTenant(42L, "customer-a", null, null, null, null, MAC, PAGE);
        assertTrue(AlertRepository.SCOPED_LIST_FILTER.contains(AlertRepository.TENANT_SCOPE));
        assertTrue(AlertRepository.SCOPED_LIST_FILTER.contains("UPPER(attack_mac) = UPPER(:attackMac)"));
    }

    @Test
    void keepsTheExistingUnfilteredQuery() throws Exception {
        when(repository.findAllAlerts(PAGE)).thenReturn(Page.empty(PAGE));
        mvc.perform(get(PATH)).andExpect(status().isOk());
        verify(repository).findAllAlerts(PAGE);
    }
}
