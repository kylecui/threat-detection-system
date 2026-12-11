package com.threatdetection.alert.repository;

import com.threatdetection.alert.model.Alert;
import com.threatdetection.alert.model.AlertSeverity;
import com.threatdetection.alert.model.AlertStatus;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.orm.jpa.DataJpaTest;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

@DataJpaTest(properties = {
        "spring.jpa.database-platform=org.hibernate.dialect.H2Dialect",
        "spring.jpa.hibernate.ddl-auto=create-drop"
})
class AlertAnalyticsRepositoryTest {
    @Autowired
    private AlertRepository alerts;

    @Test
    void aggregatesUnresolvedEscalatedAndResolutionMinutesInTheDatabase() {
        assertNull(alerts.summarizeAnalytics().getAverageResolutionTime());

        var open = alerts.saveAndFlush(alert(AlertStatus.NEW));
        open.setEscalationLevel(2);
        alerts.saveAndFlush(open);
        var resolved = alerts.saveAndFlush(alert(AlertStatus.RESOLVED));
        resolved.setResolvedAt(resolved.getCreatedAt().plusMinutes(15));
        alerts.saveAndFlush(resolved);
        alerts.saveAndFlush(alert(AlertStatus.ARCHIVED));

        AlertRepository.AnalyticsTotals totals = alerts.summarizeAnalytics();
        assertEquals(3L, totals.getTotal());
        assertEquals(1L, totals.getUnresolved());
        assertEquals(1L, totals.getEscalated());
        assertEquals(15.0, totals.getAverageResolutionTime());
    }

    private Alert alert(AlertStatus status) {
        return Alert.builder().title("Analytics fixture").status(status).severity(AlertSeverity.HIGH).build();
    }
}
