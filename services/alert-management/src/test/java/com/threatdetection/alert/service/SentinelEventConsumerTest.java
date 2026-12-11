package com.threatdetection.alert.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.jdbc.core.namedparam.SqlParameterSource;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class SentinelEventConsumerTest {
    private final ObjectMapper mapper = new ObjectMapper();
    private final NamedParameterJdbcTemplate db = mock(NamedParameterJdbcTemplate.class);
    private final SentinelEventConsumer consumer = new SentinelEventConsumer(mapper,db,3);

    @Test
    void verifiesIdentityAndKeepsOriginalOffsetAndLinkFields() throws Exception {
        String value=message("sniffer","{\"suspect_mac\":\"00-00-0c-12-34-56\",\"response_count\":3,\"suspect_ip\":\"192.0.2.10\"}");
        var event=consumer.decode("sniffer-events","fixture-v2",value);
        assertEquals("00:00:0C:12:34:56",event.mac());
        assertEquals("HIGH",event.severity());
        assertEquals("2026-11-30T18:00Z",event.time().toString());
        assertEquals(event.id(),consumer.decode("sniffer-events","fixture-v2",value).id());
        assertThrows(IllegalArgumentException.class,() -> consumer.decode("policy-events","fixture-v2",value));
        assertThrows(IllegalArgumentException.class,() -> consumer.decode("sniffer-events","other-device",value));
    }

    @Test
    void highSeverityCreatesOneScopedAlertAndReplayStopsAtStore() throws Exception {
        var record = new ConsumerRecord<>("threat-detection-events",0,12L,"fixture-v2",
                message("threat","{\"src_mac\":\"00:00:0C:12:34:56\",\"dst_port\":3389,\"threat_level\":4}"));
        when(db.update(contains("INSERT INTO sentinel_v2_events"),any(MapSqlParameterSource.class))).thenReturn(1,0);
        consumer.consume(record);
        consumer.consume(record);
        verify(db,times(2)).update(contains("INSERT INTO sentinel_v2_events"),any(MapSqlParameterSource.class));
        verify(db).update(contains("AND NOT tds_host_noise_matches"),org.mockito.ArgumentMatchers.<SqlParameterSource>argThat(args -> {
            var params=(MapSqlParameterSource)args;
            return "CRITICAL".equals(params.getValue("severity"))
                    && "customer-fixture".equals(params.getValue("customer"))
                    && "T1021.001".equals(params.getValue("technique"));
        }));
    }

    @Test
    void normalizesAllFiveTopicsWithoutInventingAnActorForBackgroundOrAudit() throws Exception {
        assertNull(consumer.decode("audit-events","fixture-v2",message("audit","{}")).mac());
        assertNull(consumer.decode("bg-traffic-events","fixture-v2",message("bg","{}")).mac());
        assertNull(consumer.decode("policy-events","fixture-v2",message("policy","{}")).mac());
        assertEquals("MEDIUM",consumer.decode("sniffer-events","fixture-v2",
                message("sniffer","{\"response_count\":2}")).severity());
    }

    private String message(String kind,String data) throws Exception {
        var raw=mapper.createObjectNode().put("v",2).put("device_id","fixture-v2").put("seq",17)
                .put("ts","2026-11-30T13:00:00-05:00").put("type",kind);
        raw.set("data",mapper.readTree(data));
        return mapper.createObjectNode().put("deviceId","fixture-v2").put("customerId","customer-fixture")
                .put("rawPayload",raw.toString()).toString();
    }
}
