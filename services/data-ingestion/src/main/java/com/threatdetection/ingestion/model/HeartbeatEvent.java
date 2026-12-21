package com.threatdetection.ingestion.model;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

public class HeartbeatEvent {

    private String deviceId;
    private Instant sentAt;
    private Instant receivedAt;
    private String rawTime;
    private int totalGuards;
    private int onlineDevices;
    private long uptimeSec;
    private String customerId;
    private String firmwareVersion;
    private String networkInterfacesJson;
    private String rawTopologyJson;
    private List<DiscoveredHostData> devices;
    private String schemaVersion = "1.0";

    public HeartbeatEvent() {
        this.devices = new ArrayList<>();
        this.networkInterfacesJson = "[]";
    }

    public HeartbeatEvent(String deviceId, Instant sentAt, Instant receivedAt,
                          int totalGuards, int onlineDevices, long uptimeSec) {
        this();
        this.deviceId = deviceId;
        this.sentAt = sentAt;
        this.receivedAt = receivedAt;
        this.totalGuards = totalGuards;
        this.onlineDevices = onlineDevices;
        this.uptimeSec = uptimeSec;
    }

    public String getDeviceId() {
        return deviceId;
    }

    public void setDeviceId(String deviceId) {
        this.deviceId = deviceId;
    }

    public Instant getSentAt() { return sentAt; }
    public void setSentAt(Instant sentAt) { this.sentAt = sentAt; }
    public Instant getReceivedAt() { return receivedAt; }
    public void setReceivedAt(Instant receivedAt) { this.receivedAt = receivedAt; }
    public String getRawTime() { return rawTime; }
    public void setRawTime(String rawTime) { this.rawTime = rawTime; }

    public int getTotalGuards() {
        return totalGuards;
    }

    public void setTotalGuards(int totalGuards) {
        this.totalGuards = totalGuards;
    }

    public int getOnlineDevices() {
        return onlineDevices;
    }

    public void setOnlineDevices(int onlineDevices) {
        this.onlineDevices = onlineDevices;
    }

    public long getUptimeSec() {
        return uptimeSec;
    }

    public void setUptimeSec(long uptimeSec) {
        this.uptimeSec = uptimeSec;
    }

    public String getCustomerId() {
        return customerId;
    }

    public void setCustomerId(String customerId) {
        this.customerId = customerId;
    }

    public String getFirmwareVersion() {
        return firmwareVersion;
    }

    public void setFirmwareVersion(String firmwareVersion) {
        this.firmwareVersion = firmwareVersion;
    }

    public String getNetworkInterfacesJson() {
        return networkInterfacesJson;
    }

    public void setNetworkInterfacesJson(String networkInterfacesJson) {
        this.networkInterfacesJson = networkInterfacesJson;
    }

    public String getRawTopologyJson() {
        return rawTopologyJson;
    }

    public void setRawTopologyJson(String rawTopologyJson) {
        this.rawTopologyJson = rawTopologyJson;
    }

    public List<DiscoveredHostData> getDevices() {
        return devices;
    }

    public void setDevices(List<DiscoveredHostData> devices) {
        this.devices = devices;
    }

    public String getSchemaVersion() { return schemaVersion; }
    public void setSchemaVersion(String schemaVersion) { this.schemaVersion = schemaVersion; }

    public static class DiscoveredHostData {
        private String macAddress;
        private String ipAddress;
        private int vlanId;
        private boolean isDecoy;

        public DiscoveredHostData() {
        }

        public DiscoveredHostData(String macAddress, String ipAddress, int vlanId, boolean isDecoy) {
            this.macAddress = macAddress;
            this.ipAddress = ipAddress;
            this.vlanId = vlanId;
            this.isDecoy = isDecoy;
        }

        public String getMacAddress() {
            return macAddress;
        }

        public void setMacAddress(String macAddress) {
            this.macAddress = macAddress;
        }

        public String getIpAddress() {
            return ipAddress;
        }

        public void setIpAddress(String ipAddress) {
            this.ipAddress = ipAddress;
        }

        public int getVlanId() {
            return vlanId;
        }

        public void setVlanId(int vlanId) {
            this.vlanId = vlanId;
        }

        public boolean isDecoy() {
            return isDecoy;
        }

        public void setDecoy(boolean decoy) {
            isDecoy = decoy;
        }
    }
}
