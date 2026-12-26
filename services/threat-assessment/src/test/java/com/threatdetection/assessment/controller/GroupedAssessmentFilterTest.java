package com.threatdetection.assessment.controller;

import com.threatdetection.assessment.model.ThreatAssessment;
import com.threatdetection.assessment.repository.ThreatAssessmentRepository;
import com.threatdetection.assessment.service.ThreatQueryService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.orm.jpa.DataJpaTest;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.time.Instant;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@DataJpaTest(properties = {
        "spring.cloud.config.enabled=false",
        "spring.jpa.database-platform=org.hibernate.dialect.H2Dialect",
        "spring.jpa.hibernate.ddl-auto=create-drop"
})
class GroupedAssessmentFilterTest {
    private static final String MAC = "AA:BB:CC:DD:EE:10";
    private static final String START = "2026-12-25T08:00:00Z";
    private static final String END = "2026-12-25T09:00:00Z";

    @Autowired
    private ThreatAssessmentRepository repository;

    private MockMvc mvc;

    @BeforeEach
    void setUp() {
        mvc = MockMvcBuilders.standaloneSetup(new AssessmentController(new ThreatQueryService(repository), null))
                .build();
    }

    @Test
    void filtersBeforeGroupingAndUsesTheSameFiltersForAnEmptyPage() throws Exception {
        store("customer-a", MAC, "HIGH", START, 3);
        store("customer-a", MAC, "HIGH", END, 4);
        store("customer-a", MAC, "LOW", START, 8);
        store("customer-a", MAC, "HIGH", "2026-12-25T07:59:59Z", 16);
        store("customer-a", MAC, "HIGH", "2026-12-25T09:00:01Z", 32);
        store("customer-b", MAC, "HIGH", START, 64);
        store("customer-a", "AA:BB:CC:DD:EE:11", "HIGH", END, 128);

        mvc.perform(get("/api/v1/assessment/grouped")
                        .param("customer_id", "customer-a").param("threat_level", "HIGH")
                        .param("start_time", START).param("end_time", END).param("attack_mac", MAC))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.totalElements").value(1))
                .andExpect(jsonPath("$.content[0].attackMac").value(MAC))
                .andExpect(jsonPath("$.content[0].assessmentCount").value(2))
                .andExpect(jsonPath("$.content[0].totalAttackCount").value(7));

        mvc.perform(get("/api/v1/assessment/grouped")
                        .param("customer_id", "customer-a").param("threat_level", "HIGH")
                        .param("start_time", START).param("end_time", END).param("attack_mac", MAC)
                        .param("size", "1").param("page", "5"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.content").isEmpty())
                .andExpect(jsonPath("$.totalElements").value(1));

        mvc.perform(get("/api/v1/assessment/grouped").param("customer_id", "customer-a"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.totalElements").value(2));
    }

    @Test
    void rejectsInvalidTimestamp() throws Exception {
        mvc.perform(get("/api/v1/assessment/grouped")
                        .param("customer_id", "customer-a").param("start_time", "yesterday"))
                .andExpect(status().isBadRequest());
    }

    private void store(String customer, String mac, String level, String at, int count) {
        ThreatAssessment assessment = new ThreatAssessment();
        assessment.setCustomerId(customer);
        assessment.setAttackMac(mac);
        assessment.setThreatLevel(level);
        assessment.setThreatScore(0.8);
        assessment.setAttackCount(count);
        assessment.setAssessmentTime(Instant.parse(at));
        repository.saveAndFlush(assessment);
    }
}
