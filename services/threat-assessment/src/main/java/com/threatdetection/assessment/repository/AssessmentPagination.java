package com.threatdetection.assessment.repository;

import com.threatdetection.assessment.model.ThreatAssessment;
import jakarta.persistence.EntityManager;
import jakarta.persistence.criteria.CriteriaBuilder;
import jakarta.persistence.criteria.CriteriaQuery;
import jakarta.persistence.criteria.Root;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageImpl;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.domain.Specification;
import org.springframework.stereotype.Repository;

import java.util.List;

@Repository
public class AssessmentPagination {
    private final EntityManager entityManager;
    private final int countLimit;

    public AssessmentPagination(EntityManager entityManager, @Value("${overview.page-count-limit:10000}") int countLimit) {
        if (countLimit < 1) {
            throw new IllegalArgumentException("Assessment page count limit must be positive");
        }
        this.entityManager = entityManager;
        this.countLimit = countLimit;
    }

    public Page<ThreatAssessment> find(Specification<ThreatAssessment> specification, Pageable pageable) {
        CriteriaBuilder builder = entityManager.getCriteriaBuilder();
        CriteriaQuery<ThreatAssessment> rows = builder.createQuery(ThreatAssessment.class);
        Root<ThreatAssessment> assessment = rows.from(ThreatAssessment.class);
        rows.where(specification.toPredicate(assessment, rows, builder))
                .orderBy(builder.desc(assessment.get("assessmentTime")), builder.desc(assessment.get("id")));
        int limit = pageable.getPageSize();
        List<ThreatAssessment> fetched = entityManager.createQuery(rows)
                .setFirstResult(Math.toIntExact(pageable.getOffset())).setMaxResults(limit + 1).getResultList();
        List<ThreatAssessment> content = fetched.size() > limit ? fetched.subList(0, limit) : fetched;
        if (fetched.size() <= limit && (!content.isEmpty() || pageable.getOffset() == 0L)) {
            return new PageImpl<>(content, pageable, pageable.getOffset() + content.size());
        }

        CriteriaQuery<Long> ids = builder.createQuery(Long.class);
        Root<ThreatAssessment> candidates = ids.from(ThreatAssessment.class);
        ids.select(candidates.get("id")).where(specification.toPredicate(candidates, ids, builder));
        int boundedCount = entityManager.createQuery(ids).setMaxResults(countLimit).getResultList().size();
        long navigableTotal = content.isEmpty() ? boundedCount
                : Math.max(boundedCount, pageable.getOffset() + fetched.size());
        return new PageImpl<>(content, pageable, navigableTotal);
    }
}
