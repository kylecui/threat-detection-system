package com.threatdetection.assessment.report;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Repository;

import java.time.Duration;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Map;
import java.util.Set;

@Repository
class ReportData {
    private static final String ACTIVE_CUSTOMERS = """
            SELECT c.customer_id,c.name FROM customers c JOIN tenants t ON t.id=c.tenant_id
            WHERE c.tenant_id=:tenant AND c.status='ACTIVE' AND t.status='ACTIVE'
            """;

    // Each history lookup takes at most one index entry per binding. All risk metrics aggregate as sets.
    private static final String DEVICES = """
            SELECT m.customer_id, count(*) AS total, count(*) FILTER (WHERE greatest(i.last_seen,h.report_time)
                >= now()-interval '5 minutes') AS online
            FROM device_customer_mapping m JOIN scope c USING(customer_id)
            LEFT JOIN device_inventory i ON i.device_id=m.dev_serial AND i.customer_id=m.customer_id
            LEFT JOIN LATERAL (SELECT report_time FROM device_status_history s
                WHERE upper(s.dev_serial)=upper(m.dev_serial) AND s.customer_id=m.customer_id
                ORDER BY report_time DESC LIMIT 1) h ON true
            WHERE m.is_active AND m.unbind_time IS NULL GROUP BY m.customer_id
            """;

    private static final String TRIAGE = """
            WITH scope AS (%s), devices AS (%s),
            alerts_in_scope AS (
                SELECT c.customer_id,count(*) AS open_high FROM scope c JOIN alerts a
                    ON tds_report_alert_customer(a.metadata)=c.customer_id
                WHERE a.severity IN ('CRITICAL','HIGH') AND a.status IN ('NEW','ACKNOWLEDGED','IN_PROGRESS')
                GROUP BY c.customer_id
            ), threats AS (
                SELECT a.customer_id,count(DISTINCT upper(a.attack_mac)) AS active_hosts
                FROM threat_assessments a JOIN scope s USING(customer_id)
                WHERE a.assessment_time >= now()-interval '30 days' AND a.threat_level IN ('HIGH','CRITICAL')
                GROUP BY a.customer_id
            ), sniffer AS (
                SELECT v.customer_id,count(DISTINCT v.actor_mac) AS sniffers
                FROM sentinel_v2_events v JOIN scope c USING (customer_id)
                WHERE v.event_type='sniffer' AND v.occurred_at >= now()-interval '30 days' GROUP BY v.customer_id
            ), apt AS (
                SELECT a.customer_id,count(DISTINCT upper(a.attack_mac)) AS high_apt
                FROM apt_temporal_accumulations a JOIN scope c USING(customer_id)
                WHERE a.last_updated >= now()-interval '30 days'
                  AND a.inferred_attack_phase IN ('EXPLOITATION','PERSISTENCE') AND a.phase_confidence >= 0.6
                GROUP BY a.customer_id
            )
            SELECT c.customer_id,c.name,coalesce(a.open_high,0) AS open_high,coalesce(t.active_hosts,0) AS active_hosts,
                   coalesce(s.sniffers,0) AS sniffers,coalesce(p.high_apt,0) AS high_apt,
                   coalesce(d.online,0) AS online,coalesce(d.total,0) AS total,last_event.event_timestamp AS last_attack
            FROM scope c LEFT JOIN alerts_in_scope a USING(customer_id) LEFT JOIN threats t USING(customer_id)
            LEFT JOIN sniffer s USING(customer_id) LEFT JOIN apt p USING(customer_id) LEFT JOIN devices d USING(customer_id)
            LEFT JOIN LATERAL (SELECT event_timestamp FROM attack_events e WHERE e.customer_id=c.customer_id
                ORDER BY event_timestamp DESC LIMIT 1) last_event ON true
            """.formatted(ACTIVE_CUSTOMERS, DEVICES);

    private static final String PERIOD = """
            WITH scope AS (%s AND c.customer_id=:customer), devices AS (%s),
            hosts AS (
                SELECT upper(h.mac_address) AS mac,bool_and(coalesce(h.is_decoy,false)) AS decoy
                FROM discovered_hosts h JOIN scope c USING(customer_id)
                WHERE h.first_seen < :until AND h.last_seen >= :since GROUP BY upper(h.mac_address)
            ), alerts_in_period AS (
                SELECT a.* FROM alerts a JOIN scope c ON tds_report_alert_customer(a.metadata)=c.customer_id
                WHERE a.created_at >= :since AND a.created_at < :until
            ), first_high AS (
                SELECT upper(a.attack_mac) AS mac,min(a.assessment_time) AS first_seen
                FROM threat_assessments a JOIN scope c USING(customer_id)
                WHERE a.threat_level IN ('HIGH','CRITICAL') AND a.assessment_time < :until
                GROUP BY upper(a.attack_mac)
            )
            SELECT coalesce(d.online,0) AS online,coalesce(d.total-d.online,0) AS offline,
                (SELECT count(*) FROM hosts WHERE NOT decoy) AS hosts,
                (SELECT count(*) FROM hosts WHERE decoy) AS decoys,
                (SELECT count(*) FROM first_high WHERE first_seen >= :since) AS new_high,
                (SELECT count(DISTINCT e.actor_mac) FROM sentinel_v2_events e JOIN scope c USING(customer_id)
                    WHERE e.event_type='sniffer' AND e.occurred_at >= :since AND e.occurred_at < :until) AS sniffers,
                (SELECT count(DISTINCT upper(a.attack_mac)) FROM apt_temporal_accumulations a JOIN scope c USING(customer_id)
                    WHERE a.window_start < :until AND a.window_end >= :since AND a.total_attack_count>0
                      AND a.window_end-a.window_start >= interval '24 hours') AS slow_apt,
                (SELECT count(*) FROM alerts_in_period) AS alerts,
                (SELECT count(*) FROM alerts_in_period WHERE status IN ('RESOLVED','CLOSED')
                    AND resolved_at < :until) AS closed,
                (SELECT avg(extract(epoch FROM resolved_at-created_at)) FROM alerts_in_period
                    WHERE resolved_at >= created_at AND resolved_at < :until
                      AND status IN ('RESOLVED','CLOSED')) AS mttr_seconds,
                coalesce((SELECT jsonb_object_agg(severity,n) FROM (SELECT severity,count(*) AS n
                    FROM alerts_in_period GROUP BY severity) AS counts),'{}'::jsonb)::text AS severity_counts
            FROM scope c LEFT JOIN devices d USING(customer_id)
            """.formatted(ACTIVE_CUSTOMERS, DEVICES);

    private final NamedParameterJdbcTemplate jdbc;
    private final ObjectMapper mapper;
    private final ObjectProvider<StringRedisTemplate> redis;
    private final Duration ttl;

    ReportData(NamedParameterJdbcTemplate jdbc, ObjectMapper mapper, ObjectProvider<StringRedisTemplate> redis,
               @Value("${report.triage-ttl-seconds:15}") long ttlSeconds) {
        this.jdbc = jdbc;
        this.mapper = mapper;
        this.redis = redis;
        this.ttl = Duration.ofSeconds(Math.max(1, Math.min(30, ttlSeconds)));
    }

    List<Map<String, Object>> triage(long tenant) {
        var args = new MapSqlParameterSource("tenant", tenant);
        var allowed = Set.copyOf(jdbc.query("SELECT customer_id FROM (" + ACTIVE_CUSTOMERS + ") active", args,
                (row, i) -> row.getString(1)));
        if (allowed.isEmpty()) return List.of();
        var cache = redis.getIfAvailable();
        String key = "security-reports:triage:v1:" + tenant;
        if (cache != null) {
            try {
                String value = cache.opsForValue().get(key);
                if (value != null) {
                    List<Map<String,Object>> rows = mapper.readValue(value, new TypeReference<>() {});
                    return rows.stream().filter(row -> allowed.contains(row.get("customer_id"))).toList();
                }
            } catch (Exception unavailable) {
                // The relational authorization and source query remain authoritative.
            }
        }
        var rows = jdbc.queryForList(TRIAGE, args);
        if (cache != null) {
            try {
                cache.opsForValue().set(key, mapper.writeValueAsString(rows), ttl);
            } catch (Exception unavailable) {
                // Continue if the shared cache is temporarily unavailable.
            }
        }
        return rows;
    }

    Map<String,Object> period(long tenant, String customer, OffsetDateTime since, OffsetDateTime until) {
        return jdbc.queryForMap(PERIOD, new MapSqlParameterSource("tenant", tenant).addValue("customer", customer)
                .addValue("since", since).addValue("until", until));
    }
}
