package com.threatdetection.customer.device.repository;

import com.threatdetection.customer.device.dto.DeviceHeartbeatResponse;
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
            SELECT dcm.id, hb.sent_at, hb.received_at, hb.real_host_count
            FROM device_customer_mapping dcm
            JOIN LATERAL (
                SELECT sent_at, received_at, real_host_count FROM (
                    (SELECT sent_at, received_at, real_host_count, id AS sort_id, 'V1' AS protocol
                     FROM device_status_history
                     WHERE customer_id = dcm.customer_id AND UPPER(dev_serial) = UPPER(dcm.dev_serial)
                       AND received_at IS NOT NULL
                     ORDER BY received_at DESC, id DESC LIMIT 1)
                    UNION ALL
                    (SELECT snapshot_time, received_at, active_decoy_count, snapshot_id, 'V2'
                     FROM topology_snapshots
                     WHERE customer_id = dcm.customer_id AND UPPER(device_id) = UPPER(dcm.dev_serial)
                       AND received_at IS NOT NULL
                     ORDER BY received_at DESC, snapshot_id DESC LIMIT 1)
                ) latest
                ORDER BY received_at DESC, sort_id DESC, protocol DESC LIMIT 1
            ) hb ON TRUE
            WHERE dcm.id IN (:ids)
            """;

    private static final String V1_HISTORY = """
            SELECT id AS sort_id, dev_serial, 'V1' AS protocol, sent_at, received_at, raw_time,
                   sentry_count, real_host_count, is_healthy
            FROM device_status_history
            WHERE customer_id = :customer AND UPPER(dev_serial) = UPPER(:serial)
            """;
    private static final String V2_HISTORY = """
            SELECT snapshot_id AS sort_id, device_id AS dev_serial, 'V2' AS protocol, snapshot_time AS sent_at,
                   received_at, raw_topology->>'raw_time' AS raw_time, total_ips_monitored AS sentry_count,
                   active_decoy_count AS real_host_count, NULL::boolean AS is_healthy
            FROM topology_snapshots
            WHERE customer_id = :customer AND UPPER(device_id) = UPPER(:serial)
            """;

    // Limit each input to the amount that can contribute to this page. The normal
    // branches can read the composite indexes in order. The fallback covers rows
    // written with a null received_at by an older or external producer.
    private static final String HEARTBEAT_HISTORY_SQL = """
            SELECT * FROM (
              (%s AND received_at IS NOT NULL ORDER BY received_at DESC, sort_id DESC LIMIT :prefix)
              UNION ALL
              (%s AND received_at IS NOT NULL ORDER BY received_at DESC, sort_id DESC LIMIT :prefix)
              UNION ALL
              (%s AND received_at IS NULL ORDER BY sent_at DESC NULLS LAST, sort_id DESC LIMIT :prefix)
              UNION ALL
              (%s AND received_at IS NULL ORDER BY sent_at DESC NULLS LAST, sort_id DESC LIMIT :prefix)
            ) history
            ORDER BY COALESCE(received_at, sent_at) DESC NULLS LAST, sort_id DESC, protocol DESC
            LIMIT :limit OFFSET :offset
            """.formatted(V1_HISTORY, V2_HISTORY, V1_HISTORY, V2_HISTORY);

    private static final String HEARTBEAT_COUNT_SQL = """
            SELECT COUNT(*) FROM (
                SELECT 1 FROM device_status_history
                WHERE customer_id = :customer AND UPPER(dev_serial) = UPPER(:serial)
                UNION ALL
                SELECT 1 FROM topology_snapshots
                WHERE customer_id = :customer AND UPPER(device_id) = UPPER(:serial)
                LIMIT :limit
            ) bounded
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
                    toInstant(rs.getTimestamp("sent_at")), toInstant(rs.getTimestamp("received_at")),
                    (Integer) rs.getObject("real_host_count")));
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

    public List<DeviceHeartbeatResponse> findHeartbeatHistory(String customer, String serial, int limit, long offset) {
        return jdbc.query(HEARTBEAT_HISTORY_SQL,
                Map.of("customer", customer, "serial", serial, "limit", limit, "offset", offset, "prefix", offset + limit),
                (rs, row) -> {
                    String protocol = rs.getString("protocol");
                    return new DeviceHeartbeatResponse(
                            protocol.toLowerCase(java.util.Locale.ROOT) + ":" + rs.getLong("sort_id"),
                            rs.getString("dev_serial"), protocol,
                            toInstant(rs.getTimestamp("sent_at")), toInstant(rs.getTimestamp("received_at")),
                            rs.getString("raw_time"), (Integer) rs.getObject("sentry_count"),
                            (Integer) rs.getObject("real_host_count"), (Boolean) rs.getObject("is_healthy"));
                });
    }

    public long countHeartbeats(String customer, String serial, int limit) {
        return jdbc.queryForObject(HEARTBEAT_COUNT_SQL,
                Map.of("customer", customer, "serial", serial, "limit", limit), Long.class);
    }

    private static Instant toInstant(Timestamp timestamp) {
        return timestamp == null ? null : timestamp.toInstant();
    }

    public record Heartbeat(Instant sentAt, Instant receivedAt, Integer realHostCount) {}

    public record AttackSnapshot(Instant lastAttackAt, Instant lastIngestedAt,
                                 long attackEvents24h, Instant lastThreatAt) {
        public static AttackSnapshot empty() {
            return new AttackSnapshot(null, null, 0L, null);
        }
    }
}
