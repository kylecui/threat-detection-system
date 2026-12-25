package com.threatdetection.gateway.auth.controller;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.r2dbc.postgresql.codec.Json;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import java.util.HashMap;
import java.util.Map;

final class TireApiKeys {

    private static final String MASK = "••••••";
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final TypeReference<Map<String, String>> KEY_MAP = new TypeReference<>() {};

    private TireApiKeys() {}

    static Map<String, String> parseUpdates(Object value) {
        if (value == null) {
            return Map.of();
        }
        if (value instanceof String json) {
            try {
                return parse(json);
            } catch (IllegalArgumentException e) {
                throw invalidInput();
            }
        }
        if (value instanceof Map<?, ?> values) {
            Map<String, String> updates = new HashMap<>();
            values.forEach((key, entry) -> {
                if (!(key instanceof String name) || (entry != null && !(entry instanceof String))) {
                    throw invalidInput();
                }
                updates.put(name, (String) entry);
            });
            return updates;
        }
        throw invalidInput();
    }

    static Json merge(Json existing, Map<String, String> updates) {
        Map<String, String> keys = new HashMap<>(parse(existing == null ? null : existing.asString()));
        updates.forEach((key, value) -> {
            if (value == null || value.isBlank()) {
                keys.remove(key);
            } else if (!MASK.equals(value)) {
                keys.put(key, value);
            }
        });
        try {
            return Json.of(MAPPER.writeValueAsString(keys));
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("Failed to encode TIRE API keys", e);
        }
    }

    static Map<String, String> mask(String json) {
        try {
            Map<String, String> masked = new HashMap<>();
            parse(json).forEach((key, value) -> masked.put(key, value == null || value.isBlank() ? "" : MASK));
            return masked;
        } catch (IllegalArgumentException e) {
            return Map.of();
        }
    }

    private static Map<String, String> parse(String json) {
        if (json == null || json.isEmpty()) {
            return Map.of();
        }
        try {
            Map<String, String> keys = MAPPER.readValue(json, KEY_MAP);
            return keys == null ? Map.of() : keys;
        } catch (JsonProcessingException e) {
            throw new IllegalArgumentException("Invalid TIRE API key JSON");
        }
    }

    private static ResponseStatusException invalidInput() {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, "tireApiKeys must be a JSON object");
    }
}
