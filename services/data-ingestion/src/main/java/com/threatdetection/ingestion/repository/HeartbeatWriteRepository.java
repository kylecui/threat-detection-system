package com.threatdetection.ingestion.repository;

import com.fasterxml.jackson.databind.node.ArrayNode;
import com.threatdetection.ingestion.model.HeartbeatEvent;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.time.Instant;
import java.time.ZoneOffset;

@Repository
public class HeartbeatWriteRepository {

    static final String UPSERT_INVENTORY = """
            INSERT INTO device_inventory (device_id, customer_id, firmware_version, uptime, last_seen, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (device_id) DO UPDATE SET
                customer_id = EXCLUDED.customer_id,
                firmware_version = EXCLUDED.firmware_version,
                uptime = EXCLUDED.uptime,
                last_seen = EXCLUDED.last_seen,
                updated_at = EXCLUDED.updated_at
            WHERE device_inventory.last_seen IS NULL OR device_inventory.last_seen <= EXCLUDED.last_seen
            """;

    static final String UPSERT_HOSTS = """
            INSERT INTO discovered_hosts (device_id, customer_id, mac_address, ip_address, vlan_id, is_decoy, first_seen, last_seen)
            SELECT ?, ?, host.mac_address, host.ip_address, host.vlan_id, host.is_decoy, ?, ?
            FROM jsonb_to_recordset(CAST(? AS jsonb))
                AS host(mac_address text, ip_address text, vlan_id integer, is_decoy boolean)
            ON CONFLICT (device_id, mac_address) DO UPDATE SET
                customer_id = EXCLUDED.customer_id,
                ip_address = EXCLUDED.ip_address,
                vlan_id = EXCLUDED.vlan_id,
                is_decoy = EXCLUDED.is_decoy,
                last_seen = EXCLUDED.last_seen
            """;

    private final JdbcTemplate jdbcTemplate;

    public HeartbeatWriteRepository(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    public boolean upsertInventory(HeartbeatEvent heartbeat, Instant eventTime, Instant now) {
        return jdbcTemplate.update(UPSERT_INVENTORY, heartbeat.getDeviceId(), heartbeat.getCustomerId(),
                heartbeat.getFirmwareVersion(), heartbeat.getUptimeSec(), eventTime.atOffset(ZoneOffset.UTC),
                now.atOffset(ZoneOffset.UTC), now.atOffset(ZoneOffset.UTC)) == 1;
    }

    public int upsertHosts(String deviceId, String customerId, ArrayNode hosts, Instant now) {
        return jdbcTemplate.update(UPSERT_HOSTS, deviceId, customerId,
                now.atOffset(ZoneOffset.UTC), now.atOffset(ZoneOffset.UTC), hosts.toString());
    }
}
