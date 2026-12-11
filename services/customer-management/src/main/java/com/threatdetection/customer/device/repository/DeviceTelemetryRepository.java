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
    // OFFSET 0 keeps the attacker lookup correlated, avoiding an eager hash of attack history.
    private static final String SQL = """
            SELECT dcm.id, hb.report_time, hb.real_host_count,
                   atk.event_timestamp AS last_attack_at, ing.received_at AS last_ingested_at,
                   recent.total + delayed.total AS attack_events_24h, thr.assessment_time AS last_threat_at
            FROM device_customer_mapping dcm
            LEFT JOIN LATERAL (
                SELECT report_time, real_host_count
                FROM device_status_history
                WHERE UPPER(dev_serial) = UPPER(dcm.dev_serial)
                ORDER BY report_time DESC LIMIT 1
            ) hb ON TRUE
            LEFT JOIN LATERAL (
                SELECT event_timestamp
                FROM attack_events
                WHERE customer_id = dcm.customer_id AND UPPER(dev_serial) = UPPER(dcm.dev_serial)
                ORDER BY event_timestamp DESC LIMIT 1
            ) atk ON TRUE
            LEFT JOIN LATERAL (
                SELECT received_at
                FROM attack_events
                WHERE customer_id = dcm.customer_id AND UPPER(dev_serial) = UPPER(dcm.dev_serial)
                  AND received_at IS NOT NULL
                ORDER BY received_at DESC LIMIT 1
            ) ing ON TRUE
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
            LEFT JOIN LATERAL (
                SELECT ta.assessment_time
                FROM threat_assessments ta
                WHERE atk.event_timestamp IS NOT NULL AND ta.customer_id = dcm.customer_id
                  AND EXISTS (
                      SELECT 1 FROM attack_events ae
                      WHERE ae.customer_id = dcm.customer_id AND UPPER(ae.dev_serial) = UPPER(dcm.dev_serial)
                        AND ae.attack_mac = ta.attack_mac
                      OFFSET 0
                  )
                ORDER BY ta.assessment_time DESC LIMIT 1
            ) thr ON TRUE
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

    @Transactional(readOnly = true, propagation = Propagation.REQUIRES_NEW, timeout = 3)
    public Map<Long, Snapshot> load(List<Long> ids) {
        // The server cancels the query even after the HTTP client has disconnected.
        // Transaction-local configuration and rollback keep pooled connections reusable.
        jdbc.queryForObject("SELECT set_config('statement_timeout', :timeout, true)",
                Map.of("timeout", statementTimeout), String.class);
        Map<Long, Snapshot> snapshots = new HashMap<>();
        jdbc.query(SQL, Map.of("ids", ids), rs -> {
            snapshots.put(rs.getLong("id"), new Snapshot(
                    toInstant(rs.getTimestamp("report_time")),
                    (Integer) rs.getObject("real_host_count"),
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

    public record Snapshot(Instant lastHeartbeatAt, Integer realHostCount, Instant lastAttackAt,
                           Instant lastIngestedAt, long attackEvents24h, Instant lastThreatAt) {
        public static Snapshot empty() {
            return new Snapshot(null, null, null, null, 0L, null);
        }
    }
}
