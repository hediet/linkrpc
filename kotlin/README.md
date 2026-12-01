# LinkRPC for Kotlin & Java (JVM & Android)

A full **Capability-profile** implementation of LinkRPC v1 targeting **JVM (Java 11+)** and **Android (minSdk 26+)**.

## Modules

| Module | Description |
| --- | --- |
| `linkrpc-core` | Protocol (`JsonRpcMessage`, `MethodName`, RFC 8785 `Jcs`, `EndpointUri`), schema normalization & hashing (`InterfaceSchema`, `SchemaNormalizer`, `InterfaceHash`), transports (`MessageTransport`, `InMemoryTransport`, `NdjsonTransport`, `StdioTransport`, `InitializeHandshake`), channel & `$stream::send` streaming (`JsonRpcChannel`, `ClientStreamCall`), `LinkRpcConnection` + reflection (`hubrpc.directory`, `hubrpc.schemas`, `hubrpc.defaults`, `DirectoryWalker`), and identity/capabilities (zero-dep RFC 8032 `Ed25519KeyPair`, `SignedObject`, `SignedRpcEnvelope`, `CapabilityGate`, `CapBag`, `SigningRpcChannel`). |
| `linkrpc-okhttp` | OkHttp 4.x WebSocket transport (`OkHttpWebSocketTransport`) with `hubrpc::initialize` token handshake and custom HTTP header support (e.g. `Authorization: Bearer ...` for OAuth gateway-signed sessions). Works identically on Android API 26+ and JVM. |
| `linkrpc-java` | Java-ergonomic `CompletableFuture`-based façade (`JavaLinkRpcConnection`). |
| `linkrpc-interop` | Conformance vector test suite (all 11 `conformance/vectors/*.json` files) + live Kotlin ↔ TypeScript interop tests. |

## Building & Testing

```bash
cd kotlin
./gradlew test
```

To run the live TypeScript interop tests alongside the conformance vectors, build `@hediet/linkrpc` first:

```bash
cd typescript && pnpm --filter @hediet/linkrpc build
cd ../kotlin && ./gradlew test
```

## Using in an Android APK (minSdk 26+)

Both `linkrpc-core` and `linkrpc-okhttp` compile to Java 11 bytecode and avoid JDK 15+/16+ APIs (`java.net.http`, JCA `Ed25519`), using only APIs available on Android API 26+ (`java.util.Base64`, `MessageDigest("SHA-256")`, `BigInteger`) plus `kotlinx-coroutines-core`, `kotlinx-serialization-json`, and `okhttp3`.

In your Android app's `settings.gradle.kts` (as a composite build or published Maven coordinates):

```kotlin
includeBuild("../path/to/linkrpc/kotlin")
```

And in your app module's `build.gradle.kts`:

```kotlin
dependencies {
    implementation("io.linkrpc:linkrpc-core:0.1.0-SNAPSHOT")
    implementation("io.linkrpc:linkrpc-okhttp:0.1.0-SNAPSHOT")
}
```

### Example: Gateway-signed (OAuth) vs Locally-signed WebSocket connection

```kotlin
// 1. Gateway-signed session (OAuth Bearer header; remote gateway signs calls):
val transport = OkHttpWebSocketTransport.connect(
    endpointUrl = "wss://hub.example.com/rpc",
    headers = mapOf("Authorization" to "Bearer $oauthToken"),
)
val conn = LinkRpcConnection(JsonRpcChannel(transport))
val listings = conn.listDirectory()

// 2. Locally-signed session (device holds an Ed25519KeyPair + CapBag):
val keyPair = Ed25519KeyPair.generate()
val capBag = CapBag()
val signedConn = LinkRpcConnection(
    SigningRpcChannel(JsonRpcChannel(transport), keyPair, capBag)
)
```
