package com.threatdetection.intelligence.client;

import com.threatdetection.intelligence.dto.TireLookupResult;
import org.junit.jupiter.api.Test;
import org.springframework.http.ResponseEntity;
import org.springframework.web.client.RestTemplate;

import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class TireClientTest {
    private final RestTemplate http = mock(RestTemplate.class);
    private final TireClient client = new TireClient(http, "http://tire:8000");

    @Test
    void skipsPublicReputationForPrivateAndDocumentationNetworks() {
        for (String ip : new String[]{"10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.2.15",
                "127.0.0.1", "169.254.1.2", "192.0.2.3", "198.51.100.4", "203.0.113.5"}) {
            assertNull(client.lookupIp(ip));
        }
        verifyNoInteractions(http);
    }

    @Test
    void preservesPublicReputationLookup() {
        TireLookupResult answer = new TireLookupResult();
        when(http.getForEntity("http://tire:8000/api/v1/ip/172.32.0.1", TireLookupResult.class))
                .thenReturn(ResponseEntity.ok(answer));
        assertSame(answer, client.lookupIp("172.32.0.1"));
    }
}
