package com.threatdetection.assessment.report;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;

@Component
class ReportRenderer {
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
    private final ObjectMapper json;
    private final String endpoint;
    private final String token;

    ReportRenderer(ObjectMapper json,
                   @Value("${report.renderer-url:http://tire:8000/internal/v1/security-reports}") String endpoint,
                   @Value("${REPORT_RENDER_TOKEN:}") String token) {
        this.json=json;
        this.endpoint=endpoint;
        this.token=token;
    }

    String narrative(ReportDocument document, long actor, long tenant, String customer) {
        // The provider receives only the deterministic aggregate summary. Host identifiers and evidence stay local.
        try {
            if (token.isBlank()) return null;
            var body = Map.of("locale",document.locale(),"summary",document.summary());
            var request = request("summary",body, Duration.ofSeconds(9))
                    .header("X-Auth-UserId",Long.toString(actor)).header("X-Tenant-Id",Long.toString(tenant))
                    .header("X-Customer-Id",customer).build();
            var response=http.send(request,HttpResponse.BodyHandlers.ofByteArray());
            if(response.statusCode()!=200 || response.body().length>16_000) return null;
            var summary=json.readTree(response.body()).path("narrative");
            return summary.isTextual() && !summary.asText().isBlank() ? summary.asText().strip() : null;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return null;
        } catch (IOException unavailable) {
            return null;
        }
    }

    byte[] pdf(ReportDocument document, String narrative) {
        try {
            var request=request("pdf",Map.of("document",document,"narrative",narrative==null?"":narrative),
                    Duration.ofSeconds(12)).build();
            var response=http.send(request,HttpResponse.BodyHandlers.ofByteArray());
            byte[] bytes=response.body();
            if (response.statusCode()==200 && bytes.length>=5 && bytes[0]=='%' && bytes[1]=='P' && bytes[2]=='D'
                    && bytes[3]=='F' && bytes[4]=='-') return bytes;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (IOException unavailable) {
            // HTML and the stored report are still available.
        }
        throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"PDF renderer is unavailable");
    }

    private HttpRequest.Builder request(String action, Object body, Duration timeout) throws IOException {
        return HttpRequest.newBuilder(URI.create(endpoint+"/"+action)).timeout(timeout)
                .header("Content-Type","application/json").header("X-Internal-Service-Token",token)
                .POST(HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(body)));
    }
}
