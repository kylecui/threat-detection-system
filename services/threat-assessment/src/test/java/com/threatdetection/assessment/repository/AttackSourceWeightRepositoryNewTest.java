package com.threatdetection.assessment.repository;

import com.threatdetection.assessment.model.AttackSourceWeight;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.orm.jpa.DataJpaTest;
import org.springframework.boot.test.autoconfigure.orm.jpa.TestEntityManager;

import java.math.BigDecimal;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

@DataJpaTest(properties = {
        "spring.cloud.config.enabled=false",
        "spring.jpa.database-platform=org.hibernate.dialect.H2Dialect",
        "spring.jpa.hibernate.ddl-auto=create-drop"
})
class AttackSourceWeightRepositoryNewTest {

    @Autowired
    private AttackSourceWeightRepositoryNew weights;

    @Autowired
    private TestEntityManager entityManager;

    @Test
    void deletesOnlyTheSelectedCustomerSegment() {
        Long matching = weights.saveAndFlush(weight("customer-a", "segment-a")).getId();
        Long otherSegment = weights.saveAndFlush(weight("customer-a", "segment-b")).getId();
        Long otherCustomer = weights.saveAndFlush(weight("customer-b", "segment-a")).getId();

        weights.deleteByCustomerIdAndIpSegment("customer-a", "segment-a");
        entityManager.clear();

        assertFalse(weights.existsById(matching));
        assertTrue(weights.existsById(otherSegment));
        assertTrue(weights.existsById(otherCustomer));
    }

    private static AttackSourceWeight weight(String customerId, String segmentName) {
        return AttackSourceWeight.builder()
                .customerId(customerId)
                .segmentName(segmentName)
                .ipRangeStart("192.0.2.1")
                .ipRangeEnd("192.0.2.10")
                .segmentType("external")
                .riskLevel("low")
                .weight(BigDecimal.ONE)
                .build();
    }
}
