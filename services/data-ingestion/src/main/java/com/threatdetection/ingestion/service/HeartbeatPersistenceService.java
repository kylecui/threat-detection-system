package com.threatdetection.ingestion.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.threatdetection.ingestion.model.HeartbeatEvent;
import com.threatdetection.ingestion.model.TopologySnapshotEntity;
import com.threatdetection.ingestion.repository.HeartbeatWriteRepository;
import com.threatdetection.ingestion.repository.TopologySnapshotRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

@Service
public class HeartbeatPersistenceService {

    private static final Logger logger = LoggerFactory.getLogger(HeartbeatPersistenceService.class);

    private final TopologySnapshotRepository topologySnapshotRepository;
    private final HeartbeatWriteRepository heartbeatWriteRepository;
    private final DevSerialToCustomerMappingService customerMappingService;
    private final ObjectMapper objectMapper;

    public HeartbeatPersistenceService(
            TopologySnapshotRepository topologySnapshotRepository,
            HeartbeatWriteRepository heartbeatWriteRepository,
            DevSerialToCustomerMappingService customerMappingService,
            ObjectMapper objectMapper
    ) {
        this.topologySnapshotRepository = topologySnapshotRepository;
        this.heartbeatWriteRepository = heartbeatWriteRepository;
        this.customerMappingService = customerMappingService;
        this.objectMapper = objectMapper;
    }

    @Transactional
    public void persistHeartbeat(HeartbeatEvent heartbeat) {
        if (!customerMappingService.isCustomerOperational(heartbeat.getCustomerId())) {
            throw new IllegalStateException(
                    "Heartbeat rejected because the customer is inactive, suspended or unknown");
        }
        Instant receivedAt = heartbeat.getReceivedAt();
        Instant snapshotInstant = heartbeat.getSentAt();
        // The inventory row serializes writes for the same device across ingestion replicas.
        boolean current = heartbeatWriteRepository.upsertInventory(heartbeat, snapshotInstant, receivedAt);

        TopologySnapshotEntity snapshot = new TopologySnapshotEntity();
        snapshot.setDeviceId(heartbeat.getDeviceId());
        snapshot.setCustomerId(heartbeat.getCustomerId());
        snapshot.setSnapshotTime(snapshotInstant);
        snapshot.setReceivedAt(receivedAt);
        snapshot.setTotalIpsMonitored(heartbeat.getTotalGuards());
        snapshot.setActiveDecoyCount(heartbeat.getOnlineDevices());
        snapshot.setNetworkInterfaces(heartbeat.getNetworkInterfacesJson() == null ? "[]" : heartbeat.getNetworkInterfacesJson());
        snapshot.setRawTopology(heartbeat.getRawTopologyJson() == null ? "{}" : heartbeat.getRawTopologyJson());
        topologySnapshotRepository.save(snapshot);

        int hostsUpserted = 0;
        if (current && heartbeat.getDevices() != null && !heartbeat.getDevices().isEmpty()) {
            ArrayNode hosts = discoveredHosts(heartbeat);
            if (!hosts.isEmpty()) {
                hostsUpserted = heartbeatWriteRepository.upsertHosts(
                        heartbeat.getDeviceId(), heartbeat.getCustomerId(), hosts, receivedAt);
            }
        }

        logger.debug("Persisted heartbeat: deviceId={}, customerId={}, hostsUpserted={}",
                heartbeat.getDeviceId(), heartbeat.getCustomerId(), hostsUpserted);
    }

    private ArrayNode discoveredHosts(HeartbeatEvent heartbeat) {
        // PostgreSQL cannot update the same conflict key twice in one INSERT.
        // Keep the last valid observation for each MAC, as the previous loop did.
        Map<String, HeartbeatEvent.DiscoveredHostData> distinct = new LinkedHashMap<>();
        for (HeartbeatEvent.DiscoveredHostData host : heartbeat.getDevices()) {
            if (host != null && host.getMacAddress() != null && !host.getMacAddress().isBlank()
                    && host.getIpAddress() != null && !host.getIpAddress().isBlank()) {
                distinct.put(host.getMacAddress(), host);
            }
        }

        ArrayNode rows = objectMapper.createArrayNode();
        for (HeartbeatEvent.DiscoveredHostData host : distinct.values()) {
            rows.addObject()
                    .put("mac_address", host.getMacAddress())
                    .put("ip_address", host.getIpAddress())
                    .put("vlan_id", host.getVlanId())
                    .put("is_decoy", host.isDecoy());
        }
        return rows;
    }
}
