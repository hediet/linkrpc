package io.linkrpc.java;

import io.linkrpc.connection.InterfaceDefinition;
import io.linkrpc.identity.Ed25519KeyPair;
import io.linkrpc.protocol.JsonRpc;
import io.linkrpc.schema.InterfaceSchema;
import io.linkrpc.schema.MethodSchema;
import io.linkrpc.transport.InMemoryTransport;
import kotlin.Pair;
import kotlinx.serialization.json.JsonElement;
import kotlinx.serialization.json.JsonObject;
import org.junit.jupiter.api.Test;

import java.util.Collections;
import java.util.concurrent.CompletableFuture;

import static org.junit.jupiter.api.Assertions.*;

class JavaFacadeTest {

    @Test
    void javaCallerCanCallAndReflectOverInMemoryTransport() throws Exception {
        Pair<InMemoryTransport, InMemoryTransport> pair = InMemoryTransport.createPair();
        try (JavaLinkRpcConnection server = JavaLinkRpcConnection.fromTransport(pair.getFirst());
             JavaLinkRpcConnection client = JavaLinkRpcConnection.fromTransport(pair.getSecond())) {

            InterfaceSchema schema = new InterfaceSchema(
                "com.example.greeter",
                null,
                "Greeter service",
                null,
                null,
                Collections.singletonMap("hello", new MethodSchema(
                    JsonRpc.getLinkRpcJson().parseToJsonElement("{\"type\":\"object\",\"properties\":{\"name\":{\"type\":\"string\"}},\"required\":[\"name\"]}"),
                    JsonRpc.getLinkRpcJson().parseToJsonElement("{\"type\":\"object\",\"properties\":{\"greeting\":{\"type\":\"string\"}},\"required\":[\"greeting\"]}")
                ))
            );
            InterfaceDefinition def = new InterfaceDefinition(schema);

            server.enableReflection();
            server.register(def, (member, params) -> {
                String name = params.get("name").toString().replace("\"", "");
                JsonElement resp = JsonRpc.getLinkRpcJson().parseToJsonElement("{\"greeting\":\"Hello, " + name + "!\"}");
                return CompletableFuture.completedFuture(resp);
            });

            JsonObject req = (JsonObject) JsonRpc.getLinkRpcJson().parseToJsonElement("{\"name\":\"Java\"}");
            JsonElement res = client.callAsync("com.example.greeter", "hello", req).get();
            assertEquals("{\"greeting\":\"Hello, Java!\"}", res.toString());

            assertTrue(client.listDirectoryAsync().get().stream()
                .anyMatch(item -> "com.example.greeter".equals(item.getInterfaceId())));
        }
    }

    @Test
    void javaCallerCanCreateSigningConnection() {
        Pair<InMemoryTransport, InMemoryTransport> pair = InMemoryTransport.createPair();
        Ed25519KeyPair kp = Ed25519KeyPair.generate();
        try (JavaLinkRpcConnection conn = JavaLinkRpcConnection.fromTransportWithSigning(pair.getFirst(), kp)) {
            assertNotNull(conn.getKotlinConnection());
            assertTrue(kp.getPrincipalId().toString().startsWith("id:key:"));
        } finally {
            pair.getSecond().close();
        }
    }
}
