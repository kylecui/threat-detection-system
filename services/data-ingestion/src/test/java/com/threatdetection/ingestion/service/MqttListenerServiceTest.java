package com.threatdetection.ingestion.service;

import com.hivemq.client.mqtt.mqtt3.message.publish.Mqtt3Publish;
import com.threatdetection.ingestion.config.MqttProperties;
import com.threatdetection.ingestion.model.AttackEvent;
import com.threatdetection.ingestion.model.HeartbeatEvent;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Optional;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class MqttListenerServiceTest {

    @Test
    void attackStillPublishesWhenHeartbeatWorkerAndQueueAreOccupied() throws InterruptedException {
        var parser = mock(V2EventParserService.class);
        var kafka = mock(KafkaProducerService.class);
        var persistence = mock(HeartbeatPersistenceService.class);
        var heartbeat = new HeartbeatEvent("device-a", Instant.now(), Instant.now(), 0, 0, 0);
        var attack = mock(AttackEvent.class);
        String heartbeatTopic = "jz/device-a/logs/heartbeat";
        String attackTopic = "jz/device-a/logs/attack";
        when(parser.parseV2Event(eq(heartbeatTopic), eq("{}"), any(Instant.class))).thenReturn(Optional.of(heartbeat));
        when(parser.parseV2Event(eq(attackTopic), eq("{}"), any(Instant.class))).thenReturn(Optional.of(attack));

        var started = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        doAnswer(invocation -> {
            started.countDown();
            release.await(5, TimeUnit.SECONDS);
            return null;
        }).when(persistence).persistHeartbeat(heartbeat);

        var meters = new SimpleMeterRegistry();
        var dispatch = new HeartbeatDispatchService(parser, persistence, meters, 1, 1, 1024, 2, 60);
        var protection = new MqttIngressProtection(meters, 10, 10, 400, 10, 60);
        Instant beforeReceive = Instant.now();
        var listener = new MqttListenerService(new MqttProperties(), parser, kafka, dispatch, protection);
        Instant beforeRelease;
        try {
            listener.receiveLog(publish(heartbeatTopic));
            assertTrue(started.await(3, TimeUnit.SECONDS));
            listener.receiveLog(publish(heartbeatTopic));
            listener.receiveLog(publish(heartbeatTopic));
            listener.receiveLog(publish(attackTopic));

            verify(kafka).sendAttackEvent(attack);
            assertEquals(1, meters.get("ingestion.heartbeat.rejected").tag("reason", "queue_full").counter().count());
            assertEquals(1, meters.get("ingestion.heartbeat.queued").gauge().value());
        } finally {
            beforeRelease = Instant.now();
            release.countDown();
            dispatch.shutdown();
        }
        assertEquals(2, meters.get("ingestion.heartbeat.persisted").counter().count());
        var accepted = org.mockito.ArgumentCaptor.forClass(Instant.class);
        verify(parser, times(2)).parseV2Event(eq(heartbeatTopic), eq("{}"), accepted.capture());
        assertTrue(accepted.getAllValues().stream().allMatch(t ->
                !t.isBefore(beforeReceive) && !t.isAfter(beforeRelease)));
    }

    @Test
    void caseVariantsShareRateQuotaAndHeartbeatCannotUseAttackBudget() {
        var meters = new SimpleMeterRegistry();
        var protection = new MqttIngressProtection(meters, 1, 2, 400, 2, 60);
        assertTrue(protection.allow("device-a", true));
        assertFalse(protection.allow("DEVICE-A", true));
        assertTrue(protection.allow("device-a", false));
        assertTrue(protection.allow("DEVICE-A", false));
        assertFalse(protection.allow("device-a", false));
        assertTrue(protection.allow("device-b", true));
        assertFalse(protection.allow("device-c", false));
        assertFalse(protection.allow("device-a", true));
        assertEquals(3, meters.get("ingestion.mqtt.rejected").tag("reason", "device_rate_limit").counter().count());
        assertEquals(1, meters.get("ingestion.mqtt.rejected").tag("reason", "device_tracking_full").counter().count());
    }

    @Test
    void instantBurstLimitIsIndependentForEachDeviceAndKeepsHeartbeatBudget() {
        var meters = new SimpleMeterRegistry();
        var protection = new MqttIngressProtection(meters, 10, 6000, 2, 10, 60);
        assertTrue(protection.allow("device-a", false));
        assertTrue(protection.allow("DEVICE-A", false));
        assertFalse(protection.allow("device-a", false));
        assertTrue(protection.allow("device-b", false));
        assertTrue(protection.allow("device-a", true));
        assertEquals(1, meters.get("ingestion.mqtt.rejected").tag("reason", "device_rate_limit").counter().count());
    }

    @Test
    void defaultsToSharedSubscriptionButAcceptsExplicitOrLegacyTopic() {
        var props = new MqttProperties();
        assertEquals("$share/ingestion-group/jz/+/logs/#", props.getSubscriptionTopic());
        props.setTopicFilter("$share/custom-group/jz/+/logs/#");
        assertEquals("$share/custom-group/jz/+/logs/#", props.getSubscriptionTopic());
        props.setTopicFilter("jz/+/logs/#");
        props.setSharedGroup("");
        assertEquals("jz/+/logs/#", props.getSubscriptionTopic());
    }

    private Mqtt3Publish publish(String topic) {
        return Mqtt3Publish.builder().topic(topic).payload("{}".getBytes(StandardCharsets.UTF_8)).build();
    }
}
