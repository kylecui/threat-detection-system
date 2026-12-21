package com.threatdetection.ingestion.service;

import com.hivemq.client.mqtt.MqttClient;
import com.hivemq.client.mqtt.datatypes.MqttQos;
import com.hivemq.client.mqtt.mqtt3.Mqtt3AsyncClient;
import com.hivemq.client.mqtt.mqtt3.message.publish.Mqtt3Publish;
import com.hivemq.client.mqtt.mqtt3.message.subscribe.suback.Mqtt3SubAckReturnCode;
import com.threatdetection.ingestion.config.MqttProperties;
import com.threatdetection.ingestion.model.AttackEvent;
import com.threatdetection.ingestion.model.AuditEvent;
import com.threatdetection.ingestion.model.BgTrafficEvent;
import com.threatdetection.ingestion.model.HeartbeatEvent;
import com.threatdetection.ingestion.model.PolicyEvent;
import com.threatdetection.ingestion.model.SnifferEvent;
import com.threatdetection.ingestion.model.ThreatDetectionEvent;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.nio.Buffer;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

@Service
@ConditionalOnProperty(name = "mqtt.enabled", havingValue = "true")
public class MqttListenerService {

    private static final Logger logger = LoggerFactory.getLogger(MqttListenerService.class);

    private final MqttProperties mqttProperties;
    private final V2EventParserService v2EventParserService;
    private final KafkaProducerService kafkaProducerService;
    private final HeartbeatDispatchService heartbeatDispatch;
    private final MqttIngressProtection ingressProtection;

    private volatile Mqtt3AsyncClient mqttClient;
    private final AtomicBoolean connected = new AtomicBoolean(false);
    private final AtomicBoolean connecting = new AtomicBoolean(false);
    private final AtomicBoolean stopping = new AtomicBoolean(false);
    private final AtomicInteger reconnectAttempts = new AtomicInteger(0);
    private static final int MAX_RECONNECT_LOG_INTERVAL = 10;

    public MqttListenerService(
            MqttProperties mqttProperties,
            V2EventParserService v2EventParserService,
            KafkaProducerService kafkaProducerService,
            HeartbeatDispatchService heartbeatDispatch,
            MqttIngressProtection ingressProtection
    ) {
        this.mqttProperties = mqttProperties;
        this.v2EventParserService = v2EventParserService;
        this.kafkaProducerService = kafkaProducerService;
        this.heartbeatDispatch = heartbeatDispatch;
        this.ingressProtection = ingressProtection;
    }

    @PostConstruct
    public void init() {
        buildClient();
        attemptConnect();
    }

    @Scheduled(fixedDelayString = "${mqtt.reconnect-delay-ms}", initialDelayString = "${mqtt.reconnect-delay-ms}")
    public void reconnectIfNeeded() {
        if (stopping.get() || connected.get() || connecting.get()) {
            return;
        }
        int attempt = reconnectAttempts.incrementAndGet();
        if (attempt % MAX_RECONNECT_LOG_INTERVAL == 1 || attempt <= 3) {
            logger.info("MQTT reconnect attempt #{}: broker={}", attempt, mqttProperties.getBrokerUrl());
        }
        attemptConnect();
    }

    private void buildClient() {
        try {
            URI brokerUri = URI.create(mqttProperties.getBrokerUrl());
            int port = brokerUri.getPort() > 0 ? brokerUri.getPort() : 1883;
            String clientId = resolveClientId(mqttProperties.getClientId());

            mqttClient = MqttClient.builder()
                    .useMqttVersion3()
                    .identifier(clientId)
                    .serverHost(brokerUri.getHost())
                    .serverPort(port)
                    .addDisconnectedListener(context -> {
                        connected.set(false);
                        connecting.set(false);
                    })
                    .buildAsync();
        } catch (Exception e) {
            logger.error("Failed to build MQTT client", e);
        }
    }

    private void attemptConnect() {
        if (stopping.get() || mqttClient == null || connected.get() || !connecting.compareAndSet(false, true)) {
            return;
        }

        try {
            logger.info("Connecting MQTT client: broker={}, clientId={}", mqttProperties.getBrokerUrl(), mqttClient.getConfig().getClientIdentifier().orElse(null));

            var connectBuilder = mqttClient.connectWith()
                    .cleanSession(mqttProperties.isCleanStart())
                    .keepAlive(mqttProperties.getKeepAliveSeconds());

            if (mqttProperties.getUsername() != null && !mqttProperties.getUsername().isBlank()) {
                byte[] password = mqttProperties.getPassword() == null
                        ? new byte[0]
                        : mqttProperties.getPassword().getBytes(StandardCharsets.UTF_8);
                connectBuilder = connectBuilder.simpleAuth()
                        .username(mqttProperties.getUsername())
                        .password(password)
                        .applySimpleAuth();
            }

            connectBuilder.send()
                    .whenComplete((connAck, connectEx) -> {
                        if (connectEx != null) {
                            connecting.set(false);
                            connected.set(false);
                            logger.error("MQTT connection failed: broker={}", mqttProperties.getBrokerUrl(), connectEx);
                            return;
                        }

                        if (stopping.get()) {
                            connecting.set(false);
                            return;
                        }
                        logger.info("MQTT connected successfully: broker={}", mqttProperties.getBrokerUrl());
                        subscribeToLogs();
                    });

        } catch (Exception e) {
            connecting.set(false);
            connected.set(false);
            logger.error("Failed to initialize MQTT listener", e);
        }
    }

    private void subscribeToLogs() {
        String topicFilter = mqttProperties.getSubscriptionTopic();
        mqttClient.subscribeWith()
                .topicFilter(topicFilter)
                .qos(toQos(mqttProperties.getQos()))
                .callback(this::receiveLog)
                .send()
                .whenComplete((subAck, subscribeEx) -> {
                    if (subscribeEx != null || subAck.getReturnCodes().contains(Mqtt3SubAckReturnCode.FAILURE)) {
                        logger.error("MQTT subscribe failed: topicFilter={}", topicFilter, subscribeEx);
                        mqttClient.disconnect().whenComplete((ignored, disconnectEx) -> connecting.set(false));
                        return;
                    }
                    connected.set(!stopping.get());
                    connecting.set(false);
                    reconnectAttempts.set(0);
                    logger.info("MQTT subscribed successfully: topicFilter={}, qos={}",
                            topicFilter, mqttProperties.getQos());
                });
    }

    void receiveLog(Mqtt3Publish publish) {
        Instant receivedAt = Instant.now();
        String topic = publish.getTopic().toString();
        MqttLogTopic logTopic = MqttLogTopic.parse(topic);
        int size = publish.getPayload().map(Buffer::remaining).orElse(0);
        if (logTopic != null && "heartbeat".equals(logTopic.type())) {
            String serial = logTopic.deviceId();
            if (ingressProtection.allow(serial, true) && heartbeatDispatch.allowsPayload(serial, size)) {
                heartbeatDispatch.submit(serial, topic, publish.getPayloadAsBytes(), receivedAt);
            }
            return;
        }
        if (logTopic != null && !ingressProtection.allow(logTopic.deviceId(), false)) {
            return;
        }

        String payload = new String(publish.getPayloadAsBytes(), StandardCharsets.UTF_8);
        v2EventParserService.parseV2Event(topic, payload, receivedAt).ifPresent(event -> {
            if (event instanceof AttackEvent attackEvent) {
                kafkaProducerService.sendAttackEvent(attackEvent);
            } else if (event instanceof HeartbeatEvent heartbeatEvent) {
                // A custom subscription may use a topic without the event type.
                String serial = heartbeatEvent.getDeviceId();
                if (ingressProtection.allow(serial, true) && heartbeatDispatch.allowsPayload(serial, size)) {
                    heartbeatDispatch.submit(heartbeatEvent);
                }
            } else if (event instanceof SnifferEvent snifferEvent) {
                kafkaProducerService.sendSnifferEvent(snifferEvent);
            } else if (event instanceof ThreatDetectionEvent threatDetectionEvent) {
                kafkaProducerService.sendThreatDetectionEvent(threatDetectionEvent);
            } else if (event instanceof PolicyEvent policyEvent) {
                kafkaProducerService.sendPolicyEvent(policyEvent);
            } else if (event instanceof BgTrafficEvent bgTrafficEvent) {
                kafkaProducerService.sendBgTrafficEvent(bgTrafficEvent);
            } else if (event instanceof AuditEvent auditEvent) {
                kafkaProducerService.sendAuditEvent(auditEvent);
            }
        });
    }

    private MqttQos toQos(int qos) {
        return switch (qos) {
            case 0 -> MqttQos.AT_MOST_ONCE;
            case 2 -> MqttQos.EXACTLY_ONCE;
            default -> MqttQos.AT_LEAST_ONCE;
        };
    }

    private String resolveClientId(String configuredClientId) {
        if (configuredClientId == null || configuredClientId.isBlank()) {
            return "data-ingestion-" + UUID.randomUUID();
        }
        return configuredClientId.replace("${random.uuid}", UUID.randomUUID().toString());
    }

    @PreDestroy
    public void shutdown() {
        stopping.set(true);
        if (mqttClient == null) {
            return;
        }

        try {
            mqttClient.disconnect()
                    .whenComplete((unused, disconnectEx) -> {
                        connected.set(false);
                        if (disconnectEx != null) {
                            logger.warn("MQTT disconnect completed with error", disconnectEx);
                            return;
                        }
                        logger.info("MQTT disconnected gracefully");
                    });
        } catch (Exception e) {
            connected.set(false);
            logger.warn("MQTT disconnect failed", e);
        }
    }

    public boolean isConnected() {
        return connected.get();
    }

    public String getBrokerUrl() {
        return mqttProperties.getBrokerUrl();
    }

    public String getTopicFilter() {
        return mqttProperties.getSubscriptionTopic();
    }
}
