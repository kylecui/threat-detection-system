package com.threatdetection.assessment.service;

import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Component;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;

@Component
public class OverviewReadStore {
    private static final String CUSTOMER = " AND r.customer_id = :customer ";
    private static final String TENANT = " AND EXISTS (SELECT FROM customers c "
            + "WHERE c.customer_id = r.customer_id AND c.tenant_id = :tenant) ";
    private final NamedParameterJdbcTemplate jdbc;

    public OverviewReadStore(NamedParameterJdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    Long tenantForCustomer(String customerId) {
        return jdbc.query("SELECT tenant_id FROM customers WHERE customer_id = :customer",
                new MapSqlParameterSource("customer", customerId),
                (rs, row) -> rs.getObject(1, Long.class)).stream().filter(java.util.Objects::nonNull).findFirst().orElse(null);
    }

    Object[] statistics(String customer, Long tenant, Instant since) {
        return jdbc.queryForObject("""
                SELECT sum(total), sum(critical), sum(high), sum(medium), sum(low), sum(info),
                       sum(score_sum) / nullif(sum(total), 0), max(score_max), min(score_min)
                FROM tds_overview_threat_days r WHERE r.bucket >= :since
                """ + scope(customer), params(customer, tenant, since), columns(9));
    }

    List<Object[]> trend(String customer, Long tenant, Instant since, Instant today, Instant now) {
        String predicate = scope(customer);
        return jdbc.query("""
                SELECT r.bucket, sum(total), sum(score_sum) / nullif(sum(total), 0), max(score_max),
                       sum(critical), sum(high), sum(medium)
                FROM tds_overview_threat_days r WHERE r.bucket >= :since AND r.bucket < :today
                """ + predicate + """
                GROUP BY r.bucket
                UNION ALL
                SELECT CAST(:today AS timestamptz), count(*), avg(threat_score), max(threat_score),
                       count(*) FILTER (WHERE threat_level = 'CRITICAL'),
                       count(*) FILTER (WHERE threat_level = 'HIGH'),
                       count(*) FILTER (WHERE threat_level = 'MEDIUM')
                FROM threat_assessments r WHERE r.assessment_time BETWEEN :today AND :now
                """ + predicate + " HAVING count(*) > 0 ORDER BY 1",
                params(customer, tenant, since).addValue("today", Timestamp.from(today))
                        .addValue("now", Timestamp.from(now)),
                (rs, row) -> new Object[]{rs.getTimestamp(1), rs.getLong(2), rs.getBigDecimal(3),
                        rs.getBigDecimal(4), rs.getLong(5), rs.getLong(6), rs.getLong(7)});
    }

    List<Object[]> ports(String customer, Long tenant, Instant since) {
        return jdbc.query("""
                SELECT CAST(substring(metric FROM 3) AS integer) AS port, sum(total) AS hits,
                       sum(sum(total)) OVER ()
                FROM port_daily_stats r WHERE r.bucket >= :since AND r.metric LIKE 'p:%'
                """ + scope(customer) + " GROUP BY metric ORDER BY hits DESC, port LIMIT 15",
                params(customer, tenant, since), columns(3));
    }

    List<Object[]> protocols(String customer, Long tenant, Instant since) {
        return jdbc.query("""
                SELECT substring(metric FROM 3) AS protocol, sum(total) AS hits
                FROM port_daily_stats r WHERE r.bucket >= :since AND r.metric LIKE 'n:%'
                """ + scope(customer) + " GROUP BY metric ORDER BY hits DESC, protocol",
                params(customer, tenant, since), columns(2));
    }

    private static String scope(String customer) {
        return customer == null ? TENANT : CUSTOMER;
    }

    private static MapSqlParameterSource params(String customer, Long tenant, Instant since) {
        return new MapSqlParameterSource("customer", customer).addValue("tenant", tenant)
                .addValue("since", Timestamp.from(since));
    }

    private static RowMapper<Object[]> columns(int count) {
        return (rs, row) -> readColumns(rs, count);
    }

    private static Object[] readColumns(ResultSet rs, int count) throws SQLException {
        Object[] row = new Object[count];
        for (int i = 0; i < count; i++) {
            row[i] = rs.getObject(i + 1);
        }
        return row;
    }
}
