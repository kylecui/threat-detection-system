package com.threatdetection.assessment.service;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name = "overview.rollups-enabled", havingValue = "true")
public class OverviewMaintenance {
    private static final Logger log = LoggerFactory.getLogger(OverviewMaintenance.class);
    private final JdbcTemplate jdbc;
    private final int batchSize;
    private final int retentionDays;
    private final boolean retentionEnabled;

    public OverviewMaintenance(JdbcTemplate jdbc,
                               @Value("${overview.rollup-batch-size:16}") int batchSize,
                               @Value("${overview.retention-days:90}") int retentionDays,
                               @Value("${overview.retention-enabled:true}") boolean retentionEnabled) {
        this.jdbc = jdbc;
        this.batchSize = batchSize;
        this.retentionDays = retentionDays;
        this.retentionEnabled = retentionEnabled;
    }

    @Scheduled(fixedDelayString = "${overview.rollup-delay-ms:5000}")
    public void refreshRollups() {
        jdbc.queryForObject("SELECT tds_refresh_overview_rollups(?)", Integer.class, batchSize);
    }

    @Scheduled(initialDelayString = "${overview.retention-delay-ms:3600000}",
            fixedDelayString = "${overview.retention-delay-ms:3600000}")
    public void maintainPartitions() {
        Integer dropped = jdbc.queryForObject("SELECT tds_maintain_event_months(?, ?)", Integer.class,
                retentionDays, retentionEnabled);
        if (dropped != null && dropped > 0) {
            log.info("Dropped {} monthly event partitions outside the {}-day retention window", dropped, retentionDays);
        }
    }
}
