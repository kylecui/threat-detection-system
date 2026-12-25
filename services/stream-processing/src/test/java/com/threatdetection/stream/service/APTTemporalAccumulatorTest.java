package com.threatdetection.stream.service;

import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.time.temporal.ChronoUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class APTTemporalAccumulatorTest {

    @Test
    void alignsTimesWithinTheSameNinetyDayBucket() {
        Instant start = Instant.EPOCH.plus(90 * 200L, ChronoUnit.DAYS);
        Instant nextStart = start.plus(90, ChronoUnit.DAYS);

        assertEquals(start, APTTemporalAccumulator.bucketStart(start.plusSeconds(15)));
        assertEquals(start, APTTemporalAccumulator.bucketStart(nextStart.minusNanos(1)));
        assertEquals(nextStart, APTTemporalAccumulator.bucketStart(nextStart));
    }

    @Test
    void upsertAccumulatesAttackCountsUsingTheExistingBucketKey() {
        String sql = APTTemporalAccumulator.UPSERT_SQL;
        assertTrue(sql.contains("ON CONFLICT (customer_id, attack_mac, window_start) DO UPDATE"));
        assertTrue(sql.contains("total_attack_count = apt_temporal_accumulations.total_attack_count + EXCLUDED.total_attack_count"));
        assertFalse(sql.contains("window_start = EXCLUDED.window_start"));
    }
}
