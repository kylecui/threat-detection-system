package com.threatdetection.assessment.report;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.threatdetection.assessment.controller.HostInvestigationController;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

import java.sql.Timestamp;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

@Service
class SecurityReports {
    record Scope(long tenant, String customer, String customerName, long actor) {}
    record Window(OffsetDateTime start, OffsetDateTime end) {}
    record Job(UUID id, Scope scope, ReportDocument document) {}
    record Saved(ReportDocument document, String narrative) {}

    private static final Set<String> ROLES=Set.of("SUPER_ADMIN","TENANT_ADMIN","CUSTOMER_ADMIN","CUSTOMER_USER");
    private static final Set<String> ADMIN=Set.of("SUPER_ADMIN","TENANT_ADMIN");
    private static final int PAGE=100;
    private static final int REPORT_EVENTS=300;
    private final NamedParameterJdbcTemplate jdbc;
    private final ObjectMapper mapper;
    private final ReportData data;
    private final ReportRenderer render;
    private final HostInvestigationController hosts;
    private final TransactionTemplate transactions;

    SecurityReports(NamedParameterJdbcTemplate jdbc, ObjectMapper mapper, ReportData data, ReportRenderer render,
                    HostInvestigationController hosts, TransactionTemplate transactions) {
        this.jdbc=jdbc; this.mapper=mapper; this.data=data; this.render=render; this.hosts=hosts;
        this.transactions=transactions;
    }

    long triageTenant(String roles, Long actor, Long headerTenant, Long selectedTenant) {
        var rolesSet=roles(roles);
        if (actor==null || !rolesSet.stream().anyMatch(ADMIN::contains)) throw denied();
        Long tenant=rolesSet.contains("SUPER_ADMIN") ? selectedTenant : headerTenant;
        if (tenant==null || tenant<1) throw invalid("Select an active tenant");
        return tenant;
    }

    Scope authorize(String roles, Long actor, Long headerTenant, String headerCustomer,
                    Long selectedTenant, String customer, boolean write) {
        var rolesSet=roles(roles);
        if (actor==null || rolesSet.stream().noneMatch(ROLES::contains) || write && !rolesSet.contains("CUSTOMER_ADMIN")
                && rolesSet.stream().noneMatch(ADMIN::contains)) {
            throw denied();
        }
        if (customer==null || customer.isBlank()) throw invalid("Select an active customer");
        var scope=jdbc.queryForList("""
                SELECT c.tenant_id,c.name FROM customers c JOIN tenants t ON t.id=c.tenant_id
                WHERE c.customer_id=:customer AND c.status='ACTIVE' AND t.status='ACTIVE'
                """, new MapSqlParameterSource("customer",customer));
        if (scope.isEmpty()) throw denied();
        long tenant=((Number)scope.get(0).get("tenant_id")).longValue();
        if (rolesSet.contains("SUPER_ADMIN")) {
            if (selectedTenant!=null && selectedTenant!=tenant) throw denied();
        } else if ((rolesSet.contains("TENANT_ADMIN") && headerTenant==null) || (headerTenant!=null && headerTenant!=tenant)
                || (!rolesSet.contains("TENANT_ADMIN") && !customer.equals(headerCustomer))) {
            throw denied();
        }
        return new Scope(tenant,customer,(String)scope.get(0).get("name"),actor);
    }

    List<Map<String,Object>> triage(long tenant) { return data.triage(tenant); }

    List<Map<String,Object>> history(Scope scope, int offset) {
        return jdbc.queryForList("""
                SELECT id,kind,locale,host_mac,range_start,range_end,created_at,delivery_state,(narrative IS NOT NULL) AS narrated
                FROM security_reports WHERE tenant_id=:tenant AND customer_id=:customer
                ORDER BY created_at DESC,id DESC LIMIT 50 OFFSET :offset
                """,args(scope).addValue("offset",Math.max(0,Math.min(10_000,offset))));
    }

    Saved get(Scope scope, UUID id) {
        var rows=jdbc.queryForList("SELECT facts::text AS facts,narrative FROM security_reports WHERE id=:id " +
                "AND tenant_id=:tenant AND customer_id=:customer",args(scope).addValue("id",id));
        if (rows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Report not found");
        try {
            return new Saved(mapper.readValue((String)rows.get(0).get("facts"),ReportDocument.class),
                    (String)rows.get(0).get("narrative"));
        } catch (JsonProcessingException invalid) {
            throw new IllegalStateException("Stored report has invalid data",invalid);
        }
    }

    UUID generate(Scope scope,String kind,String locale,LocalDate start,LocalDate end,String mac) {
        locale=locale(locale);
        if (kind==null || !Set.of("WEEKLY","MONTHLY","CUSTOM","HOST").contains(kind)) throw invalid("Unsupported report kind");
        Window window=window(kind,start,end,OffsetDateTime.now(ZoneOffset.UTC));
        if (kind.equals("HOST") && (mac==null || !mac.matches("(?i)([0-9a-f]{2}[:-]){5}[0-9a-f]{2}"))) {
            throw invalid("Invalid host MAC");
        }
        String normalized=kind.equals("HOST") ? mac.replace('-',':').toUpperCase(Locale.ROOT) : null;
        ReportDocument document=document(scope,kind,locale,window,normalized);
        UUID id=store(scope,kind,locale,window,normalized,null,false,document);
        enrich(new Job(id,scope,document));
        return id;
    }

    List<Map<String,Object>> schedules(Scope scope) {
        return jdbc.queryForList("""
                SELECT id,cadence,enabled,notify,locale,next_run_at FROM security_report_schedules
                WHERE tenant_id=:tenant AND customer_id=:customer ORDER BY cadence
                """,args(scope));
    }

    void schedule(Scope scope,String cadence,boolean enabled,boolean notify,String locale) {
        if (cadence==null || !Set.of("WEEKLY","MONTHLY").contains(cadence)) throw invalid("Unsupported schedule cadence");
        jdbc.update("""
                INSERT INTO security_report_schedules(customer_id,tenant_id,actor_id,cadence,enabled,notify,locale,next_run_at)
                VALUES(:customer,:tenant,:actor,:cadence,:enabled,:notify,:locale,:nextRun)
                ON CONFLICT(customer_id,cadence) DO UPDATE SET actor_id=excluded.actor_id,tenant_id=excluded.tenant_id,
                  enabled=excluded.enabled,notify=excluded.notify,locale=excluded.locale,updated_at=now(),
                  next_run_at=CASE WHEN security_report_schedules.enabled AND excluded.enabled THEN security_report_schedules.next_run_at
                                   ELSE excluded.next_run_at END
                """, args(scope).addValue("cadence",cadence).addValue("enabled",enabled).addValue("notify",notify)
                .addValue("locale",locale(locale)).addValue("nextRun",nextRun(cadence,OffsetDateTime.now(ZoneOffset.UTC))));
    }

    void runDueSchedule() {
        Job job=transactions.execute(state -> {
            var due=jdbc.queryForList("""
                    SELECT s.*,c.name FROM security_report_schedules s JOIN customers c ON c.customer_id=s.customer_id
                        AND c.tenant_id=s.tenant_id JOIN tenants t ON t.id=s.tenant_id
                    WHERE s.enabled AND s.next_run_at<=now() AND c.status='ACTIVE' AND t.status='ACTIVE'
                    ORDER BY s.next_run_at LIMIT 1 FOR UPDATE OF s SKIP LOCKED
                    """,new MapSqlParameterSource());
            if (due.isEmpty()) return null;
            var row=due.get(0);
            var scope=new Scope(((Number)row.get("tenant_id")).longValue(),(String)row.get("customer_id"),
                    (String)row.get("name"),((Number)row.get("actor_id")).longValue());
            String cadence=(String)row.get("cadence"), language=(String)row.get("locale");
            UUID schedule=(UUID)row.get("id");
            OffsetDateTime now=OffsetDateTime.now(ZoneOffset.UTC);
            Window window=window(cadence,null,null,now);
            ReportDocument document=document(scope,cadence,language,window,null);
            UUID id=store(scope,cadence,language,window,null,schedule,Boolean.TRUE.equals(row.get("notify")),document);
            jdbc.update("UPDATE security_report_schedules SET next_run_at=:nextRun WHERE id=:id",new MapSqlParameterSource("id",schedule)
                    .addValue("nextRun",nextRun(cadence,now)));
            return id==null ? null : new Job(id,scope,document);
        });
        if (job!=null) enrich(job);
    }

    byte[] pdf(Saved saved) { return render.pdf(saved.document,saved.narrative); }

    private void enrich(Job job) {
        var scope=job.scope;
        String text=render.narrative(job.document,scope.actor,scope.tenant,scope.customer);
        if (text!=null) jdbc.update("UPDATE security_reports SET narrative=:text WHERE id=:id",new MapSqlParameterSource("id",job.id)
                .addValue("text",text));
    }

    private UUID store(Scope scope,String kind,String locale,Window window,String mac,UUID schedule,boolean push,ReportDocument doc) {
        try {
            var rows=jdbc.queryForList("""
                    INSERT INTO security_reports(customer_id,tenant_id,actor_id,kind,locale,host_mac,range_start,range_end,
                      schedule_id,facts,delivery_state) VALUES(:customer,:tenant,:actor,:kind,:locale,:mac,:start,:end,
                      :schedule,cast(:document AS jsonb),:state) ON CONFLICT(schedule_id,range_end) DO NOTHING RETURNING id
                    """,args(scope).addValue("kind",kind).addValue("locale",locale).addValue("mac",mac)
                    .addValue("start",window.start).addValue("end",window.end).addValue("schedule",schedule)
                    .addValue("state",push?"PENDING":"NOT_REQUESTED").addValue("document",mapper.writeValueAsString(doc)),UUID.class);
            return rows.isEmpty()?null:rows.get(0);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Could not save report document",error);
        }
    }

    private ReportDocument document(Scope scope,String kind,String locale,Window window,String mac) {
        String period=window.start.toString()+" — "+window.end.toString();
        if (kind.equals("HOST")) return hostDocument(scope,locale,window,mac,period);
        try {
            return ReportDocument.posture(scope.customerName,period,locale,data.period(scope.tenant,scope.customer,window.start,window.end),mapper);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Could not build report document",error);
        }
    }

    private ReportDocument hostDocument(Scope scope,String locale,Window window,String mac,String period) {
        var first=hosts.entity(mac,scope.customer,scope.tenant,window.end,"",PAGE);
        var snapshot=first;
        List<Map<String,Object>> events=new ArrayList<>();
        boolean truncated=false;
        for (int page=0;page<REPORT_EVENTS/PAGE;page++) {
            @SuppressWarnings("unchecked") var items=(List<Map<String,Object>>)snapshot.get("events");
            if (items.isEmpty()) break;
            for (var event:items) {
                if (eventTime(event).isBefore(window.start)) {
                    return ReportDocument.host(scope.customerName,period,locale,mac,first,events,false);
                }
                events.add(event);
            }
            truncated=Boolean.TRUE.equals(snapshot.get("hasMore"));
            if (!truncated || page+1==REPORT_EVENTS/PAGE) break;
            var tail=items.get(items.size()-1);
            snapshot=hosts.entity(mac,scope.customer,scope.tenant,eventTime(tail),tail.get("event_id").toString(),PAGE);
        }
        return ReportDocument.host(scope.customerName,period,locale,mac,first,events,truncated);
    }

    private static OffsetDateTime eventTime(Map<String,Object> event) {
        Object value=event.get("occurred_at");
        if (value instanceof OffsetDateTime time) return time;
        if (value instanceof Timestamp time) return time.toInstant().atOffset(ZoneOffset.UTC);
        throw new IllegalStateException("Timeline row has no timestamp");
    }

    static Window window(String kind,LocalDate start,LocalDate end,OffsetDateTime now) {
        var today=now.toLocalDate();
        if (kind.equals("HOST")) return new Window(now.minusDays(30),now);
        if (kind.equals("CUSTOM")) {
            if (start==null || end==null || end.isBefore(start) || end.isAfter(today) || ChronoUnit.DAYS.between(start,end)>=90) {
                throw invalid("Date range must contain 1 to 90 days up to today");
            }
            return new Window(midnight(start),end.equals(today)?now:midnight(end.plusDays(1)));
        }
        var boundary=midnight(kind.equals("WEEKLY")? today.minusDays(today.getDayOfWeek().getValue()-1L):today.withDayOfMonth(1));
        return new Window(kind.equals("WEEKLY")?boundary.minusWeeks(1):boundary.minusMonths(1),boundary);
    }

    static OffsetDateTime nextRun(String cadence,OffsetDateTime now) {
        var day=now.toLocalDate();
        return midnight(cadence.equals("WEEKLY")?day.plusDays(8L-day.getDayOfWeek().getValue()):day.plusMonths(1).withDayOfMonth(1));
    }

    private static String locale(String locale) {return "en-US".equals(locale)?"en-US":"zh-CN";}
    private static OffsetDateTime midnight(LocalDate date){return date.atStartOfDay().atOffset(ZoneOffset.UTC);}
    private static Set<String> roles(String header){return Set.copyOf(Arrays.asList(header.split(",")));}
    private static MapSqlParameterSource args(Scope scope){return new MapSqlParameterSource("tenant",scope.tenant)
            .addValue("customer",scope.customer).addValue("actor",scope.actor);}
    private static ResponseStatusException denied(){return new ResponseStatusException(HttpStatus.FORBIDDEN,"Report scope is not authorized");}
    private static ResponseStatusException invalid(String reason){return new ResponseStatusException(HttpStatus.BAD_REQUEST,reason);}
}
