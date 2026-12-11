package com.threatdetection.customer.device.repository;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import java.sql.Timestamp;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

@Repository
public class DeviceTelemetryRepository {
    private static final String HEARTBEAT_SQL = """
            SELECT dcm.id, hb.report_time, hb.real_host_count
            FROM device_customer_mapping dcm
            JOIN LATERAL (
                SELECT report_time, real_host_count
                FROM device_status_history
                WHERE UPPER(dev_serial) = UPPER(dcm.dev_serial)
                ORDER BY report_time DESC LIMIT 1
            ) hb ON TRUE
            WHERE dcm.id IN (:ids)
            """;

    private static final String ATTACK_SQL = """
            SELECT dcm.id, summary.last_attack_at, summary.last_ingested_at, summary.last_threat_at,
                   recent.total + delayed.total AS attack_events_24h
            FROM device_customer_mapping dcm
            LEFT JOIN device_telemetry_summary summary
              ON summary.customer_id = dcm.customer_id AND summary.dev_serial_upper = UPPER(dcm.dev_serial)
            CROSS JOIN LATERAL (
                SELECT COUNT(*) AS total
                FROM attack_events
                WHERE customer_id = dcm.customer_id AND UPPER(dev_serial) = UPPER(dcm.dev_serial)
                  AND event_timestamp >= NOW() - INTERVAL '48 hours'
                  AND received_at >= NOW() - INTERVAL '24 hours'
            ) recent
            CROSS JOIN LATERAL (
                SELECT COUNT(*) AS total
                FROM attack_events
                WHERE customer_id = dcm.customer_id AND UPPER(dev_serial) = UPPER(dcm.dev_serial)
                  AND event_timestamp < NOW() - INTERVAL '48 hours'
                  AND received_at >= NOW() - INTERVAL '24 hours'
                  AND received_at - event_timestamp > INTERVAL '24 hours'
            ) delayed
            WHERE dcm.id IN (:ids)
            """;

    private final NamedParameterJdbcTemplate jdbc;
    private final String statementTimeout;

    public DeviceTelemetryRepository(
            NamedParameterJdbcTemplate jdbc,
            @Value("${device.telemetry.statement-timeout-ms:1800}") int timeoutMs) {
        this.jdbc = jdbc;
        if (timeoutMs < 1 || timeoutMs > 2000) {
            throw new IllegalArgumentException("Device telemetry statement timeout must be between 1 and 2000 ms");
        }
        this.statementTimeout = timeoutMs + "ms";
    }

    @Transactional(readOnly = true, propagation = Propagation.REQUIRES_NEW, timeout = 2)
    public Map<Long, Heartbeat> loadHeartbeats(List<Long> ids) {
        Map<Long, Heartbeat> heartbeats = new HashMap<>();
        jdbc.query(HEARTBEAT_SQL, Map.of("ids", ids), rs -> {
            heartbeats.put(rs.getLong("id"), new Heartbeat(
                    toInstant(rs.getTimestamp("report_time")), (Integer) rs.getObject("real_host_count")));
        });
        return heartbeats;
    }

    @Transactional(readOnly = true, propagation = Propagation.REQUIRES_NEW, timeout = 3)
    public Map<Long, AttackSnapshot> loadAttacks(List<Long> ids) {
        // The server cancels the query even after the HTTP client has disconnected.
        // Transaction-local configuration and rollback keep pooled connections reusable.
        jdbc.queryForObject("SELECT set_config('statement_timeout', :timeout, true)",
                Map.of("timeout", statementTimeout), String.class);
        Map<Long, AttackSnapshot> snapshots = new HashMap<>();
        jdbc.query(ATTACK_SQL, Map.of("ids", ids), rs -> {
            snapshots.put(rs.getLong("id"), new AttackSnapshot(
                    toInstant(rs.getTimestamp("last_attack_at")),
                    toInstant(rs.getTimestamp("last_ingested_at")),
                    rs.getLong("attack_events_24h"),
                    toInstant(rs.getTimestamp("last_threat_at"))));
        });
        return snapshots;
    }

    private static Instant toInstant(Timestamp timestamp) {
        return timestamp == null ? null : timestamp.toInstant();
    }

    public record Heartbeat(Instant reportTime, Integer realHostCount) {}

    public record AttackSnapshot(Instant lastAttackAt, Instant lastIngestedAt,
                                 long attackEvents24h, Instant lastThreatAt) {
        public static AttackSnapshot empty() {
            return new AttackSnapshot(null, null, 0L, null);
        }
    }
}
