package com.threatdetection.alert.service.alert;

import com.threatdetection.alert.model.Alert;
import com.threatdetection.alert.model.AlertSeverity;
import com.threatdetection.alert.model.AlertStatus;
import com.threatdetection.alert.repository.AlertRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class AlertServiceTest {

    private AlertRepository alertRepository;
    private AlertService alertService;

    @BeforeEach
    void setUp() {
        alertRepository = mock(AlertRepository.class);
        alertService = new AlertService();
        ReflectionTestUtils.setField(alertService, "alertRepository", alertRepository);
        ReflectionTestUtils.setField(alertService, "deduplicationService", mock(DeduplicationService.class));
        when(alertRepository.save(any(Alert.class))).thenAnswer(invocation -> invocation.getArgument(0));
    }

    @Test
    void analyticsPreservesFieldsAndEmptyResolutionTime() {
        var totals = mock(AlertRepository.AnalyticsTotals.class);
        when(totals.getTotal()).thenReturn(7L);
        when(totals.getUnresolved()).thenReturn(3L);
        when(totals.getEscalated()).thenReturn(1L);
        when(totals.getAverageResolutionTime()).thenReturn(null);
        when(alertRepository.summarizeAnalytics()).thenReturn(totals);
        when(alertRepository.countAlertsByStatus()).thenReturn(List.of(
                new Object[]{AlertStatus.NEW, 3L}, new Object[]{AlertStatus.RESOLVED, 4L}));
        when(alertRepository.countAlertsBySeverity())
                .thenReturn(List.<Object[]>of(new Object[]{AlertSeverity.HIGH, 7L}));

        AlertStatistics stats = alertService.getAlertStatistics();
        assertEquals(7L, stats.getTotalAlerts());
        assertEquals(3, stats.getUnresolvedAlerts());
        assertEquals(4L, stats.getResolvedAlerts());
        assertEquals(1L, stats.getEscalatedAlerts());
        assertNull(stats.getAverageResolutionTime());
        assertEquals(Map.of(AlertStatus.NEW, 3L, AlertStatus.RESOLVED, 4L), stats.getByStatus());
        assertEquals(Map.of(AlertSeverity.HIGH, 7L), stats.getBySeverity());
    }

    @Test
    void assigningAnOpenAlertMovesItIntoProgress() {
        Alert alert = openAlert();
        when(alertRepository.findById(7L)).thenReturn(Optional.of(alert));

        Alert assigned = alertService.assignAlert(7L, "  analyst  ");

        assertEquals("analyst", assigned.getAssignedTo());
        assertEquals(AlertStatus.IN_PROGRESS, assigned.getStatus());
    }

    @Test
    void assigningAResolvedAlertDoesNotReopenIt() {
        Alert alert = openAlert();
        alert.setStatus(AlertStatus.RESOLVED);
        when(alertRepository.findById(7L)).thenReturn(Optional.of(alert));

        Alert assigned = alertService.assignAlert(7L, "analyst");

        assertEquals(AlertStatus.RESOLVED, assigned.getStatus());
    }

    @Test
    void escalationMarkerIsPersistedAndCanBeCleared() {
        Alert alert = openAlert();
        when(alertRepository.findById(7L)).thenReturn(Optional.of(alert));

        Alert escalated = alertService.setEscalation(7L, 2, "  SLA timeout  ");
        assertEquals(2, escalated.getEscalationLevel());
        assertEquals("SLA timeout", escalated.getEscalationReason());
        assertEquals(AlertStatus.NEW, escalated.getStatus());

        Alert cleared = alertService.clearEscalation(7L);
        assertEquals(0, cleared.getEscalationLevel());
        assertNull(cleared.getEscalationReason());
    }

    private Alert openAlert() {
        return Alert.builder()
                .id(7L)
                .title("test alert")
                .severity(AlertSeverity.HIGH)
                .status(AlertStatus.NEW)
                .escalationLevel(0)
                .build();
    }
}
