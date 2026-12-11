package com.threatdetection.intelligence.client;

import com.threatdetection.intelligence.dto.TireLookupResult;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestTemplate;

/**
 * REST client for the TIRE (Threat Intelligence Reputation Engine) service.
 *
 * <p>Calls TIRE's IP lookup endpoint to enrich threat intelligence data
 * with multi-source reputation scoring.
 *
 * <p>Designed to fail gracefully — returns {@code null} on any error
 * so that the core lookup flow is never blocked by TIRE unavailability.
 */
@Component
public class TireClient {

    private static final Logger log = LoggerFactory.getLogger(TireClient.class);

    private final RestTemplate restTemplate;
    private final String tireBaseUrl;

    public TireClient(
            RestTemplate restTemplate,
            @Value("${tire.base-url:http://tire:8000}") String tireBaseUrl
    ) {
        this.restTemplate = restTemplate;
        this.tireBaseUrl = tireBaseUrl;
    }

    /**
     * Look up an IP address against TIRE's multi-source reputation engine.
     *
     * @param ip the IPv4/IPv6 address to query
     * @return TireLookupResult with score/level/verdict, or {@code null} on failure
     */
    public TireLookupResult lookupIp(String ip) {
        if (isNonPublicIpv4(ip)) {
            return null;
        }
        String url = tireBaseUrl + "/api/v1/ip/" + ip;
        try {
            ResponseEntity<TireLookupResult> response = restTemplate.getForEntity(url, TireLookupResult.class);
            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                log.debug("TIRE lookup succeeded for ip={} score={} level={}",
                        ip, response.getBody().getScore(), response.getBody().getLevel());
                return response.getBody();
            }
            log.warn("TIRE lookup returned non-success status={} for ip={}", response.getStatusCode(), ip);
            return null;
        } catch (RestClientException e) {
            log.warn("TIRE lookup failed for ip={}: {}", ip, e.getMessage());
            return null;
        } catch (Exception e) {
            log.error("Unexpected error during TIRE lookup for ip={}", ip, e);
            return null;
        }
    }

    // RFC 1918 private-use and RFC 5737 documentation addresses have no public
    // reputation to enrich. The caller still evaluates local indicators.
    static boolean isNonPublicIpv4(String ip) {
        if (ip == null || !ip.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}")) {
            return false;
        }
        String[] octets = ip.split("\\.");
        int first = Integer.parseInt(octets[0]);
        int second = Integer.parseInt(octets[1]);
        int third = Integer.parseInt(octets[2]);
        if (first > 255 || second > 255 || third > 255 || Integer.parseInt(octets[3]) > 255) {
            return false;
        }
        return first == 10 || first == 127 || (first == 172 && second >= 16 && second <= 31)
                || (first == 169 && second == 254) || (first == 192 && second == 168)
                || (first == 192 && second == 0 && third == 2)
                || (first == 198 && second == 51 && third == 100)
                || (first == 203 && second == 0 && third == 113);
    }

    /**
     * Check if the TIRE service is reachable.
     *
     * @return true if TIRE /healthz returns 200
     */
    public boolean isAvailable() {
        try {
            ResponseEntity<String> response = restTemplate.getForEntity(tireBaseUrl + "/healthz", String.class);
            return response.getStatusCode().is2xxSuccessful();
        } catch (Exception e) {
            return false;
        }
    }
}
