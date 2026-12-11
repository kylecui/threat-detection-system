package com.threatdetection.assessment.service;

import com.threatdetection.assessment.model.ThreatAssessment;
import com.threatdetection.assessment.repository.ThreatAssessmentRepository;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.util.Optional;

import static org.mockito.Mockito.*;

class OverviewInvalidationTest {
    @Test
    void invalidatesOnlyTheAffectedCustomerAndItsTenantAfterCommit() {
        ThreatAssessmentRepository repository = mock(ThreatAssessmentRepository.class);
        OverviewReadStore store = mock(OverviewReadStore.class);
        OverviewSnapshotCache cache = mock(OverviewSnapshotCache.class);
        ThreatAssessment assessment = new ThreatAssessment();
        assessment.setCustomerId("customer-a");
        when(repository.findById(7L)).thenReturn(Optional.of(assessment));
        when(store.tenantForCustomer("customer-a")).thenReturn(42L);
        ThreatQueryService service = new ThreatQueryService(repository, cache, store, Runnable::run, true, null);

        TransactionSynchronizationManager.initSynchronization();
        try {
            service.deleteAssessment(7L, "customer-a", null);
            verify(repository).delete(assessment);
            verifyNoInteractions(cache);
            TransactionSynchronizationManager.getSynchronizations().forEach(TransactionSynchronization::afterCommit);
            verify(cache).invalidate(OverviewSnapshotCache.customerScope("customer-a"));
            verify(cache).invalidate(OverviewSnapshotCache.tenantScope(42));
            verifyNoMoreInteractions(cache);
        } finally {
            TransactionSynchronizationManager.clearSynchronization();
        }
    }
}
