package com.threatdetection.stream.service;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ThreatIntelServiceClientTest {

    @Test
    void weightLookupCachesTheConfidenceFromTheSameResponse() throws Exception {
        AtomicInteger requests = new AtomicInteger();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/api/v1/threat-intel/lookup", exchange -> {
            requests.incrementAndGet();
            byte[] result = """
                    {"intelWeight":1.5,"confidence":73}
                    """.getBytes(StandardCharsets.UTF_8);
            try (exchange) {
                exchange.sendResponseHeaders(200, result.length);
                exchange.getResponseBody().write(result);
            }
        });
        server.start();
        try {
            ThreatIntelServiceClient client =
                    new ThreatIntelServiceClient("http://127.0.0.1:" + server.getAddress().getPort());

            assertEquals(1.5, client.getIntelWeight("192.0.2.10"));
            assertEquals(73, client.getIntelScore("192.0.2.10"));
            assertEquals(1, requests.get());
        } finally {
            server.stop(0);
        }
    }
}
