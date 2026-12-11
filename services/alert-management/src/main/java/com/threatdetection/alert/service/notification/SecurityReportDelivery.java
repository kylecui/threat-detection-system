package com.threatdetection.alert.service.notification;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.scheduling.annotation.Async;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.util.Map;
import java.util.UUID;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

/** Uses the customer webhook configured for the normal notification service. */
@Component
class SecurityReportDelivery {
    private static final Logger log=LoggerFactory.getLogger(SecurityReportDelivery.class);
    private final NamedParameterJdbcTemplate jdbc;
    private final NotificationService notification;

    SecurityReportDelivery(NamedParameterJdbcTemplate jdbc, NotificationService notification) {
        this.jdbc=jdbc; this.notification=notification;
    }

    @Scheduled(fixedDelayString="${report.scheduler-delay-ms:30000}",initialDelayString="${report.scheduler-delay-ms:30000}")
    @Async("notificationTaskExecutor")
    public void deliverDue() {
        jdbc.update("""
                UPDATE security_reports SET delivery_state='FAILED' WHERE delivery_state='SENDING'
                    AND delivery_due_at <= now() AND delivery_attempts>=3
                """,new MapSqlParameterSource());
        var jobs=jdbc.queryForList("""
                UPDATE security_reports r SET delivery_state='SENDING',delivery_attempts=delivery_attempts+1,
                    delivery_due_at=now()+interval '90 seconds' WHERE r.id=(
                    SELECT q.id FROM security_reports q
                    JOIN security_report_schedules s ON s.id=q.schedule_id AND s.enabled AND s.notify
                    JOIN customers c ON c.customer_id=q.customer_id AND c.tenant_id=q.tenant_id AND c.status='ACTIVE'
                    JOIN tenants t ON t.id=q.tenant_id AND t.status='ACTIVE'
                    WHERE q.delivery_state IN ('PENDING','SENDING') AND q.delivery_attempts<3 AND q.delivery_due_at<=now()
                    ORDER BY q.delivery_due_at LIMIT 1 FOR UPDATE OF q SKIP LOCKED
                ) RETURNING r.id,r.customer_id,r.delivery_attempts,r.kind,r.facts->>'title' AS title,
                    r.facts->>'summary' AS summary,r.facts->>'period' AS report_period
                """,new MapSqlParameterSource());
        if (jobs.isEmpty()) return;
        var job=jobs.get(0);
        UUID id=(UUID)job.get("id");
        String customer=(String)job.get("customer_id");
        int attempt=((Number)job.get("delivery_attempts")).intValue();
        var payload=Map.of("type","security_report","reportId",id.toString(),"customerId",customer,
                "reportKind",(String)job.get("kind"),"title",(String)job.get("title"),"summary",(String)job.get("summary"),
                "period",(String)job.get("report_period"),"reportPath","/investigate/reports?customer="
                        +URLEncoder.encode(customer,StandardCharsets.UTF_8)+"&report="+id);
        String state;
        try {
            state=notification.sendSecurityReport(customer,id.toString(),payload)?"SENT":"UNCONFIGURED";
        } catch (RuntimeException problem) {
            log.warn("Report delivery {} attempt {} did not receive success ({})",id,attempt,problem.getClass().getSimpleName());
            state=attempt>=3?"FAILED":"PENDING";
        }
        jdbc.update("""
                UPDATE security_reports SET delivery_state=:state,delivery_due_at=now()+interval '60 seconds'
                WHERE id=:id AND delivery_state='SENDING' AND delivery_attempts=:attempt
                """,new MapSqlParameterSource("id",id).addValue("state",state).addValue("attempt",attempt));
    }
}
