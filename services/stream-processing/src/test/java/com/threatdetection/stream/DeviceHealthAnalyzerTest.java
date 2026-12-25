package com.threatdetection.stream;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.threatdetection.stream.model.StatusEvent;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.time.Instant;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class DeviceHealthAnalyzerTest {
    private static final long DEVICE_START_TIME = 1_700_000_000L;

    @ParameterizedTest
    @CsvSource({
            "1700000000, 0, true",
            "1700000000, 1699999999, true",
            "1700000000, -1, true",
            "-1, -1, false",
            "1700000000, -2, false"
    })
    void validatesHeartbeatTimestamps(long devStartTime, long devEndTime, boolean valid) {
        var event = new StatusEvent("serial-a", 2, 10, 15, devStartTime, devEndTime, "2026-02-28 10:01:02", "heartbeat");

        assertEquals(valid, StreamProcessingJob.isStatusEventValid(event));
    }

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

    @Test
    void treatsNoExpirationAsHealthy() throws Exception {
        var report = analyze(-1, Instant.now());

        assertTrue(report.get("isHealthy").asBoolean());
        assertFalse(report.get("isExpired").asBoolean());
        assertFalse(report.get("isExpiringSoon").asBoolean());
        assertEquals(-1, report.get("daysUntilExpiry").asLong());
    }

    @ParameterizedTest
    @CsvSource({"3, 0", "600, 0", "600, -60", "600, 60"})
    void treatsEndTimeNearSentAtAsHeartbeat(long deliveryDelaySeconds, long endTimeOffsetSeconds) throws Exception {
        Instant sentAt = Instant.now().minusSeconds(deliveryDelaySeconds);
        var report = analyze(sentAt.getEpochSecond() + endTimeOffsetSeconds, sentAt);

        assertTrue(report.get("isHealthy").asBoolean());
        assertFalse(report.get("isExpired").asBoolean());
        assertFalse(report.get("isExpiringSoon").asBoolean());
        assertEquals(-1, report.get("daysUntilExpiry").asLong());
    }

    @Test
    void usesCurrentTimeWhenSentAtIsMissing() throws Exception {
        var report = analyze(Instant.now().getEpochSecond() - 3, null);

        assertTrue(report.get("isHealthy").asBoolean());
        assertFalse(report.get("isExpired").asBoolean());
        assertFalse(report.get("isExpiringSoon").asBoolean());
        assertEquals(-1, report.get("daysUntilExpiry").asLong());
    }

    @Test
    void marksExpiredLicenseAsUnhealthy() throws Exception {
        Instant sentAt = Instant.now();
        var report = analyze(sentAt.getEpochSecond() - 86400, sentAt);

        assertFalse(report.get("isHealthy").asBoolean());
        assertTrue(report.get("isExpired").asBoolean());
        assertFalse(report.get("isExpiringSoon").asBoolean());
        assertEquals(-1, report.get("daysUntilExpiry").asLong());
    }

    @Test
    void marksUnactivatedLicenseAsUnhealthy() throws Exception {
        var report = analyze(0, Instant.ofEpochSecond(DEVICE_START_TIME + 300));

        assertFalse(report.get("isHealthy").asBoolean());
        assertTrue(report.get("isExpired").asBoolean());
        assertFalse(report.get("isExpiringSoon").asBoolean());
        assertEquals(-1, report.get("daysUntilExpiry").asLong());
    }

    @Test
    void marksLicenseThatExpiredBeforeRestartAsUnhealthy() throws Exception {
        var report = analyze(DEVICE_START_TIME - 86_400, Instant.ofEpochSecond(DEVICE_START_TIME + 300));

        assertFalse(report.get("isHealthy").asBoolean());
        assertTrue(report.get("isExpired").asBoolean());
        assertFalse(report.get("isExpiringSoon").asBoolean());
    }

    @Test
    void reportsThreeDaysForLicenseExpiringSoon() throws Exception {
        Instant sentAt = Instant.now();
        var report = analyze(sentAt.getEpochSecond() + 3 * 86400 + 3600, sentAt);

        assertTrue(report.get("isHealthy").asBoolean());
        assertFalse(report.get("isExpired").asBoolean());
        assertTrue(report.get("isExpiringSoon").asBoolean());
        assertEquals(3, report.get("daysUntilExpiry").asLong());
    }

    private JsonNode analyze(long devEndTime, Instant sentAt) throws Exception {
        var event = new StatusEvent("serial-a", 2, 10, 15, DEVICE_START_TIME, devEndTime, "2026-02-28 10:01:02", "heartbeat");
        event.setSentAt(sentAt);
        return new ObjectMapper().readTree(new StreamProcessingJob.DeviceHealthAnalyzer().map(event));
    }
}
