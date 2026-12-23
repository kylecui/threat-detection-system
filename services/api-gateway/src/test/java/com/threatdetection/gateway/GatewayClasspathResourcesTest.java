package com.threatdetection.gateway;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.boot.env.YamlPropertySourceLoader;
import org.springframework.core.io.ClassPathResource;

import java.io.IOException;

import static org.assertj.core.api.Assertions.assertThat;

class GatewayClasspathResourcesTest {

    private final YamlPropertySourceLoader loader = new YamlPropertySourceLoader();

    @Test
    void applicationYamlProvidesR2dbcUrl() throws IOException {
        var resource = new ClassPathResource("application.yml");

        assertThat(loader.load("application", resource)).anySatisfy(properties ->
                assertThat(properties.getProperty("spring.r2dbc.url")).asString().startsWith("r2dbc:postgresql://"));
    }

    @Test
    void dockerYamlProvidesRedisHost() throws IOException {
        var resource = new ClassPathResource("application-docker.yml");

        assertThat(loader.load("application-docker", resource)).anySatisfy(properties ->
                assertThat(properties.getProperty("spring.data.redis.host")).isEqualTo("redis"));
    }

    @Test
    void baseYamlSchemaIsReadableFromClasspathRoot() throws IOException {
        var resource = new ClassPathResource("/baseYamlSchema.json");

        try (var input = resource.getInputStream()) {
            var schema = new ObjectMapper().readTree(input);
            assertThat(schema.path("fields").isArray()).isTrue();
            assertThat(schema.path("fields").size()).isPositive();
        }
    }
}
