package com.threatdetection.gateway.control;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.r2dbc.core.DatabaseClient;
import org.springframework.r2dbc.core.FetchSpec;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.server.ResponseStatusException;
import reactor.core.publisher.Flux;
import reactor.test.StepVerifier;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class BaseYamlGuardTest {
    static final ObjectMapper JSON = new ObjectMapper();
    static final BaseYamlGuard.Confirmation CUSTOMER = BaseYamlGuard.Confirmation.NONE;
    static String sample;
    static String suffix;

    @BeforeAll static void fixture() throws Exception {
        sample = Files.readString(Path.of("../../frontend/e2e/fixtures/base-beta45.yaml"));
        var id = java.util.regex.Pattern.compile("(?m)^  device_id: ['\"]?([a-zA-Z0-9]+)").matcher(sample);
        assertTrue(id.find());
        suffix=id.group(1).substring(id.group(1).length()-4);
    }

    private JsonNode context(String baseline, Object channel) {
        return JSON.valueToTree(Map.of("observed",Map.of("yaml_text",baseline),"channel",channel));
    }

    private void validate(String yaml, BaseYamlGuard.Confirmation ack) {
        BaseYamlGuard.validate(yaml,context(sample,Map.of()),JSON.createObjectNode(),JSON.createObjectNode(),"SERIAL-A",ack,"config.draft");
    }

    private void denied(String yaml, BaseYamlGuard.Confirmation ack, HttpStatus code, String reason) {
        var error=assertThrows(ResponseStatusException.class, () -> validate(yaml,ack));
        assertEquals(code,error.getStatusCode());
        assertTrue(error.getReason().contains(reason),error.getReason());
        assertFalse(error.getReason().contains("synthetic-broker-password"));
    }

    @Test void originalAndRegularEditsAreAccepted() {
        validate(sample,CUSTOMER);
        validate(sample.replace("log_level: info","log_level: warn"),CUSTOMER);
        validate(sample.replaceFirst("max_entries: [0-9]+","max_entries: 40"),CUSTOMER);
        String vlan=sample.replaceFirst("(?m)^(    dynamic:)$","    vlans:\\n    - id: 101\\n      max_entries: 42\\n$1"
                .replace("\\n","\n"));
        String edit=vlan.replace("max_entries: 42","max_entries: 43");
        BaseYamlGuard.validate(edit,context(vlan,Map.of()),JSON.createObjectNode(),JSON.createObjectNode(),"SERIAL-A",CUSTOMER,"config.validate");
    }

    @Test void customerScopeRejectsRestrictedChangesEvenWithRiskAcknowledgement() {
        var customerAck = new BaseYamlGuard.Confirmation(false, true, null);
        var superAdmin = new BaseYamlGuard.Confirmation(true, false, null);
        var superAck = new BaseYamlGuard.Confirmation(true, true, null);
        Map<String, String> candidates = Map.of(
                "arp_spoof.enabled", sample.replaceFirst("(?m)(^arp_spoof:\\R  enabled: )false", "$1true"),
                "block.max_concurrent", sample.replace("max_concurrent: 32", "max_concurrent: 33"),
                "containment.audit_enabled", sample.replace("audit_enabled: true", "audit_enabled: false"),
                "containment.audit_immutable", sample.replace("audit_immutable: true", "audit_immutable: false"));
        candidates.forEach((path, candidate) -> {
            assertNotEquals(sample, candidate);
            denied(candidate, customerAck, HttpStatus.FORBIDDEN, "config_super_admin_only: " + path);
            if (!path.equals("block.max_concurrent"))
                denied(candidate, superAdmin, HttpStatus.BAD_REQUEST, "config_risk_ack_required: " + path);
            validate(candidate, path.equals("block.max_concurrent") ? superAdmin : superAck);
        });
        for (String level : new String[]{"debug", "trace"}) {
            String candidate = sample.replace("log_level: info", "log_level: " + level);
            assertNotEquals(sample, candidate);
            denied(candidate, customerAck, HttpStatus.FORBIDDEN, "config_super_admin_only: system.log_level");
            validate(candidate, superAdmin);
            BaseYamlGuard.validate(candidate, context(candidate, Map.of()), JSON.createObjectNode(),
                    JSON.createObjectNode(), "SERIAL-A", CUSTOMER, "config.draft");
        }
        denied(sample.replaceFirst("(?ms)^block:.*?(?=^\\S)", ""), CUSTOMER, HttpStatus.FORBIDDEN, "config_super_admin_only: block");
    }

    @Test void customerCanChangeBusinessSettings() {
        String observed = sample.replace("rotate: monthly", "rotate: off");
        String candidate = observed.replace("log_level: info", "log_level: warn")
                .replace("rotate: off", "rotate: monthly")
                .replace("static_guard_yield: true", "static_guard_yield: false");
        assertNotEquals(sample, observed);
        assertNotEquals(observed, candidate);
        BaseYamlGuard.validate(candidate, context(observed, Map.of()), JSON.createObjectNode(),
                JSON.createObjectNode(), "SERIAL-A", CUSTOMER, "config.draft");
    }

    @Test void dangerousAndEmptyArraysRequireAck() {
        String changed=sample.replaceFirst("(?m)(    engine: ).+$","$1inline_drop");
        assertFalse(sample.equals(changed));
        denied(changed,CUSTOMER,HttpStatus.BAD_REQUEST,"config_risk_ack_required");
        validate(changed,new BaseYamlGuard.Confirmation(false,true,null));
        String clear=sample.replaceFirst("(?ms)^  dhcp_exceptions:\\R(?:    - .*?)(?=^\\S)","  dhcp_exceptions: []\n");
        assertFalse(sample.equals(clear));
        denied(clear,CUSTOMER,HttpStatus.BAD_REQUEST,"config_risk_ack_required");
        validate(clear,new BaseYamlGuard.Confirmation(false,true,null));
    }

    @Test void l1OnlySuperAdminCanConfirmDeviceIdSuffix() {
        String changed=sample.replaceFirst("(?m)^  keepalive_sec: [0-9]+","  keepalive_sec: 47");
        assertFalse(sample.equals(changed));
        denied(changed,new BaseYamlGuard.Confirmation(false,true,suffix),HttpStatus.FORBIDDEN,"config_l1_forbidden");
        denied(changed,new BaseYamlGuard.Confirmation(true,true,null),HttpStatus.BAD_REQUEST,"config_l1_confirmation_required");
        denied(changed,new BaseYamlGuard.Confirmation(true,true,"zzzz"),HttpStatus.BAD_REQUEST,"config_l1_confirmation_required");
        validate(changed,new BaseYamlGuard.Confirmation(true,false,suffix.toUpperCase(java.util.Locale.ROOT)));
    }

    @Test void immutableFieldsAndRedactedValuesFailClosed() {
        var ack=new BaseYamlGuard.Confirmation(true,true,suffix);
        denied(sample.replace("version: 1","version: 2"),ack,HttpStatus.BAD_REQUEST,"file_schema_unsupported");
        denied(sample.replace("synthetic-broker-password","***"),ack,HttpStatus.FORBIDDEN,"denied_config_key");
        denied(sample.replace("\"synthetic-broker-password\"","null"),ack,HttpStatus.BAD_REQUEST,"yaml_invalid");
        denied(sample.replaceFirst("(?m)^  broker: .+$","  broker: ssl://example.invalid:8883"),ack,HttpStatus.FORBIDDEN,"denied_config_key");
        denied(sample.replaceFirst("(?m)^(    stage: )\\d+","    stage: 999"),ack,HttpStatus.FORBIDDEN,"denied_config_key");
        denied(sample.replace("db_path: /var/lib/jz/jz.db","db_path: /tmp/forbidden"),ack,HttpStatus.FORBIDDEN,"denied_config_key");
        denied(sample.replaceFirst("builtin: true","builtin: false"),ack,HttpStatus.FORBIDDEN,"denied_config_key");
    }

    @Test void localPathsFromAllSourcesFreezeTheWholeArray() {
        String before = sample + "\n_jurisdiction:\n  local_only: [guards.static[0].ip]\n".replace(
                "[guards.static[0].ip]","['guards.static[0].ip']");
        String after = before.replaceFirst("(?m)^    - \\{ ip: [0-9.]+, mac: ([^,]+), vlan:", "    - { ip: 192.0.2.45, mac: $1, vlan:");
        assertFalse(before.equals(after));
        for (String source : new String[]{"observed","reported","diagnostics","read"}) {
            JsonNode conf = context(source.equals("observed") ? before : sample,
                    source.equals("read") ? Map.of("local_only_paths",java.util.List.of(java.util.List.of("guards","static","0","ip"))) : Map.of());
            JsonNode diag = source.equals("reported")
                    ? JSON.valueToTree(Map.of("jurisdiction",Map.of("reported_local_only",java.util.List.of("guards.static[0].ip"))))
                    : source.equals("diagnostics") ? JSON.valueToTree(Map.of("channel",Map.of("local_only_paths",
                            java.util.List.of(java.util.List.of("guards","static","0","interface"))))) : JSON.createObjectNode();
            String candidate=source.equals("observed") ? after : after.substring(0,after.indexOf("\n_jurisdiction:"));
            var error=assertThrows(ResponseStatusException.class,() -> BaseYamlGuard.validate(candidate,conf,diag,
                    JSON.createObjectNode(),"SERIAL-A",new BaseYamlGuard.Confirmation(true,true,suffix),"config.push"));
            assertEquals(HttpStatus.FORBIDDEN,error.getStatusCode());
            assertTrue(error.getReason().contains("jurisdiction_blocked"),error.getReason());
        }
    }

    @Test void enforcesStructuralAndSemanticBounds() {
        denied(sample+"\nvlans: []\n",CUSTOMER,HttpStatus.BAD_REQUEST,"retired_config_key");
        denied(sample.replaceFirst("(?ms)^storage:.*?(?=^\\S)",""),CUSTOMER,HttpStatus.BAD_REQUEST,"sections_lost");
        denied(sample+"#".repeat(262144),CUSTOMER,HttpStatus.BAD_REQUEST,"payload_too_large");
        denied(sample+"\n#\0",CUSTOMER,HttpStatus.BAD_REQUEST,"yaml_invalid");
        denied(sample.replaceFirst("interface: enp2s0","interface: enp5s0"),CUSTOMER,HttpStatus.BAD_REQUEST,"monitor_interface_required");
        denied(sample.replaceFirst("udp_timeout: 60","udp_timeout: 0"),CUSTOMER,HttpStatus.BAD_REQUEST,"invalid_config_value");
        denied(sample.replaceFirst("backend_id: 1,","backend_id: 31,"),CUSTOMER,HttpStatus.BAD_REQUEST,"backend_reference_not_found");
        denied(sample+"\nversion: 1\n",CUSTOMER,HttpStatus.BAD_REQUEST,"yaml_invalid");
        denied(sample+"\ndebug: &ref {domains: []}\nroute_a: *ref\n",CUSTOMER,HttpStatus.BAD_REQUEST,"yaml_alias_forbidden");
        denied(sample.replace("inline:", "inline: !!map"),CUSTOMER,HttpStatus.BAD_REQUEST,"yaml_invalid");
    }

    @Test void proAndChannelLimitUseSignedMetadata() {
        var pro=JSON.valueToTree(Map.of("license_tier","pro"));
        var rejected=assertThrows(ResponseStatusException.class, () -> BaseYamlGuard.validate(sample,context(sample,Map.of()),
                JSON.createObjectNode(),pro,"SERIAL-A",CUSTOMER,"config.push"));
        assertEquals(HttpStatus.FORBIDDEN,rejected.getStatusCode());
        var limited=assertThrows(ResponseStatusException.class, () -> BaseYamlGuard.validate(sample,context(sample,Map.of("max_file_bytes",1024)),
                JSON.createObjectNode(),JSON.createObjectNode(),"SERIAL-A",CUSTOMER,"config.draft"));
        assertEquals(HttpStatus.BAD_REQUEST,limited.getStatusCode());
        assertTrue(limited.getReason().contains("payload_too_large"));
    }

    @Test @SuppressWarnings("unchecked")
    void serviceBlocksInvalidValidateDraftAndPushBeforeJournalOrTransport() throws Exception {
        var db=mock(DatabaseClient.class);
        var query=mock(DatabaseClient.GenericExecuteSpec.class);
        FetchSpec<Map<String,Object>> result=mock(FetchSpec.class);
        var transport=mock(MqttControlTransport.class);
        var service=new DeviceControlService(db,JSON,transport,null);
        ReflectionTestUtils.setField(service,"schemaReady",true);
        when(transport.ready()).thenReturn(true);
        when(db.sql(DeviceControlService.CONFIG_CONTEXT_SQL)).thenReturn(query);
        when(query.bind(eq("customer"),eq("c"))).thenReturn(query);
        when(query.bind(eq("serial"),eq("d"))).thenReturn(query);
        when(query.fetch()).thenReturn(result);
        String edited=sample.replace("synthetic-broker-password","<redacted>");
        var snapshot=Map.of("result",Map.of("observed",Map.of("yaml_text",sample),
                "draft",Map.of("yaml_text",edited,"id",5)));
        when(result.all()).thenReturn(Flux.just(Map.of("action","config.read","body",JSON.writeValueAsString(snapshot))));
        for (String action : new String[]{"config.validate","config.draft","config.push"}) {
            Map<String,Object> params=action.equals("config.push")
                    ? Map.of("revision_id",5,"yaml_text",sample) : Map.of("yaml_text",edited);
            StepVerifier.create(service.submit("c","d",1,action,"key",params,CUSTOMER))
                    .expectErrorMatches(e -> e instanceof ResponseStatusException status &&
                            status.getStatusCode()==HttpStatus.FORBIDDEN && status.getReason().contains("denied_config_key")).verify();
        }
        verify(db,never()).sql(startsWith("INSERT"));
        verify(transport,never()).publish(any());
    }
}

