package com.threatdetection.assessment.service;

import org.springframework.core.io.ClassPathResource;
import org.springframework.stereotype.Component;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

@Component
public class HostOuiCatalog {
    private final Map<String, String> vendors;

    public HostOuiCatalog() throws IOException {
        var source = new ClassPathResource("oui-prefixes.tsv");
        Map<String,String> entries = new HashMap<>();
        try (var lines = new BufferedReader(new InputStreamReader(source.getInputStream(), StandardCharsets.UTF_8))) {
            for (String row; (row = lines.readLine()) != null;) {
                if (row.isBlank() || row.startsWith("#")) continue;
                String[] entry = row.split("\t",2);
                if (entry.length == 2) entries.put(entry[0],entry[1]);
            }
        }
        vendors = Map.copyOf(entries);
    }

    public String vendor(String mac) {
        if (mac == null || !mac.matches("(?i)([0-9a-f]{2}[:-]){5}[0-9a-f]{2}")) return null;
        String prefix=mac.replace(":","").replace("-","").substring(0,6).toUpperCase(Locale.ROOT);
        return (Integer.parseInt(prefix.substring(0,2),16) & 2) == 0 ? vendors.get(prefix) : null;
    }
}
