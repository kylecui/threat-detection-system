package com.threatdetection.alert.service;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name = "sentinel.v2.enabled", havingValue = "true")
class HostNoiseGate {
    private final JdbcTemplate jdbc;

    HostNoiseGate(JdbcTemplate jdbc) {
        this.jdbc=jdbc;
    }

    boolean matches(String customer, String mac, String ip, Integer port) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT tds_host_noise_matches(?,?,?,?)", Boolean.class, customer, mac, ip, port));
    }
}
