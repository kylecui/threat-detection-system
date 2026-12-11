package com.threatdetection.stream.functions;

import com.threatdetection.stream.model.AttackEvent;
import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;

class AttackWindowAggregateTest {
    @Test
    void repeatedEventsDoNotExpandStateAndRetainScoringInputs() {
        var aggregate = new AttackWindowAggregate();
        var stats = aggregate.createAccumulator();
        var repeated = event("fixture-first", "192.0.2.2", "198.51.100.2", 22, "2026-12-01T10:00:05Z");
        for (int i = 0; i < 100_000; i++) {
            aggregate.add(repeated, stats);
        }
        var other = aggregate.createAccumulator();
        aggregate.add(event("fixture-second", "192.0.2.3", "198.51.100.3", 21, "1970-01-01T00:00:01Z"), other);
        aggregate.add(event("fixture-second", "192.0.2.3", "198.51.100.3", 22, "2026-12-01T10:00:01Z"), other);
        var result = aggregate.merge(stats, other);

        assertEquals(100_002, result.attackCount);
        assertEquals("192.0.2.2", result.attackIp);
        assertEquals(2, result.honeypotAccessCount.size());
        assertEquals(100_000, result.honeypotAccessCount.get("198.51.100.2"));
        assertEquals(Set.of(21, 22), result.ports);
        assertEquals(Set.of("fixture-first", "fixture-second"), result.devices);
        assertEquals(4_000, result.eventTimeSpan());
    }

    private static AttackEvent event(String serial, String actor, String target, int port, String timestamp) {
        var event = new AttackEvent();
        event.setDevSerial(serial);
        event.setAttackIp(actor);
        event.setResponseIp(target);
        event.setResponsePort(port);
        event.setTimestamp(Instant.parse(timestamp));
        return event;
    }
}
