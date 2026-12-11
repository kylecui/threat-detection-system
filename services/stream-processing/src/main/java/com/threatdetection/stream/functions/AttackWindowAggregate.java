package com.threatdetection.stream.functions;

import com.threatdetection.stream.model.AttackEvent;
import org.apache.flink.api.common.functions.AggregateFunction;

import java.time.Instant;
import java.util.HashMap;
import java.util.HashSet;

/** Keeps the scoring inputs in window state and leaves full records to the raw JDBC sink. */
public final class AttackWindowAggregate implements AggregateFunction<AttackEvent, AttackWindowAggregate.Stats, AttackWindowAggregate.Stats> {
    private static final long MIN_VALID_TIMESTAMP = Instant.parse("2020-01-01T00:00:00Z").toEpochMilli();

    public static class Stats {
        public int attackCount;
        public String attackIp;
        public HashMap<String, Integer> honeypotAccessCount = new HashMap<>();
        public HashSet<Integer> ports = new HashSet<>();
        public HashSet<String> devices = new HashSet<>();
        public int validTimestampCount;
        public long earliestValidTimestamp = Long.MAX_VALUE;
        public long latestTimestamp = Long.MIN_VALUE;

        long eventTimeSpan() {
            return validTimestampCount >= 2 ? latestTimestamp - earliestValidTimestamp : 0;
        }
    }

    @Override
    public Stats createAccumulator() {
        return new Stats();
    }

    @Override
    public Stats add(AttackEvent event, Stats stats) {
        stats.attackCount++;
        if (stats.attackIp == null) {
            stats.attackIp = event.getAttackIp();
        }
        stats.honeypotAccessCount.merge(event.getResponseIp(), 1, Integer::sum);
        stats.ports.add(event.getResponsePort());
        stats.devices.add(event.getDevSerial());
        long timestamp = event.getTimestamp().toEpochMilli();
        stats.latestTimestamp = Math.max(stats.latestTimestamp, timestamp);
        if (timestamp >= MIN_VALID_TIMESTAMP) {
            stats.validTimestampCount++;
            stats.earliestValidTimestamp = Math.min(stats.earliestValidTimestamp, timestamp);
        }
        return stats;
    }

    @Override
    public Stats getResult(Stats stats) {
        return stats;
    }

    @Override
    public Stats merge(Stats left, Stats right) {
        left.attackCount += right.attackCount;
        if (left.attackIp == null) {
            left.attackIp = right.attackIp;
        }
        right.honeypotAccessCount.forEach((ip, count) -> left.honeypotAccessCount.merge(ip, count, Integer::sum));
        left.ports.addAll(right.ports);
        left.devices.addAll(right.devices);
        left.validTimestampCount += right.validTimestampCount;
        left.earliestValidTimestamp = Math.min(left.earliestValidTimestamp, right.earliestValidTimestamp);
        left.latestTimestamp = Math.max(left.latestTimestamp, right.latestTimestamp);
        return left;
    }
}
