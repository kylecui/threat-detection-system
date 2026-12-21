package com.threatdetection.ingestion.service;

import com.fasterxml.jackson.databind.node.ArrayNode;
import com.threatdetection.ingestion.model.DeviceInventoryEntity;
import com.threatdetection.ingestion.model.DiscoveredHostEntity;
import com.threatdetection.ingestion.model.HeartbeatEvent;
import com.threatdetection.ingestion.model.TopologySnapshotEntity;
import com.threatdetection.ingestion.repository.DeviceInventoryRepository;
import com.threatdetection.ingestion.repository.DiscoveredHostRepository;
import com.threatdetection.ingestion.repository.HeartbeatWriteRepository;
import com.threatdetection.ingestion.repository.TopologySnapshotRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;

import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;

@SpringBootTest
@ActiveProfiles("test")
@Import(HeartbeatPersistenceServiceTest.H2Writes.class)
class HeartbeatPersistenceServiceTest {

    @Autowired
    private HeartbeatPersistenceService heartbeatPersistenceService;

    @Autowired
    private DeviceInventoryRepository deviceInventoryRepository;

    @Autowired
    private TopologySnapshotRepository topologySnapshotRepository;

    @Autowired
    private DiscoveredHostRepository discoveredHostRepository;

    @MockBean
    private DevSerialToCustomerMappingService customerMappingService;

    @BeforeEach
    void setUp() {
        when(customerMappingService.isCustomerOperational(anyString())).thenReturn(true);
        discoveredHostRepository.deleteAll();
        topologySnapshotRepository.deleteAll();
        deviceInventoryRepository.deleteAll();
    }

    @Test
    void testPersistHeartbeat_NewDevice() {
        HeartbeatEvent heartbeat = buildHeartbeat(
                "jz-sniff-001",
                "customer-001",
                "2.1.0",
                86400L,
                25,
                3,
                List.of(
                        host("AA:BB:CC:DD:EE:01", "192.168.1.100", 10, false),
                        host("AA:BB:CC:DD:EE:02", "192.168.1.200", 10, true)
                )
        );

        heartbeatPersistenceService.persistHeartbeat(heartbeat);

        DeviceInventoryEntity inventory = deviceInventoryRepository.findById("jz-sniff-001").orElseThrow();
        assertEquals("customer-001", inventory.getCustomerId());
        assertEquals("2.1.0", inventory.getFirmwareVersion());
        assertEquals(86400L, inventory.getUptime());
        assertNotNull(inventory.getCreatedAt());
        assertNotNull(inventory.getUpdatedAt());
        assertEquals(heartbeat.getSentAt(), inventory.getLastSeen());
        assertEquals(heartbeat.getReceivedAt(), inventory.getUpdatedAt());

        List<TopologySnapshotEntity> snapshots = topologySnapshotRepository.findByDeviceIdOrderBySnapshotTimeDesc("jz-sniff-001");
        assertEquals(1, snapshots.size());
        assertEquals(heartbeat.getSentAt(), snapshots.get(0).getSnapshotTime());
        assertEquals(heartbeat.getReceivedAt(), snapshots.get(0).getReceivedAt());
        assertEquals(25, snapshots.get(0).getTotalIpsMonitored());
        assertEquals(3, snapshots.get(0).getActiveDecoyCount());
        assertNotNull(snapshots.get(0).getNetworkInterfaces());
        assertNotNull(snapshots.get(0).getRawTopology());

        List<DiscoveredHostEntity> hosts = discoveredHostRepository.findByDeviceId("jz-sniff-001");
        assertEquals(2, hosts.size());
    }

    @Test
    void testPersistHeartbeat_ExistingDevice() {
        HeartbeatEvent initial = buildHeartbeat(
                "jz-sniff-001",
                "customer-001",
                "2.1.0",
                1000L,
                10,
                2,
                List.of(host("AA:BB:CC:DD:EE:01", "192.168.1.100", 1, false))
        );
        heartbeatPersistenceService.persistHeartbeat(initial);

        HeartbeatEvent updated = buildHeartbeat(
                "jz-sniff-001",
                "customer-001",
                "2.2.0",
                2000L,
                12,
                3,
                List.of(host("AA:BB:CC:DD:EE:01", "192.168.1.101", 1, false))
        );
        heartbeatPersistenceService.persistHeartbeat(updated);

        assertEquals(1, deviceInventoryRepository.count());
        DeviceInventoryEntity inventory = deviceInventoryRepository.findById("jz-sniff-001").orElseThrow();
        assertEquals("2.2.0", inventory.getFirmwareVersion());
        assertEquals(2000L, inventory.getUptime());

        List<TopologySnapshotEntity> snapshots = topologySnapshotRepository.findByDeviceIdOrderBySnapshotTimeDesc("jz-sniff-001");
        assertEquals(2, snapshots.size());
        assertEquals(12, snapshots.get(0).getTotalIpsMonitored());
    }

    @Test
    void testPersistHeartbeat_UpsertDiscoveredHosts() {
        HeartbeatEvent first = buildHeartbeat(
                "jz-sniff-001",
                "customer-001",
                "2.1.0",
                1000L,
                10,
                2,
                List.of(host("AA:BB:CC:DD:EE:01", "192.168.1.100", 1, false))
        );
        heartbeatPersistenceService.persistHeartbeat(first);

        DiscoveredHostEntity existingBefore = discoveredHostRepository
                .findByDeviceIdAndMacAddress("jz-sniff-001", "AA:BB:CC:DD:EE:01")
                .orElseThrow();

        HeartbeatEvent second = buildHeartbeat(
                "jz-sniff-001",
                "customer-001",
                "2.1.0",
                1200L,
                11,
                2,
                List.of(
                        host("AA:BB:CC:DD:EE:01", "192.168.1.150", 20, true),
                        host("AA:BB:CC:DD:EE:02", "192.168.1.200", 30, false)
                )
        );
        heartbeatPersistenceService.persistHeartbeat(second);

        List<DiscoveredHostEntity> allHosts = discoveredHostRepository.findByDeviceId("jz-sniff-001");
        assertEquals(2, allHosts.size());

        DiscoveredHostEntity updatedHost = discoveredHostRepository
                .findByDeviceIdAndMacAddress("jz-sniff-001", "AA:BB:CC:DD:EE:01")
                .orElseThrow();
        assertEquals("192.168.1.150", updatedHost.getIpAddress());
        assertEquals(20, updatedHost.getVlanId());
        assertTrue(updatedHost.isDecoy());
        assertEquals(existingBefore.getFirstSeen(), updatedHost.getFirstSeen());

        DiscoveredHostEntity newHost = discoveredHostRepository
                .findByDeviceIdAndMacAddress("jz-sniff-001", "AA:BB:CC:DD:EE:02")
                .orElseThrow();
        assertEquals("192.168.1.200", newHost.getIpAddress());
        assertFalse(newHost.isDecoy());
    }

    @Test
    void persistsLatestObservationPerMacAndKeepsOtherDevicesSeparate() {
        var latest = buildHeartbeat("device-a", "customer-001", "2.1.0", 2, 1, 0,
                List.of(host("AA:BB:CC:DD:EE:01", "192.168.1.100", 1, false),
                        host("AA:BB:CC:DD:EE:01", "192.168.1.101", 2, true),
                        host("AA:BB:CC:DD:EE:02", "", 0, false)));
        heartbeatPersistenceService.persistHeartbeat(latest);
        var earlier = buildHeartbeat("device-a", "customer-001", "2.0.0", 1, 1, 0,
                List.of(host("AA:BB:CC:DD:EE:01", "192.168.1.100", 1, false)));
        earlier.setSentAt(latest.getSentAt().minusSeconds(60));
        heartbeatPersistenceService.persistHeartbeat(earlier);
        heartbeatPersistenceService.persistHeartbeat(
                buildHeartbeat("device-b", "customer-001", "2.1.0", 1, 1, 0,
                        List.of(host("AA:BB:CC:DD:EE:01", "192.168.1.102", 1, false))));

        assertEquals(2, discoveredHostRepository.count());
        var current = discoveredHostRepository.findByDeviceIdAndMacAddress("device-a", "AA:BB:CC:DD:EE:01").orElseThrow();
        assertEquals("192.168.1.101", current.getIpAddress());
        assertEquals(2, current.getVlanId());
        assertTrue(current.isDecoy());
        assertEquals("2.1.0", deviceInventoryRepository.findById("device-a").orElseThrow().getFirmwareVersion());
        assertEquals(2, topologySnapshotRepository.findByDeviceIdOrderBySnapshotTimeDesc("device-a").size());
    }

    @TestConfiguration
    static class H2Writes {
        @Primary
        @Bean
        HeartbeatWriteRepository h2HeartbeatWriteRepository(JdbcTemplate jdbc) {
            // The service integration tests use H2. Its PostgreSQL mode cannot
            // parse ON CONFLICT DO UPDATE; native SQL is covered in PostgreSQL.
            return new HeartbeatWriteRepository(jdbc) {
                @Override
                public boolean upsertInventory(HeartbeatEvent heartbeat, Instant eventTime, Instant now) {
                    var seen = eventTime.atOffset(ZoneOffset.UTC);
                    var updated = now.atOffset(ZoneOffset.UTC);
                    if (jdbc.update("""
                            UPDATE device_inventory SET customer_id=?, firmware_version=?, uptime=?,
                                last_seen=?, updated_at=?
                            WHERE device_id=? AND (last_seen IS NULL OR last_seen <= ?)
                            """, heartbeat.getCustomerId(), heartbeat.getFirmwareVersion(), heartbeat.getUptimeSec(),
                            seen, updated, heartbeat.getDeviceId(), seen) == 1) {
                        return true;
                    }
                    if (jdbc.queryForObject("SELECT count(*) FROM device_inventory WHERE device_id=?", Integer.class,
                            heartbeat.getDeviceId()) > 0) {
                        return false;
                    }
                    jdbc.update("""
                            INSERT INTO device_inventory
                                (device_id, customer_id, firmware_version, uptime, last_seen, created_at, updated_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?)
                            """, heartbeat.getDeviceId(), heartbeat.getCustomerId(), heartbeat.getFirmwareVersion(),
                            heartbeat.getUptimeSec(), seen, updated, updated);
                    return true;
                }

                @Override
                public int upsertHosts(String deviceId, String customerId, ArrayNode hosts, Instant now) {
                    var observed = now.atOffset(ZoneOffset.UTC);
                    for (var host : hosts) {
                        String mac = host.get("mac_address").asText();
                        String ip = host.get("ip_address").asText();
                        int vlan = host.get("vlan_id").asInt();
                        boolean decoy = host.get("is_decoy").asBoolean();
                        int updated = jdbc.update("""
                                UPDATE discovered_hosts SET customer_id=?, ip_address=?, vlan_id=?, is_decoy=?, last_seen=?
                                WHERE device_id=? AND mac_address=?
                                """, customerId, ip, vlan, decoy, observed, deviceId, mac);
                        if (updated == 0) {
                            jdbc.update("""
                                    INSERT INTO discovered_hosts
                                        (device_id, customer_id, mac_address, ip_address, vlan_id, is_decoy, first_seen, last_seen)
                                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                                    """, deviceId, customerId, mac, ip, vlan, decoy, observed, observed);
                        }
                    }
                    return hosts.size();
                }
            };
        }
    }

    private HeartbeatEvent buildHeartbeat(
            String deviceId,
            String customerId,
            String firmwareVersion,
            long uptimeSec,
            int totalGuards,
            int onlineDevices,
            List<HeartbeatEvent.DiscoveredHostData> hosts
    ) {
        HeartbeatEvent heartbeat = new HeartbeatEvent(deviceId, Instant.now().minusSeconds(60).truncatedTo(java.time.temporal.ChronoUnit.MICROS),
                Instant.now().truncatedTo(java.time.temporal.ChronoUnit.MICROS), totalGuards, onlineDevices, uptimeSec);
        heartbeat.setCustomerId(customerId);
        heartbeat.setFirmwareVersion(firmwareVersion);
        heartbeat.setNetworkInterfacesJson("[{\"name\":\"eth0\",\"ip\":\"192.168.1.1\",\"mac\":\"00:11:22:33:44:55\"}]");
        heartbeat.setRawTopologyJson("{\"total_guards\":" + totalGuards + ",\"online_devices\":" + onlineDevices + "}");
        heartbeat.setDevices(new ArrayList<>(hosts));
        return heartbeat;
    }

    private HeartbeatEvent.DiscoveredHostData host(String mac, String ip, int vlanId, boolean isDecoy) {
        HeartbeatEvent.DiscoveredHostData data = new HeartbeatEvent.DiscoveredHostData();
        data.setMacAddress(mac);
        data.setIpAddress(ip);
        data.setVlanId(vlanId);
        data.setDecoy(isDecoy);
        return data;
    }
}
