package com.threatdetection.assessment.report;

import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.CacheControl;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import java.nio.charset.StandardCharsets;
import java.time.LocalDate;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.UUID;

@RestController
@RequestMapping("/api/v1/assessment/reports")
public class SecurityReportController {
    public record Generate(String kind, String locale, LocalDate start, LocalDate end, String mac) {}
    public record ScheduleUpdate(boolean enabled, @JsonProperty("notify") boolean push, String locale) {}
    private final SecurityReports reports;

    SecurityReportController(SecurityReports reports) { this.reports=reports; }

    @GetMapping("/triage")
    public List<Map<String,Object>> triage(HttpServletRequest request) {
        long tenant=reports.triageTenant(roles(request),actor(request),tenant(request),number(request.getParameter("tenant_id")));
        return reports.triage(tenant).stream().sorted(Comparator
                .comparingLong((Map<String,Object> row)->((Number)row.get("open_high")).longValue()).reversed()
                .thenComparing(Comparator.comparingLong((Map<String,Object> row)->((Number)row.get("active_hosts")).longValue()).reversed())
                .thenComparing(row->row.get("customer_id").toString())).toList();
    }

    @GetMapping
    public List<Map<String,Object>> history(HttpServletRequest request,@RequestParam(defaultValue="0") int offset) {
        return reports.history(scope(request,false),offset);
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    public Map<String,UUID> generate(HttpServletRequest request,@RequestBody Generate body) {
        return Map.of("id",reports.generate(scope(request,true),body.kind,body.locale,body.start,body.end,body.mac));
    }

    @GetMapping("/{id}")
    public Object report(HttpServletRequest request,@PathVariable UUID id) {
        return reports.get(scope(request,false),id);
    }

    @GetMapping("/{id}/export")
    public ResponseEntity<byte[]> export(HttpServletRequest request,@PathVariable UUID id,@RequestParam String format) {
        var stored=reports.get(scope(request,false),id);
        boolean isPdf="pdf".equals(format);
        if (!isPdf && !"html".equals(format)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Use html or pdf");
        var content=isPdf?reports.pdf(stored):stored.document().html(stored.narrative()).getBytes(StandardCharsets.UTF_8);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .header(HttpHeaders.CONTENT_DISPOSITION,ContentDisposition.attachment().filename("security-report-"+id+"."+format).build().toString())
                .header("X-Content-Type-Options","nosniff")
                .contentType(isPdf?MediaType.APPLICATION_PDF:new MediaType("text","html",StandardCharsets.UTF_8)).body(content);
    }

    @GetMapping("/schedules")
    public List<Map<String,Object>> schedules(HttpServletRequest request) {
        return reports.schedules(scope(request,true));
    }

    @PutMapping("/schedules/{cadence}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void schedule(HttpServletRequest request,@PathVariable String cadence,@RequestBody ScheduleUpdate schedule) {
        reports.schedule(scope(request,true),cadence,schedule.enabled,schedule.push,schedule.locale);
    }

    private SecurityReports.Scope scope(HttpServletRequest request,boolean write) {
        return reports.authorize(roles(request),actor(request),tenant(request),request.getHeader("X-Customer-Id"),
                number(request.getParameter("tenant_id")),request.getParameter("customer_id"),write);
    }

    private static Long actor(HttpServletRequest request){return number(request.getHeader("X-Auth-UserId"));}
    private static Long tenant(HttpServletRequest request){return number(request.getHeader("X-Tenant-Id"));}
    private static String roles(HttpServletRequest request){var value=request.getHeader("X-Auth-Roles");return value==null?"":value;}
    private static Long number(String value) {
        if (value==null || value.isBlank()) return null;
        try {return Long.valueOf(value);}
        catch(NumberFormatException invalid) {throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Invalid report scope");}
    }
}

@Component
class SecurityReportScheduler {
    private final SecurityReports reports;

    SecurityReportScheduler(SecurityReports reports) {this.reports=reports;}

    @Scheduled(fixedDelayString="${report.scheduler-delay-ms:30000}",initialDelayString="${report.scheduler-delay-ms:30000}")
    @Async("reportTaskExecutor")
    public void run() {reports.runDueSchedule();}
}
