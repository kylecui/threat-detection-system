package com.threatdetection.stream.model;

import com.fasterxml.jackson.annotation.JsonFormat;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;

@JsonIgnoreProperties(ignoreUnknown = true)
public class StatusEvent {
    private String id;
    private String devSerial;
    private int logType;
    private int sentryCount;
    private int realHostCount;
    private long devStartTime;
    private long devEndTime;
    private String time;
    private String status;
    private String description;
    private String rawLog;
    private String heartbeatUid;
    private Instant sentAt;
    private Instant receivedAt;
    private String rawTime;
    private String schemaVersion;

    @JsonFormat(pattern = "yyyy-MM-dd'T'HH:mm:ss'Z'", timezone = "UTC")
    private Instant timestamp;

    // Constructors
    public StatusEvent() {}

    public StatusEvent(String devSerial, int logType, int sentryCount, int realHostCount,
                      long devStartTime, long devEndTime, String time, String rawLog) {
        this.devSerial = devSerial;
        this.logType = logType;
        this.sentryCount = sentryCount;
        this.realHostCount = realHostCount;
        this.devStartTime = devStartTime;
        this.devEndTime = devEndTime;
        this.time = time;
        this.rawLog = rawLog;
        this.timestamp = Instant.now();
        this.status = "HEALTHY";
        this.description = generateDescription();
        this.id = devSerial + "_" + devStartTime + "_" + devEndTime;
    }

    private String generateDescription() {
        return String.format("Device status update: %d sentries, %d real hosts",
                           sentryCount, realHostCount);
    }

    // Getters and Setters
    public String getId() { return id; }
    public void setId(String id) { this.id = id; }

    public String getDevSerial() { return devSerial; }
    public void setDevSerial(String devSerial) { this.devSerial = devSerial; }

    public int getLogType() { return logType; }
    public void setLogType(int logType) { this.logType = logType; }

    public int getSentryCount() { return sentryCount; }
    public void setSentryCount(int sentryCount) { this.sentryCount = sentryCount; }

    public int getRealHostCount() { return realHostCount; }
    public void setRealHostCount(int realHostCount) { this.realHostCount = realHostCount; }

    public long getDevStartTime() { return devStartTime; }
    public void setDevStartTime(long devStartTime) { this.devStartTime = devStartTime; }

    public long getDevEndTime() { return devEndTime; }
    public void setDevEndTime(long devEndTime) { this.devEndTime = devEndTime; }

    public String getTime() { return time; }
    public void setTime(String time) { this.time = time; }

    public String getStatus() { return status; }
    public void setStatus(String status) { this.status = status; }

    public String getDescription() { return description; }
    public void setDescription(String description) { this.description = description; }

    public String getRawLog() { return rawLog; }
    public void setRawLog(String rawLog) { this.rawLog = rawLog; }

    public String getHeartbeatUid() { return heartbeatUid; }
    public void setHeartbeatUid(String heartbeatUid) { this.heartbeatUid = heartbeatUid; }
    public Instant getSentAt() { return sentAt; }
    public void setSentAt(Instant sentAt) { this.sentAt = sentAt; }
    public Instant getReceivedAt() { return receivedAt; }
    public void setReceivedAt(Instant receivedAt) { this.receivedAt = receivedAt; }
    public String getRawTime() { return rawTime; }
    public void setRawTime(String rawTime) { this.rawTime = rawTime; }

    public Instant getTimestamp() { return timestamp; }
    public void setTimestamp(Instant timestamp) { this.timestamp = timestamp; }

    public String getSchemaVersion() { return schemaVersion; }
    public void setSchemaVersion(String schemaVersion) { this.schemaVersion = schemaVersion; }

    /**
     * 获取本地时间（便捷方法）
     * @return LocalDateTime 使用系统默认时区
     */
    public LocalDateTime getLocalDateTime() {
        return timestamp != null ? LocalDateTime.ofInstant(timestamp, ZoneId.systemDefault()) : null;
    }

    /**
     * 获取本地时间（指定时区）
     * @param zoneId 时区
     * @return LocalDateTime
     */
    public LocalDateTime getLocalDateTime(ZoneId zoneId) {
        return timestamp != null ? LocalDateTime.ofInstant(timestamp, zoneId) : null;
    }
}