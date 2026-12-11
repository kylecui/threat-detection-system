package com.threatdetection.alert.service;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeParseException;
import java.util.HexFormat;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

@Service
@ConditionalOnProperty(name = "sentinel.v2.enabled", havingValue = "true")
public class SentinelEventConsumer {
    private static final Logger log = LoggerFactory.getLogger(SentinelEventConsumer.class);
    private static final Map<String, String> TYPES = Map.of(
            "sniffer-events", "sniffer", "threat-detection-events", "threat",
            "policy-events", "policy", "bg-traffic-events", "bg", "audit-events", "audit");
    private static final Set<String> PROTOCOLS = Set.of("arp","dhcp","mdns","ssdp","lldp","stp","cdp","igmp");
    private final ObjectMapper json;
    private final NamedParameterJdbcTemplate jdbc;
    private final int snifferThreshold;

    public SentinelEventConsumer(ObjectMapper json, NamedParameterJdbcTemplate jdbc,
                                 @Value("${sentinel.v2.sniffer-min-responses:3}") int snifferThreshold) {
        this.json = json;
        this.jdbc = jdbc;
        this.snifferThreshold = Math.max(1, snifferThreshold);
    }

    @KafkaListener(topics = {"sniffer-events","threat-detection-events","policy-events","bg-traffic-events","audit-events"},
            groupId = "${sentinel.v2.group:sentinel-host-investigation-v1}", containerFactory = "sentinelEventListenerFactory")
    @Transactional
    public void consume(ConsumerRecord<String, String> record) {
        Event event;
        try {
            event = decode(record.topic(), record.key(), record.value());
        } catch (IllegalArgumentException | JsonProcessingException | DateTimeParseException malformed) {
            log.warn("Unusable V2 record topic={} partition={} offset={}", record.topic(), record.partition(), record.offset());
            return;
        }
        String mac = event.mac;
        var args = new MapSqlParameterSource().addValue("customer", event.customer).addValue("serial", event.serial)
                .addValue("kind", event.kind).addValue("time", event.time).addValue("ip", event.ip)
                .addValue("target", event.target).addValue("port", event.port).addValue("vlan", event.vlan)
                .addValue("severity", event.severity).addValue("raw", event.raw.toString()).addValue("id", event.id);
        if (mac == null && event.ip != null) {
            mac = jdbc.queryForObject("""
                    SELECT CASE WHEN count(DISTINCT upper(mac_address))=1 THEN min(upper(mac_address)) END
                    FROM discovered_hosts
                    WHERE customer_id=:customer AND device_id=:serial AND ip_address=:ip
                      AND (CAST(:vlan AS integer) IS NULL OR vlan_id=:vlan) AND NOT COALESCE(is_decoy,false)
                      AND last_seen BETWEEN CAST(:time AS timestamptz) - INTERVAL '30 minutes' AND CAST(:time AS timestamptz) + INTERVAL '5 minutes'
                    """, args, String.class);
        }
        args.addValue("mac", mac);
        int inserted = jdbc.update("""
                INSERT INTO sentinel_v2_events(event_id,customer_id,dev_serial,event_type,occurred_at,actor_mac,
                    actor_ip,target_ip,target_port,vlan_id,severity,detail_json)
                VALUES (:id,:customer,:serial,:kind,:time,:mac,:ip,:target,:port,:vlan,:severity,CAST(:raw AS jsonb))
                ON CONFLICT (event_id) DO NOTHING
                """, args);
        if (inserted == 0 || "unknown".equalsIgnoreCase(event.customer)) {
            return;
        }
        if (event.kind.equals("bg")) {
            updateBaseline(event, args);
        }
        if (event.severity.equals("HIGH") || event.severity.equals("CRITICAL")) {
            createAlert(event, args);
        }
    }

    Event decode(String topic, String key, String value) throws JsonProcessingException {
        String kind = TYPES.get(topic);
        if (kind == null || value == null) throw new IllegalArgumentException("Unknown event topic");
        JsonNode message = json.readTree(value);
        if (message == null || !message.isObject()) throw new IllegalArgumentException("Invalid Kafka value");
        String serial = bounded(message, "deviceId", 64);
        String customer = bounded(message, "customerId", 100);
        String rawText = bounded(message, "rawPayload", 1_048_576);
        if (serial == null || customer == null || rawText == null || !serial.equals(key)) {
            throw new IllegalArgumentException("Invalid ingest context");
        }
        JsonNode raw = json.readTree(rawText);
        if (raw == null || !raw.isObject()) throw new IllegalArgumentException("Invalid raw envelope");
        JsonNode data = raw.path("data");
        if (!data.isObject() || raw.path("v").asInt() != 2 || !kind.equals(raw.path("type").asText())
                || !serial.equals(raw.path("device_id").asText())) {
            throw new IllegalArgumentException("Invalid device envelope");
        }
        OffsetDateTime time = OffsetDateTime.parse(raw.path("ts").asText()).withOffsetSameInstant(ZoneOffset.UTC);
        String mac = normalizeMac(bounded(data, kind.equals("sniffer") ? "suspect_mac" : "src_mac", 17));
        String ip = bounded(data, kind.equals("sniffer") ? "suspect_ip" : "src_ip", 45);
        String target = bounded(data, kind.equals("sniffer") ? "probe_ip" : "dst_ip", 45);
        Integer port = numeric(data.path("dst_port"), 65535);
        Integer vlan = numeric(data.path("vlan_id"), 4095);
        String severity = switch (kind) {
            case "sniffer" -> data.path("response_count").asInt(0) >= snifferThreshold && mac != null ? "HIGH" : "MEDIUM";
            case "threat" -> switch (data.path("threat_level").asInt(0)) {
                case 4 -> "CRITICAL";
                case 3 -> "HIGH";
                case 2 -> "MEDIUM";
                case 1 -> "LOW";
                default -> "INFO";
            };
            default -> "INFO";
        };
        return new Event(digest(customer + "\n" + rawText), customer, serial, kind, time, mac, ip, target,
                port, vlan, severity, raw, data);
    }

    private void updateBaseline(Event event, MapSqlParameterSource args) {
        String segment = bounded(event.data, "subnet", 64);
        if (segment == null || !segment.matches("[0-9A-Fa-f:.]+/[0-9]{1,3}")) {
            segment = event.vlan == null ? "unreported" : "vlan:" + event.vlan;
        }
        long duration;
        try {
            duration = Duration.between(OffsetDateTime.parse(event.data.path("period_start").asText()),
                    OffsetDateTime.parse(event.data.path("period_end").asText())).getSeconds();
        } catch (DateTimeParseException invalidPeriod) {
            return;
        }
        if (duration < 1 || duration > 86400) return;
        args.addValue("segment", segment).addValue("day", event.time.toLocalDate()).addValue("duration", duration);
        for (String protocol : PROTOCOLS) {
            JsonNode stat = event.data.path("protocols").path(protocol);
            if (!stat.isObject()) continue;
            long packets = stat.path("count").asLong(-1);
            long bytes = stat.path("bytes").asLong(-1);
            if (packets < 0 || bytes < 0 || packets > 10_000_000_000L || bytes > 1_000_000_000_000_000L) continue;
            args.addValue("protocol", protocol).addValue("packets", packets).addValue("bytes", bytes);
            jdbc.update("""
                    INSERT INTO sentinel_bg_daily_stats(customer_id,dev_serial,segment,day_utc,protocol,samples,packets,captured_bytes,duration_seconds)
                    VALUES (:customer,:serial,:segment,:day,:protocol,1,:packets,:bytes,:duration)
                    ON CONFLICT (customer_id,dev_serial,segment,day_utc,protocol) DO UPDATE
                    SET samples=sentinel_bg_daily_stats.samples+1, packets=sentinel_bg_daily_stats.packets+EXCLUDED.packets,
                        captured_bytes=sentinel_bg_daily_stats.captured_bytes+EXCLUDED.captured_bytes,
                        duration_seconds=sentinel_bg_daily_stats.duration_seconds+EXCLUDED.duration_seconds
                    """, args);
        }
    }

    private void createAlert(Event event, MapSqlParameterSource args) {
        args.addValue("title", event.kind.equals("sniffer") ? "新哨兵检测到混杂模式响应" : "新哨兵端侧高危检测")
                .addValue("technique", event.kind.equals("sniffer") ? "T1040" :
                        event.port != null && event.port == 3389 ? "T1021.001" : null);
        jdbc.update("""
                INSERT INTO alerts(title,description,status,severity,source,event_type,attack_mac,metadata)
                SELECT :title,:title,'NEW',:severity,'sentinel-v2',upper(:kind),:mac,
                    CAST(jsonb_build_object('customerId', CAST(:customer AS text),'eventId',CAST(:id AS text),
                        'deviceId',CAST(:serial AS text),'attackIp',CAST(:ip AS text),'attackMac',CAST(:mac AS text),
                        'mitreTechnique',CAST(:technique AS text),'occurredAt',CAST(:time AS timestamptz)) AS text)
                WHERE EXISTS (SELECT 1 FROM customers c JOIN tenants t ON t.id=c.tenant_id
                              WHERE c.customer_id=:customer AND c.status='ACTIVE' AND t.status='ACTIVE')
                  AND NOT tds_host_noise_matches(:customer,:mac,:ip,:port)
                """, args);
    }

    private static String bounded(JsonNode node, String name, int size) {
        String value = node.path(name).isTextual() ? node.path(name).textValue().trim() : "";
        return value.isEmpty() || value.length() > size || value.indexOf('\0') >= 0 ? null : value;
    }

    private static Integer numeric(JsonNode node, int maximum) {
        int value = node.asInt(-1);
        return value < 0 || value > maximum ? null : value;
    }

    private static String normalizeMac(String mac) {
        if (mac == null || !mac.matches("(?i)([a-f0-9]{2}[:-]){5}[a-f0-9]{2}")) return null;
        return mac.replace('-', ':').toUpperCase(Locale.ROOT);
    }

    private static String digest(String material) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(material.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    record Event(String id, String customer, String serial, String kind, OffsetDateTime time, String mac, String ip,
                 String target, Integer port, Integer vlan, String severity, JsonNode raw, JsonNode data) {}
}
