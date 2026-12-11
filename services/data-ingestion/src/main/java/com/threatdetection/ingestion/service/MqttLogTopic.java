package com.threatdetection.ingestion.service;

import java.util.Set;

record MqttLogTopic(String deviceId, String type) {
    private static final Set<String> V2_TYPES =
            Set.of("attack", "heartbeat", "sniffer", "threat", "bg", "audit", "policy");

    static MqttLogTopic parse(String topic) {
        if (topic == null) {
            return null;
        }
        String[] levels = topic.split("/", 5);
        if (levels.length < 3 || !"jz".equals(levels[0]) || levels[1].isBlank() || !"logs".equals(levels[2])) {
            return null;
        }
        String type = levels.length >= 4 && V2_TYPES.contains(levels[3]) ? levels[3] : null;
        return new MqttLogTopic(levels[1], type);
    }

    boolean matches(String payloadDevice, String payloadType) {
        return deviceId.equalsIgnoreCase(payloadDevice) && (type == null || type.equals(payloadType));
    }
}
