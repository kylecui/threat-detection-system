package com.threatdetection.customer.device.service;

import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Service;

import java.util.Locale;

/** Runs telemetry ownership repair outside the interactive bind transaction. */
@Service
@RequiredArgsConstructor
@Slf4j
public class DeviceBackfillService {

    private final JdbcTemplate jdbcTemplate;

    @Async
    public void backfillCustomerId(String devSerial, String customerId) {
        String normalizedSerial = devSerial.trim().toUpperCase(Locale.ROOT);
        updateUnknown("attack_events", "UPPER(BTRIM(dev_serial))", normalizedSerial, customerId);
        updateUnknown("device_status_history", "UPPER(dev_serial)", normalizedSerial, customerId);
        updateUnknown("topology_snapshots", "UPPER(device_id)", normalizedSerial, customerId);
    }

    private void updateUnknown(String table, String serialExpression, String serial, String customerId) {
        try {
            // The worker may start after a subsequent unbind or rebind.
            int updated = jdbcTemplate.update("""
                    UPDATE %s SET customer_id = ?
                    WHERE %s = ? AND customer_id = 'unknown'
                      AND EXISTS (
                        SELECT 1 FROM device_customer_mapping
                        WHERE customer_id = ? AND UPPER(dev_serial) = ?
                          AND is_active = TRUE AND unbind_time IS NULL)
                    """.formatted(table, serialExpression), customerId, serial, customerId, serial);
            if (updated > 0) {
                log.info("Backfilled {} {} rows for device {}", updated, table, serial);
            }
        } catch (org.springframework.dao.DataAccessException ex) {
            log.warn("Failed to backfill {} for device {}: {}", table, serial, ex.getMessage());
        }
    }
}
