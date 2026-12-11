package com.threatdetection.assessment.service;

import java.util.List;
import java.util.Map;

public final class MitreEvidence {
    private static final Map<Integer, Technique> REMOTE_SERVICES = Map.of(
            3389, new Technique("T1021.001", "TA0008", "remote-service-port"),
            445, new Technique("T1021.002", "TA0008", "remote-service-port"),
            22, new Technique("T1021.004", "TA0008", "remote-service-port"));
    private static final Technique SCANNING = new Technique("T1046", "TA0007", "service-discovery-indicators");
    private static final Technique SNIFFING = new Technique("T1040", "TA0007", "promiscuous-response");

    private MitreEvidence() {}

    public static List<Technique> forEvent(String type, Integer port) {
        if ("sniffer".equals(type)) return List.of(SNIFFING);
        if (!"attack".equals(type) && !"threat".equals(type)) return List.of();
        if (port != null && REMOTE_SERVICES.containsKey(port)) {
            return List.of(REMOTE_SERVICES.get(port));
        }
        return List.of();
    }

    public static List<Technique> forAssessment(Integer uniquePorts, Integer uniqueIps) {
        return (uniquePorts != null && uniquePorts >= 3) || (uniqueIps != null && uniqueIps >= 3)
                ? List.of(SCANNING) : List.of();
    }

    public record Technique(String id, String tactic, String evidence) {}
}
