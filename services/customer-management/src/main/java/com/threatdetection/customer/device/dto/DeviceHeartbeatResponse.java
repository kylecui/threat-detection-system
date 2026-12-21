package com.threatdetection.customer.device.dto;

import java.time.Instant;

public record DeviceHeartbeatResponse(
        String id,
        String devSerial,
        String protocol,
        Instant sentAt,
        Instant receivedAt,
        String rawTime,
        Integer sentryCount,
        Integer realHostCount,
        Boolean isHealthy) {}
