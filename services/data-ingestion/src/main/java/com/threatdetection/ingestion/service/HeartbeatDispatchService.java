package com.threatdetection.ingestion.service;

import com.threatdetection.ingestion.model.HeartbeatEvent;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

@Component
@ConditionalOnProperty(name = "mqtt.enabled", havingValue = "true")
class HeartbeatDispatchService {

    private static final Logger logger = LoggerFactory.getLogger(HeartbeatDispatchService.class);

    private final V2EventParserService parser;
    private final HeartbeatPersistenceService persistence;
    private final List<ThreadPoolExecutor> workers;
    private final int maxPayloadBytes;
    private final int shutdownSeconds;
    private final long warningIntervalNanos;
    private final Counter payloadTooLarge;
    private final Counter queueFull;
    private final Counter persisted;
    private final Counter failed;
    private final AtomicLong lastOverflowLog = new AtomicLong();

    HeartbeatDispatchService(
            V2EventParserService parser,
            HeartbeatPersistenceService persistence,
            MeterRegistry registry,
            @Value("${ingestion.heartbeat.workers}") int workerCount,
            @Value("${ingestion.heartbeat.queue-per-worker}") int queuePerWorker,
            @Value("${ingestion.heartbeat.max-payload-bytes}") int maxPayloadBytes,
            @Value("${ingestion.heartbeat.shutdown-seconds}") int shutdownSeconds,
            @Value("${ingestion.mqtt.rate-window-seconds}") int warningIntervalSeconds
    ) {
        if (workerCount < 1 || queuePerWorker < 1 || maxPayloadBytes < 1 || shutdownSeconds < 1
                || warningIntervalSeconds < 1) {
            throw new IllegalArgumentException("Heartbeat worker, queue, size and timeout settings must be positive");
        }
        this.parser = parser;
        this.persistence = persistence;
        this.maxPayloadBytes = maxPayloadBytes;
        this.shutdownSeconds = shutdownSeconds;
        this.warningIntervalNanos = TimeUnit.SECONDS.toNanos(warningIntervalSeconds);
        this.payloadTooLarge = registry.counter("ingestion.heartbeat.rejected", "reason", "payload_size");
        this.queueFull = registry.counter("ingestion.heartbeat.rejected", "reason", "queue_full");
        this.persisted = registry.counter("ingestion.heartbeat.persisted");
        this.failed = registry.counter("ingestion.heartbeat.failed");

        workers = new ArrayList<>(workerCount);
        AtomicInteger threadSequence = new AtomicInteger();
        // A single worker per partition preserves enqueue order for each device.
        for (int i = 0; i < workerCount; i++) {
            workers.add(new ThreadPoolExecutor(1, 1, 0, TimeUnit.SECONDS,
                    new ArrayBlockingQueue<>(queuePerWorker),
                    task -> new Thread(task, "mqtt-heartbeat-" + threadSequence.incrementAndGet()),
                    new ThreadPoolExecutor.AbortPolicy()));
        }
        Gauge.builder("ingestion.heartbeat.queued", workers,
                        executors -> executors.stream().mapToInt(worker -> worker.getQueue().size()).sum())
                .description("Queued MQTT heartbeat messages").register(registry);
    }

    boolean allowsPayload(String serial, int size) {
        if (size <= maxPayloadBytes) {
            return true;
        }
        payloadTooLarge.increment();
        warn(serial, "payload_size");
        return false;
    }

    void submit(String serial, String topic, byte[] payload, Instant receivedAt) {
        enqueue(serial, () -> parser.parseV2Event(topic, new String(payload, StandardCharsets.UTF_8), receivedAt)
                .filter(HeartbeatEvent.class::isInstance).map(HeartbeatEvent.class::cast).ifPresent(this::persist));
    }

    void submit(HeartbeatEvent heartbeat) {
        enqueue(heartbeat.getDeviceId(), () -> persist(heartbeat));
    }

    private void enqueue(String serial, Runnable task) {
        int partition = Math.floorMod(serial.toUpperCase(Locale.ROOT).hashCode(), workers.size());
        try {
            workers.get(partition).execute(task);
        } catch (RejectedExecutionException ignored) {
            queueFull.increment();
            warn(serial, "queue_unavailable");
        }
    }

    private void warn(String serial, String reason) {
        long now = System.nanoTime();
        long previous = lastOverflowLog.get();
        if ((previous == 0 || now - previous >= warningIntervalNanos)
                && lastOverflowLog.compareAndSet(previous, now)) {
            logger.warn("MQTT heartbeat rejected: devSerial={}, reason={}", serial, reason);
        }
    }

    private void persist(HeartbeatEvent heartbeat) {
        try {
            persistence.persistHeartbeat(heartbeat);
            persisted.increment();
        } catch (RuntimeException e) {
            failed.increment();
            logger.error("Failed to persist MQTT heartbeat: deviceId={}", heartbeat.getDeviceId(), e);
        }
    }

    @PreDestroy
    void shutdown() {
        workers.forEach(ThreadPoolExecutor::shutdown);
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(shutdownSeconds);
        try {
            for (ThreadPoolExecutor worker : workers) {
                if (!worker.awaitTermination(Math.max(0, deadline - System.nanoTime()), TimeUnit.NANOSECONDS)) {
                    worker.shutdownNow();
                }
            }
        } catch (InterruptedException e) {
            workers.forEach(ThreadPoolExecutor::shutdownNow);
            Thread.currentThread().interrupt();
        }
    }
}
