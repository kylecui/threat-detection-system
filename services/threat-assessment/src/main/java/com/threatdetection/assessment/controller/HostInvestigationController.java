package com.threatdetection.assessment.controller;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.threatdetection.assessment.service.HostOuiCatalog;
import com.threatdetection.assessment.service.MitreEvidence;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import java.net.InetAddress;
import java.net.UnknownHostException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

@RestController
@RequestMapping("/api/v1/assessment/hosts")
public class HostInvestigationController {
    private static final String NOTES = """
            SELECT identity_kind,identity_value,asset_name,business_tag,owner_name,updated_at
            FROM host_inventory_notes WHERE customer_id=:customer
            """;
    private static final Set<String> WRITERS = Set.of("SUPER_ADMIN","TENANT_ADMIN","CUSTOMER_ADMIN");
    private final NamedParameterJdbcTemplate jdbc;
    private final ObjectMapper json;
    private final HostOuiCatalog oui;

    public HostInvestigationController(NamedParameterJdbcTemplate jdbc, ObjectMapper json, HostOuiCatalog oui) {
        this.jdbc = jdbc;
        this.json = json;
        this.oui = oui;
    }

    @GetMapping
    @Transactional(readOnly = true)
    public Map<String, Object> inventory(
            @RequestParam("customer_id") String customer, @RequestParam(name="tenant_id", required=false) Long tenant,
            @RequestParam(defaultValue="all") String filter, @RequestParam(defaultValue="") String search,
            @RequestParam(defaultValue="0") int offset, @RequestParam(defaultValue="40") int limit) {
        var args = scope(customer, tenant).addValue("filter", filter)
                .addValue("search", "%" + search.toLowerCase(Locale.ROOT).strip()
                        .replace("!", "!!").replace("%", "!%").replace("_", "!_") + "%")
                .addValue("offset", Math.max(0, Math.min(offset, 100_000))).addValue("limit", limit(limit) + 1);
        List<Map<String,Object>> rows = jdbc.queryForList("""
                WITH observed AS (
                  SELECT DISTINCT ON (upper(mac_address)) upper(mac_address) AS mac,ip_address AS ip,device_id,
                    vlan_id,COALESCE(is_decoy,false) AS is_decoy,first_seen,last_seen
                  FROM discovered_hosts WHERE customer_id=:customer
                  ORDER BY upper(mac_address),last_seen DESC,host_id DESC
                ), sniffed AS (
                  SELECT DISTINCT ON (actor_mac) actor_mac,actor_ip,dev_serial,occurred_at
                  FROM sentinel_v2_events WHERE customer_id=:customer AND event_type='sniffer'
                    AND actor_mac IS NOT NULL AND occurred_at >= now()-INTERVAL '30 days'
                  ORDER BY actor_mac,occurred_at DESC,event_id DESC
                ), observed_or_sniffed AS (
                  SELECT COALESCE(o.mac,s.actor_mac) AS mac,COALESCE(o.ip,s.actor_ip) AS ip,
                    COALESCE(o.device_id,s.dev_serial) AS device_id,o.vlan_id,o.is_decoy,
                    COALESCE(o.first_seen,s.occurred_at) AS first_seen,GREATEST(o.last_seen,s.occurred_at) AS last_seen,
                    s.actor_mac IS NOT NULL AS sniffing
                  FROM observed o FULL JOIN sniffed s ON s.actor_mac=o.mac
                ), assets AS (
                  SELECT * FROM observed_or_sniffed
                  UNION ALL
                  SELECT CASE WHEN n.identity_kind='MAC' THEN n.identity_value END,
                    CASE WHEN n.identity_kind='IP' THEN n.identity_value END,NULL,NULL,NULL,NULL,n.updated_at,false
                  FROM host_inventory_notes n WHERE n.customer_id=:customer AND NOT EXISTS (
                    SELECT FROM observed_or_sniffed o WHERE
                      (n.identity_kind='MAC' AND o.mac=n.identity_value) OR (n.identity_kind='IP' AND o.ip=n.identity_value))
                )
                SELECT a.*, note.asset_name,note.business_tag,note.owner_name,
                       COALESCE(a.first_seen >= now()-INTERVAL '24 hours' AND note.asset_name IS NULL AND a.is_decoy IS NOT TRUE,false) AS new_unknown
                FROM assets a LEFT JOIN LATERAL (
                    SELECT n.asset_name,n.business_tag,n.owner_name FROM host_inventory_notes n WHERE n.customer_id=:customer
                    AND ((n.identity_kind='MAC' AND n.identity_value=a.mac) OR (n.identity_kind='IP' AND n.identity_value=a.ip))
                    ORDER BY n.identity_kind DESC LIMIT 1
                ) note ON true
                WHERE CASE :filter
                    WHEN 'host' THEN a.is_decoy IS FALSE WHEN 'decoy' THEN a.is_decoy IS TRUE
                    WHEN 'sniffer' THEN a.sniffing WHEN 'new' THEN a.first_seen >= now()-INTERVAL '24 hours'
                        AND note.asset_name IS NULL AND a.is_decoy IS NOT TRUE
                    ELSE true END
                  AND lower(concat_ws(' ',a.mac,a.ip,note.asset_name,note.business_tag,note.owner_name)) LIKE :search ESCAPE '!'
                ORDER BY a.last_seen DESC NULLS LAST,a.mac ASC NULLS LAST,a.ip ASC NULLS LAST
                LIMIT :limit OFFSET :offset
                """, args);
        rows.forEach(row -> row.put("vendor",oui.vendor((String) row.get("mac"))));
        int take = Math.min(limit(limit), rows.size());
        return Map.of("items", rows.subList(0,take),"hasMore",rows.size()>take);
    }

    @GetMapping("/{mac}")
    @Transactional(readOnly = true)
    public Map<String,Object> entity(@PathVariable String mac, @RequestParam("customer_id") String customer,
            @RequestParam(name="tenant_id", required=false) Long tenant,
            @RequestParam(required=false) OffsetDateTime before, @RequestParam(name="before_id",required=false) String beforeId,
            @RequestParam(defaultValue="60") int limit) {
        String normalized = normalizeMac(mac);
        var args=scope(customer,tenant).addValue("mac",normalized)
                .addValue("before", before == null ? OffsetDateTime.now().plusSeconds(5) : before)
                .addValue("beforeId", beforeId == null ? "" : checkedText(beforeId, 140, false))
                .addValue("limit", limit(limit)+1);
        var identity = first(jdbc.queryForList("""
                SELECT h.ip_address AS ip, h.vlan_id, h.device_id AS dev_serial, h.is_decoy, h.last_seen
                FROM discovered_hosts h
                WHERE h.customer_id=:customer AND upper(h.mac_address)=:mac
                ORDER BY h.last_seen DESC,h.host_id DESC LIMIT 1
                """,args));
        var assessment = first(jdbc.queryForList("""
                SELECT id,attack_ip,threat_level,threat_score,assessment_time,unique_ports,unique_ips,
                    attack_count,base_score,port_risk_score,time_weight,ip_weight,port_weight,device_weight,
                    combined_segment_weight,attack_source_weight,attack_rate_weight
                FROM threat_assessments
                WHERE customer_id=:customer AND upper(attack_mac)=:mac ORDER BY assessment_time DESC,id DESC LIMIT 1
                """,args));
        if (!assessment.isEmpty()) {
            assessment.put("mitre", MitreEvidence.forAssessment(
                    (Integer) assessment.get("unique_ports"),(Integer) assessment.get("unique_ips")));
        }
        var apt = first(jdbc.queryForList("""
                SELECT attack_ip,decay_accumulated_score,inferred_attack_phase,phase_confidence,
                    total_attack_count,window_start,window_end,last_updated
                FROM apt_temporal_accumulations WHERE customer_id=:customer AND upper(attack_mac)=:mac
                ORDER BY last_updated DESC,id DESC LIMIT 1
                """,args));
        args.addValue("observedIp",identity.get("ip"));
        var rows=jdbc.queryForList("""
                SELECT e.*, tds_host_noise_matches(e.customer_id,e.actor_mac,e.actor_ip,e.target_port) AS allowlisted
                FROM (
                    (SELECT 'attack:'||id AS event_id,customer_id,dev_serial,'attack' AS event_type,
                            event_timestamp AS occurred_at,upper(attack_mac) AS actor_mac,attack_ip AS actor_ip,
                            response_ip AS target_ip,response_port AS target_port,
                            tds_event_bounded_int(COALESCE(raw_log_data#>>'{data,vlan_id}',
                                raw_log_data->>'vlan_id',raw_log_data->>'vlan'),4095) AS vlan_id,
                            CASE COALESCE(raw_log_data#>>'{data,threat_level}',raw_log_data->>'threat_level')
                                WHEN '4' THEN 'CRITICAL' WHEN '3' THEN 'HIGH' WHEN '2' THEN 'MEDIUM'
                                WHEN '1' THEN 'LOW' ELSE 'INFO' END AS severity,
                            COALESCE(raw_log_data,'{}'::jsonb) AS detail_json
                     FROM attack_events WHERE customer_id=:customer AND upper(attack_mac)=:mac
                       AND event_timestamp <= :before AND (event_timestamp,'attack:'||id)<(:before,:beforeId)
                     ORDER BY event_timestamp DESC,event_id DESC LIMIT :limit)
                    UNION ALL
                    (SELECT 'observed:'||host_id AS event_id,customer_id,device_id,'heartbeat',last_seen,
                            upper(mac_address),ip_address,NULL,NULL,vlan_id,'INFO',
                            jsonb_build_object('first_seen',first_seen,'last_seen',last_seen,'is_decoy',is_decoy)
                     FROM discovered_hosts WHERE customer_id=:customer AND upper(mac_address)=:mac
                       AND last_seen <= :before AND (last_seen,'observed:'||host_id)<(:before,:beforeId)
                     ORDER BY last_seen DESC,event_id DESC LIMIT :limit)
                    UNION ALL
                    (SELECT trim(event_id) AS event_key,customer_id,dev_serial,event_type,occurred_at,
                            actor_mac,actor_ip,target_ip,target_port,vlan_id,severity,detail_json
                     FROM sentinel_v2_events WHERE customer_id=:customer AND actor_mac=:mac
                       AND occurred_at <= :before AND (occurred_at,trim(event_id))<(:before,:beforeId)
                     ORDER BY occurred_at DESC,event_key DESC LIMIT :limit)
                    UNION ALL
                    (SELECT trim(v.event_id) AS event_key,v.customer_id,v.dev_serial,v.event_type,v.occurred_at,
                            :mac,v.actor_ip,v.target_ip,v.target_port,v.vlan_id,v.severity,v.detail_json
                     FROM sentinel_v2_events v
                     WHERE v.customer_id=:customer AND v.actor_mac IS NULL AND v.actor_ip=:observedIp
                       AND v.occurred_at <= :before AND (v.occurred_at,trim(v.event_id))<(:before,:beforeId)
                       AND (SELECT CASE WHEN count(DISTINCT upper(d.mac_address))=1 THEN min(upper(d.mac_address)) END
                            FROM discovered_hosts d WHERE d.customer_id=v.customer_id AND d.device_id=v.dev_serial
                              AND d.ip_address=v.actor_ip AND NOT COALESCE(d.is_decoy,false)
                              AND (v.vlan_id IS NULL OR d.vlan_id=v.vlan_id)
                              AND d.last_seen BETWEEN v.occurred_at-INTERVAL '30 minutes' AND v.occurred_at+INTERVAL '5 minutes')=:mac
                     ORDER BY v.occurred_at DESC,event_key DESC LIMIT :limit)
                    UNION ALL
                    (SELECT 'apt:'||id AS event_id,customer_id,NULL,'apt',last_updated,upper(attack_mac),attack_ip,
                            NULL,NULL,NULL,'INFO',jsonb_build_object('phase',inferred_attack_phase,
                                'score',decay_accumulated_score,'confidence',phase_confidence,'window_start',window_start)
                     FROM apt_temporal_accumulations WHERE customer_id=:customer AND upper(attack_mac)=:mac
                       AND last_updated <= :before AND (last_updated,'apt:'||id)<(:before,:beforeId)
                     ORDER BY last_updated DESC,event_id DESC LIMIT :limit)
                    UNION ALL
                    (SELECT 'apt-transition:'||id AS event_id,customer_id,NULL,'apt_transition',occurred_at,
                            actor_mac,NULL,NULL,NULL,NULL,'INFO',
                            detail_json || jsonb_build_object('phase',new_phase,'from_phase',prior_phase)
                     FROM host_apt_transitions WHERE customer_id=:customer AND actor_mac=:mac
                       AND occurred_at <= :before AND (occurred_at,'apt-transition:'||id)<(:before,:beforeId)
                     ORDER BY occurred_at DESC,event_id DESC LIMIT :limit)
                ) e ORDER BY e.occurred_at DESC,e.event_id DESC LIMIT :limit
                """,args);
        for (var row:rows) {
            Object detail=row.get("detail_json");
            if (detail != null) row.put("detail_json", parseJson(detail.toString()));
            row.put("mitre",MitreEvidence.forEvent((String)row.get("event_type"),(Integer)row.get("target_port")));
        }
        if (identity.isEmpty()) {
            for (var row:rows) {
                if (row.get("actor_ip")==null) continue;
                identity.put("ip",row.get("actor_ip"));
                identity.put("dev_serial",row.get("dev_serial"));
                identity.put("vlan_id",row.get("vlan_id"));
                identity.put("last_seen",row.get("occurred_at"));
                break;
            }
        }
        if (identity.isEmpty() && assessment.get("attack_ip") != null) identity.put("ip",assessment.get("attack_ip"));
        identity.put("vendor",oui.vendor(normalized));
        args.addValue("ip",identity.get("ip"));
        var note=first(jdbc.queryForList(NOTES+"""
                AND ((identity_kind='MAC' AND identity_value=:mac) OR (identity_kind='IP' AND identity_value=:ip))
                ORDER BY identity_kind DESC LIMIT 1
                """,args));
        var bg=identity.get("dev_serial")==null ? List.<Map<String,Object>>of() : jdbc.queryForList("""
                SELECT segment,protocol,samples,packets,packets_per_second, (samples>=2) AS routine
                FROM sentinel_bg_baselines WHERE customer_id=:customer AND dev_serial=:serial
                ORDER BY samples DESC,protocol,segment LIMIT 40
                """, args.addValue("serial",identity.get("dev_serial")));
        List<String> devices=jdbc.queryForList("""
                SELECT DISTINCT m.dev_serial FROM device_customer_mapping m
                WHERE m.customer_id=:customer AND m.is_active AND m.unbind_time IS NULL
                  AND upper(m.dev_serial)=upper(:serial) LIMIT 1
                """,args.addValue("serial",identity.get("dev_serial")),String.class);
        int take=Math.min(limit(limit),rows.size());
        return Map.of("mac",normalized,"customerId",customer,"identity",identity,"assessment",assessment,
                "apt",apt,"note",note,"events",rows.subList(0,take),"hasMore",rows.size()>take,
                "background",bg,"controlDevices",devices);
    }

    @GetMapping("/notes")
    @Transactional(readOnly = true)
    public Map<String,Object> assetNote(@RequestParam("customer_id") String customer,
            @RequestParam(name="tenant_id",required=false) Long tenant,
            @RequestParam(required=false) String mac,@RequestParam(required=false) String ip) {
        var args=scope(customer,tenant).addValue("mac",mac==null ? null : normalizeMac(mac))
                .addValue("ip",ip==null ? null : normalizeIp(ip));
        return first(jdbc.queryForList(NOTES+"""
                AND ((identity_kind='MAC' AND identity_value=:mac) OR (identity_kind='IP' AND identity_value=:ip))
                ORDER BY identity_kind DESC LIMIT 1
                """,args));
    }

    @PostMapping("/notes")
    @Transactional
    public Map<String,Integer> saveNotes(@RequestParam("customer_id") String customer,
            @RequestParam(name="tenant_id",required=false) Long tenant,
            @RequestHeader(name="X-Auth-Roles",defaultValue="") String roles,@RequestBody List<AssetNote> notes) {
        requireWriter(roles);
        scope(customer,tenant);
        if (notes.isEmpty() || notes.size()>500) throw bad("Provide 1 to 500 asset notes");
        List<MapSqlParameterSource> batch=new ArrayList<>(notes.size());
        for (AssetNote note:notes) {
            if (note == null || note.kind == null || note.value == null) throw bad("Asset identity is required");
            String value=switch (note.kind) {
                case "MAC" -> normalizeMac(note.value);
                case "IP" -> normalizeIp(note.value);
                default -> throw bad("Unknown asset identity type");
            };
            batch.add(new MapSqlParameterSource("customer",customer).addValue("kind",note.kind).addValue("value",value)
                    .addValue("name",checkedText(note.name,120,true)).addValue("tag",checkedText(note.tag,80,false))
                    .addValue("owner",checkedText(note.owner,120,false)));
        }
        jdbc.batchUpdate("""
                INSERT INTO host_inventory_notes(customer_id,identity_kind,identity_value,asset_name,business_tag,owner_name)
                VALUES(:customer,:kind,:value,:name,:tag,:owner)
                ON CONFLICT(customer_id,identity_kind,identity_value) DO UPDATE
                    SET asset_name=EXCLUDED.asset_name,business_tag=EXCLUDED.business_tag,
                        owner_name=EXCLUDED.owner_name,updated_at=now()
                """,batch.toArray(MapSqlParameterSource[]::new));
        return Map.of("saved",batch.size());
    }

    @PostMapping("/allowlist")
    @ResponseStatus(HttpStatus.CREATED)
    @Transactional
    public Map<String,Long> allowlist(@RequestParam("customer_id") String customer,
            @RequestParam(name="tenant_id",required=false) Long tenant,
            @RequestHeader(name="X-Auth-Roles", defaultValue="") String roles,
            @RequestHeader(name="X-Auth-Username", defaultValue="") String user,@RequestBody NoiseRule rule) {
        requireWriter(roles);
        var args=scope(customer,tenant);
        if (!Boolean.TRUE.equals(rule.confirmed)) throw bad("Explicit confirmation is required");
        String mac=rule.mac==null ? null : normalizeMac(rule.mac);
        String ip=rule.ip==null ? null : normalizeIp(rule.ip);
        if ((mac==null && ip==null && rule.port==null) || rule.port!=null && (rule.port<1 || rule.port>65535)
                || rule.minutes==null || rule.minutes<1 || rule.minutes>43200) {
            throw bad("A valid identity or port and a duration of 1 to 43200 minutes are required");
        }
        Long id=jdbc.queryForObject("""
                INSERT INTO host_noise_rules(customer_id,actor_mac,actor_ip,target_port,expires_at,created_by)
                VALUES(:customer,:mac,:ip,:port,now()+make_interval(mins=>:minutes),:user) RETURNING id
                """,args.addValue("mac",mac).addValue("ip",ip).addValue("port",rule.port)
                        .addValue("minutes",rule.minutes).addValue("user",checkedText(user,100,true)),Long.class);
        return Map.of("id",id);
    }

    private MapSqlParameterSource scope(String customer, Long tenant) {
        var args=new MapSqlParameterSource("customer",customer).addValue("tenant",tenant);
        Boolean valid=jdbc.queryForObject("""
                SELECT EXISTS (SELECT FROM customers c WHERE c.customer_id=:customer AND c.status='ACTIVE'
                  AND (CAST(:tenant AS bigint) IS NULL OR c.tenant_id=:tenant)
                  AND EXISTS (SELECT FROM tenants t WHERE t.id=c.tenant_id AND t.status='ACTIVE'))
                """,args,Boolean.class);
        if (!Boolean.TRUE.equals(valid)) throw new ResponseStatusException(HttpStatus.FORBIDDEN,"Invalid customer scope");
        return args;
    }

    private static void requireWriter(String roles) {
        if (List.of(roles.split(",")).stream().noneMatch(WRITERS::contains)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN,"Write access required");
        }
    }

    private static String normalizeMac(String raw) {
        if (raw==null || !raw.strip().matches("(?i)([0-9a-f]{2}[:-]){5}[0-9a-f]{2}")) {
            throw bad("Invalid MAC address");
        }
        return raw.strip().replace('-',':').toUpperCase(Locale.ROOT);
    }

    private static String normalizeIp(String raw) {
        String ip=raw.strip();
        if (ip.contains(":") && ip.matches("[0-9A-Fa-f:.]+")) {
            try {
                InetAddress.getByName(ip);
                return ip.toLowerCase(Locale.ROOT);
            } catch (UnknownHostException ignored) {
                throw bad("Invalid IPv6 address");
            }
        }
        if (ip.matches("(0|[1-9][0-9]{0,2})(\\.(0|[1-9][0-9]{0,2})){3}")) {
            for (String item:ip.split("\\.")) if (Integer.parseInt(item)>255) throw bad("Invalid IPv4 address");
            return ip;
        }
        throw bad("Invalid IP address");
    }

    private static String checkedText(String value,int max,boolean required) {
        String text=value==null ? "" : value.strip();
        if (text.length()>max || required && text.isEmpty() || text.indexOf('\0')>=0) throw bad("Invalid text field");
        return text;
    }

    private static Map<String,Object> first(List<Map<String,Object>> rows) {
        return rows.isEmpty() ? new LinkedHashMap<>() : new LinkedHashMap<>(rows.get(0));
    }

    private Object parseJson(String raw) {
        try {
            return json.readTree(raw);
        } catch (JsonProcessingException ex) {
            throw new IllegalStateException("Invalid persisted event details",ex);
        }
    }

    private static int limit(int requested) { return Math.max(1,Math.min(100,requested)); }
    private static ResponseStatusException bad(String message) { return new ResponseStatusException(HttpStatus.BAD_REQUEST,message); }

    public record AssetNote(String kind,String value,String name,String tag,String owner) {}
    public record NoiseRule(String mac,String ip,Integer port,Integer minutes,Boolean confirmed) {}
}
