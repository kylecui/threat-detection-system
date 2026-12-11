package com.threatdetection.ingestion.service;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

@Component
@ConditionalOnProperty(name = "mqtt.enabled", havingValue = "true")
class MqttIngressProtection {

    private static final Logger logger = LoggerFactory.getLogger(MqttIngressProtection.class);

    private final int heartbeatLimit;
    private final int logLimit;
    private final int burstPerSecond;
    private final int trackedDevices;
    private final long windowNanos;
    private final Map<String, DeviceWindow> windows = new LinkedHashMap<>();
    private final Counter rateLimited;
    private final Counter trackingFull;
    private final AtomicLong lastRateLog = new AtomicLong();

    MqttIngressProtection(
            MeterRegistry registry,
            @Value("${ingestion.heartbeat.per-device-limit}") int heartbeatLimit,
            @Value("${ingestion.mqtt.per-device-limit}") int logLimit,
            @Value("${ingestion.mqtt.per-device-burst-per-second}") int burstPerSecond,
            @Value("${ingestion.mqtt.tracked-devices}") int trackedDevices,
            @Value("${ingestion.mqtt.rate-window-seconds}") int windowSeconds
    ) {
        if (heartbeatLimit < 1 || logLimit < 1 || burstPerSecond < 0 || trackedDevices < 1 || windowSeconds < 1) {
            throw new IllegalArgumentException("Invalid MQTT ingestion rate limits or tracking window");
        }
        this.heartbeatLimit = heartbeatLimit;
        this.logLimit = logLimit;
        this.burstPerSecond = burstPerSecond;
        this.trackedDevices = trackedDevices;
        this.windowNanos = TimeUnit.SECONDS.toNanos(windowSeconds);
        this.rateLimited = registry.counter("ingestion.mqtt.rejected", "reason", "device_rate_limit");
        this.trackingFull = registry.counter("ingestion.mqtt.rejected", "reason", "device_tracking_full");
    }

    boolean allow(String serial, boolean heartbeat) {
        String key = serial.toUpperCase(Locale.ROOT);
        long now = System.nanoTime();
        Rejection rejection = check(key, heartbeat);
        if (rejection == null) {
            return true;
        }

        (rejection == Rejection.DEVICE_RATE_LIMIT ? rateLimited : trackingFull).increment();
        long previous = lastRateLog.get();
        if ((previous == 0 || now - previous >= windowNanos) && lastRateLog.compareAndSet(previous, now)) {
            logger.warn("MQTT ingress rejected: devSerial={}, traffic={}, reason={}",
                    serial, heartbeat ? "heartbeat" : "log", rejection);
        }
        return false;
    }

    private synchronized Rejection check(String key, boolean heartbeat) {
        long now = System.nanoTime();
        DeviceWindow window = windows.get(key);
        if (window == null || now - window.started >= windowNanos) {
            // Insertion order follows window start time. Never evict an unexpired
            // counter just because another device arrives.
            var iterator = windows.values().iterator();
            while (iterator.hasNext() && now - iterator.next().started >= windowNanos) {
                iterator.remove();
            }
            if (windows.size() >= trackedDevices) {
                return Rejection.DEVICE_TRACKING_FULL;
            }
            window = new DeviceWindow(now);
            windows.put(key, window);
        }

        if (heartbeat) {
            if (window.heartbeats == heartbeatLimit) {
                return Rejection.DEVICE_RATE_LIMIT;
            }
            window.heartbeats++;
        } else {
            if (window.logs == logLimit) {
                return Rejection.DEVICE_RATE_LIMIT;
            }
            if (burstPerSecond > 0) {
                if (now - window.burstStarted >= TimeUnit.SECONDS.toNanos(1)) {
                    window.burstStarted = now;
                    window.burstLogs = 0;
                }
                if (window.burstLogs == burstPerSecond) {
                    return Rejection.DEVICE_RATE_LIMIT;
                }
                window.burstLogs++;
            }
            window.logs++;
        }
        return null;
    }

    private enum Rejection { DEVICE_RATE_LIMIT, DEVICE_TRACKING_FULL }

    private static class DeviceWindow {
        final long started;
        int heartbeats;
        int logs;
        long burstStarted;
        int burstLogs;

        DeviceWindow(long started) {
            this.started = started;
            this.burstStarted = started;
        }
    }
}
