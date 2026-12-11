package com.threatdetection.assessment.report;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.web.server.ResponseStatusException;

import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class SecurityReportsTest {
    @Test
    void reportWindowsAndScheduleUseClosedUtcBoundaries() {
        var now=OffsetDateTime.parse("2026-12-01T14:30:00Z");
        var week=SecurityReports.window("WEEKLY",null,null,now);
        assertEquals("2026-11-23T00:00Z",week.start().toString());
        assertEquals("2026-11-30T00:00Z",week.end().toString());
        assertEquals("2026-12-07T00:00Z",SecurityReports.nextRun("WEEKLY",now).toString());
        assertEquals("2027-01-01T00:00Z",SecurityReports.nextRun("MONTHLY",now).toString());
        var custom=SecurityReports.window("CUSTOM",LocalDate.parse("2026-11-29"),LocalDate.parse("2026-11-30"),now);
        assertEquals("2026-12-01T00:00Z",custom.end().toString());
        assertThrows(ResponseStatusException.class,()->SecurityReports.window("CUSTOM",now.toLocalDate().minusDays(90),now.toLocalDate(),now));
    }

    @Test
    void customerRoleCannotReadAnotherCustomerOrAccessTriage() {
        var jdbc=mock(NamedParameterJdbcTemplate.class);
        when(jdbc.queryForList(anyString(),any(MapSqlParameterSource.class)))
                .thenReturn(List.of(Map.of("tenant_id",7L,"name","Fixture")));
        var service=new SecurityReports(jdbc,new ObjectMapper(),null,null,null,null);
        assertEquals(403,assertThrows(ResponseStatusException.class,
                ()->service.triageTenant("CUSTOMER_ADMIN",22L,7L,7L)).getStatusCode().value());
        assertEquals(7L,service.triageTenant("TENANT_ADMIN",22L,7L,999L));
        assertEquals(403,assertThrows(ResponseStatusException.class,
                ()->service.authorize("CUSTOMER_USER",22L,null,"fixture-a",null,"fixture-b",false)).getStatusCode().value());
        assertEquals(7L,service.authorize("CUSTOMER_USER",22L,null,"fixture-a",null,"fixture-a",false).tenant());
        assertEquals(403,assertThrows(ResponseStatusException.class,
                ()->service.authorize("CUSTOMER_USER",22L,null,"fixture-a",null,"fixture-a",true)).getStatusCode().value());
    }

    @Test
    void reportHtmlHasStandalonePrintStylesAndEscapesEvidence() throws Exception {
        var metrics=new HashMap<String,Object>();
        metrics.putAll(Map.of("alerts",4,"closed",2,"new_high",1,"mttr_seconds",180,"severity_counts","{\"HIGH\":3}"));
        var doc=ReportDocument.posture("<script>scope</script>","UTC","en-US",metrics,new ObjectMapper());
        var html=doc.html("<img src=x onerror=alert(1)>");
        assertTrue(html.startsWith("<!doctype html>"));
        assertTrue(html.contains("@media print"));
        assertTrue(html.contains("50.0%"));
        assertTrue(html.contains("&lt;img"));
        assertFalse(html.contains("<script>"));
        assertTrue(doc.html(null).contains("1 newly high-risk hosts"));
    }
}
