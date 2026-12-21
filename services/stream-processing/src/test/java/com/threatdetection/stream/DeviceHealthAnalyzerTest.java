package com.threatdetection.stream;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.threatdetection.stream.model.StatusEvent;
import org.junit.jupiter.api.Test;

import java.time.Instant;

import static org.junit.jupiter.api.Assertions.assertEquals;

class DeviceHealthAnalyzerTest {
    @Test
    void preservesHeartbeatIdentityAndClocksAndEscapesTheRawLog() throws Exception {
        String raw = "source\\name \"quoted\"\r\nnext line";
        var event = new StatusEvent("serial-a", 2, 10, 15, 1700000000, -1, "2026-02-28 10:01:02", raw);
        event.setHeartbeatUid("11111111-1111-4111-8111-111111111111");
        event.setSentAt(Instant.parse("2026-02-28T02:01:02Z"));
        event.setReceivedAt(Instant.parse("2026-02-28T02:01:04.123456Z"));
        event.setRawTime("2026-02-28 10:01:02");

        var report = new ObjectMapper().readTree(new StreamProcessingJob.DeviceHealthAnalyzer().map(event));
        assertEquals(raw, report.get("rawLog").asText());
        assertEquals(event.getHeartbeatUid(), report.get("heartbeatUid").asText());
        assertEquals(event.getSentAt().toString(), report.get("sentAt").asText());
        assertEquals(event.getReceivedAt().toString(), report.get("receivedAt").asText());
        assertEquals(event.getRawTime(), report.get("rawTime").asText());
    }
}
