package com.wjx871.population.faceauth;

import com.sun.net.httpserver.HttpServer;
import java.nio.charset.StandardCharsets;

final class FixtureReadiness {
    private FixtureReadiness() {}

    static void install(HttpServer server, String token) {
        server.createContext("/internal/v1/ready", exchange -> {
            try (exchange) {
                if (!"GET".equals(exchange.getRequestMethod())
                        || !token.equals(exchange.getRequestHeaders().getFirst("X-Face-Internal-Token"))) {
                    exchange.sendResponseHeaders(401, -1);
                    return;
                }
                byte[] body = "{\"status\":\"READY\"}".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
    }
}
