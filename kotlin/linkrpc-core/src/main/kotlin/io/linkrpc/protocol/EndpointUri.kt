@file:JvmName("EndpointUris")

package io.linkrpc.protocol

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

private const val TOKEN_PARAM = "token"
private const val COMMAND_PARAM = "command"
private const val ARGV_PARAM = "argv"
private const val PROVISION_SLOT_PARAM = "provisionSlot"
private const val ENV_PARAM = "env"
private const val CWD_PARAM = "cwd"
private const val REDACTED = "***"

/**
 * A command to spawn, either verbatim or as pre-split argv (spec ch. 02 §5.1).
 */
sealed class EndpointCommand {
    data class Command(val command: String) : EndpointCommand()
    data class Argv(val argv: List<String>) : EndpointCommand()
}

/**
 * A resolved `LINKRPC_ENDPOINT` URI (spec ch. 02 §5).
 */
sealed class ResolvedEndpoint {
    data class Socket(
        val path: String,
        val token: String? = null,
    ) : ResolvedEndpoint()

    data class Ws(
        val url: String,
        val token: String? = null,
    ) : ResolvedEndpoint()

    data class CmdStdio(
        val command: EndpointCommand,
        val env: Map<String, String>? = null,
        val cwd: String? = null,
    ) : ResolvedEndpoint()

    data class CmdEnv(
        val command: EndpointCommand,
        val provisionSlot: String? = null,
        val env: Map<String, String>? = null,
        val cwd: String? = null,
    ) : ResolvedEndpoint()
}

class EndpointError(message: String) : IllegalArgumentException(message)

/**
 * Parses a `LINKRPC_ENDPOINT` URI into a [ResolvedEndpoint], matching the TypeScript/Rust
 * conformance vectors in `conformance/vectors/endpoint.json`.
 */
fun parseEndpointUri(uri: String): ResolvedEndpoint {
    val trimmed = uri.trim()
    if (trimmed.isEmpty()) {
        throw EndpointError("endpoint URI is empty")
    }

    val schemeMatch = SCHEME_REGEX.matchEntire(trimmed)
    if (schemeMatch == null) {
        return ResolvedEndpoint.Socket(path = trimmed, token = null)
    }

    val scheme = schemeMatch.groupValues[1].lowercase()
    return when (scheme) {
        "ws", "wss" -> parseWsEndpoint(trimmed, scheme)
        "unix" -> parseUnixEndpoint(trimmed)
        "npipe" -> parseNpipeEndpoint(trimmed)
        "cmd-stdio" -> parseCmdStdioEndpoint(trimmed)
        "cmd" -> parseCmdEnvEndpoint(trimmed)
        else -> {
            if (scheme.length == 1 && trimmed.length >= 2 && trimmed[1] == ':' &&
                (trimmed.length == 2 || trimmed[2] == '\\' || trimmed[2] == '/')
            ) {
                return ResolvedEndpoint.Socket(path = trimmed, token = null)
            }
            throw EndpointError(
                "unsupported endpoint scheme '$scheme:' (expected unix:, npipe:, ws:, wss:, cmd:, or cmd-stdio:)"
            )
        }
    }
}

/**
 * Formats a [ResolvedEndpoint] back into a URI. Redacts tokens as `***` unless [revealToken] is true.
 */
@JvmOverloads
fun formatEndpointUri(spec: ResolvedEndpoint, revealToken: Boolean = false): String = when (spec) {
    is ResolvedEndpoint.Socket -> {
        val pairs = buildList {
            if (spec.token != null) {
                add(TOKEN_PARAM to if (revealToken) spec.token else REDACTED)
            }
        }
        val query = encodeQuery(pairs)
        val suffix = if (query.isEmpty()) "" else "?$query"
        if (isWindowsPipePath(spec.path)) {
            val host = spec.path[2]
            val tail = spec.path.substring(3).replace('\\', '/')
            "npipe://$host$tail$suffix"
        } else {
            "unix:${spec.path}$suffix"
        }
    }
    is ResolvedEndpoint.Ws -> {
        val normalized = normalizeWsUrl(spec.url)
        if (spec.token == null) {
            normalized
        } else {
            val value = if (revealToken) spec.token else REDACTED
            val qIdx = normalized.indexOf('?')
            val base = if (qIdx >= 0) normalized.substring(0, qIdx) else normalized
            val existing = if (qIdx >= 0) parseQueryPairs(normalized.substring(qIdx + 1)) else emptyList()
            val all = existing + (TOKEN_PARAM to value)
            "$base?${encodeQuery(all)}"
        }
    }
    is ResolvedEndpoint.CmdStdio -> {
        val pairs = buildList {
            addAll(commandPairs(spec.command))
            appendEnvPairs(this, spec.env)
            if (spec.cwd != null) add(CWD_PARAM to spec.cwd)
        }
        "cmd-stdio:?${encodeQuery(pairs)}"
    }
    is ResolvedEndpoint.CmdEnv -> {
        val pairs = buildList {
            addAll(commandPairs(spec.command))
            if (spec.provisionSlot != null) add(PROVISION_SLOT_PARAM to spec.provisionSlot)
            appendEnvPairs(this, spec.env)
            if (spec.cwd != null) add(CWD_PARAM to spec.cwd)
        }
        "cmd:?${encodeQuery(pairs)}"
    }
}

/**
 * Returns true for endpoints that connect to existing infrastructure (socket or WebSocket).
 */
fun isHubEndpoint(spec: ResolvedEndpoint): Boolean =
    spec is ResolvedEndpoint.Socket || spec is ResolvedEndpoint.Ws

private val SCHEME_REGEX = Regex("^([A-Za-z][A-Za-z0-9+.-]*):(.*)$", RegexOption.DOT_MATCHES_ALL)

private fun parseWsEndpoint(trimmed: String, scheme: String): ResolvedEndpoint.Ws {
    val parsed = try {
        URI(trimmed)
    } catch (_: Exception) {
        return ResolvedEndpoint.Ws(url = trimmed, token = null)
    }
    val rawQuery = parsed.rawQuery
    val pairs = if (rawQuery != null) parseQueryPairs(rawQuery) else emptyList()
    val token = pairs.firstOrNull { it.first == TOKEN_PARAM }?.second
    val remaining = pairs.filter { it.first != TOKEN_PARAM }

    val host = parsed.host?.lowercase() ?: parsed.rawAuthority?.lowercase()
    val port = if (parsed.port != -1 &&
        !((scheme == "ws" && parsed.port == 80) || (scheme == "wss" && parsed.port == 443))
    ) {
        ":${parsed.port}"
    } else {
        ""
    }
    val userInfo = parsed.rawUserInfo?.let { "$it@" } ?: ""
    val authority = if (host != null) "$userInfo$host$port" else (parsed.rawAuthority ?: "")
    val path = parsed.rawPath.let { if (it.isNullOrEmpty()) "/" else it }
    val querySuffix = if (remaining.isEmpty()) "" else "?${encodeQuery(remaining)}"
    val fragment = parsed.rawFragment?.let { "#$it" } ?: ""
    val cleanUrl = "$scheme://$authority$path$querySuffix$fragment"
    return ResolvedEndpoint.Ws(url = cleanUrl, token = token)
}

private fun normalizeWsUrl(url: String): String {
    val parsed = try {
        URI(url)
    } catch (_: Exception) {
        return url
    }
    val scheme = parsed.scheme?.lowercase() ?: return url
    val host = parsed.host?.lowercase() ?: parsed.rawAuthority?.lowercase() ?: return url
    val port = if (parsed.port != -1 &&
        !((scheme == "ws" && parsed.port == 80) || (scheme == "wss" && parsed.port == 443))
    ) {
        ":${parsed.port}"
    } else {
        ""
    }
    val userInfo = parsed.rawUserInfo?.let { "$it@" } ?: ""
    val path = parsed.rawPath.let { if (it.isNullOrEmpty()) "/" else it }
    val query = parsed.rawQuery?.let { if (it.isEmpty()) "" else "?$it" } ?: ""
    val fragment = parsed.rawFragment?.let { "#$it" } ?: ""
    return "$scheme://$userInfo$host$port$path$query$fragment"
}

private fun parseUnixEndpoint(trimmed: String): ResolvedEndpoint.Socket {
    val afterScheme = trimmed.substring(trimmed.indexOf(':') + 1)
    val qIdx = afterScheme.indexOf('?')
    val rawPath = if (qIdx >= 0) afterScheme.substring(0, qIdx) else afterScheme
    val rawQuery = if (qIdx >= 0) afterScheme.substring(qIdx + 1) else null
    val pairs = if (rawQuery != null) parseQueryPairs(rawQuery) else emptyList()
    val token = pairs.firstOrNull { it.first == TOKEN_PARAM }?.second
    val path = percentDecode(rawPath)
    return ResolvedEndpoint.Socket(path = path, token = token)
}

private fun parseNpipeEndpoint(trimmed: String): ResolvedEndpoint.Socket {
    val afterScheme = trimmed.substring(trimmed.indexOf(':') + 1)
    val qIdx = afterScheme.indexOf('?')
    val pathPart = if (qIdx >= 0) afterScheme.substring(0, qIdx) else afterScheme
    val rawQuery = if (qIdx >= 0) afterScheme.substring(qIdx + 1) else null
    val pairs = if (rawQuery != null) parseQueryPairs(rawQuery) else emptyList()
    val token = pairs.firstOrNull { it.first == TOKEN_PARAM }?.second

    val withoutSlashes = if (pathPart.startsWith("//")) pathPart.substring(2) else pathPart
    val slashIdx = withoutSlashes.indexOf('/')
    val host: String
    val rawTail: String
    if (slashIdx >= 0) {
        host = withoutSlashes.substring(0, slashIdx).ifEmpty { "." }
        rawTail = withoutSlashes.substring(slashIdx)
    } else {
        host = withoutSlashes.ifEmpty { "." }
        rawTail = ""
    }
    val tail = percentDecode(rawTail).replace('/', '\\')
    return ResolvedEndpoint.Socket(path = "\\\\$host$tail", token = token)
}

private fun parseCmdStdioEndpoint(trimmed: String): ResolvedEndpoint.CmdStdio {
    val pairs = extractQueryPairs(trimmed)
    val env = parseEnv(pairs)
    val command = parseCommand("cmd-stdio:", pairs)
    val cwd = pairs.firstOrNull { it.first == CWD_PARAM }?.second
    return ResolvedEndpoint.CmdStdio(command = command, env = env, cwd = cwd)
}

private fun parseCmdEnvEndpoint(trimmed: String): ResolvedEndpoint.CmdEnv {
    val pairs = extractQueryPairs(trimmed)
    val command = parseCommand("cmd:", pairs)
    val provisionSlot = pairs.firstOrNull { it.first == PROVISION_SLOT_PARAM }?.second
    val env = parseEnv(pairs)
    val cwd = pairs.firstOrNull { it.first == CWD_PARAM }?.second
    return ResolvedEndpoint.CmdEnv(
        command = command,
        provisionSlot = provisionSlot,
        env = env,
        cwd = cwd,
    )
}

private fun extractQueryPairs(uri: String): List<Pair<String, String>> {
    val qIdx = uri.indexOf('?')
    if (qIdx < 0) return emptyList()
    return parseQueryPairs(uri.substring(qIdx + 1))
}

private fun parseCommand(protocol: String, pairs: List<Pair<String, String>>): EndpointCommand {
    val argv = pairs.filter { it.first == ARGV_PARAM }.map { it.second }
    if (argv.isNotEmpty()) return EndpointCommand.Argv(argv)
    val cmd = pairs.firstOrNull { it.first == COMMAND_PARAM }?.second
    if (cmd != null) return EndpointCommand.Command(cmd)
    throw EndpointError("endpoint '$protocol' requires a '$COMMAND_PARAM' or '$ARGV_PARAM' query parameter")
}

private fun parseEnv(pairs: List<Pair<String, String>>): Map<String, String>? {
    val entries = pairs.filter { it.first == ENV_PARAM }.map { it.second }
    if (entries.isEmpty()) return null
    val map = LinkedHashMap<String, String>()
    for (entry in entries) {
        val eq = entry.indexOf('=')
        if (eq < 0) {
            throw EndpointError("endpoint '$ENV_PARAM' param must be 'KEY=VALUE', got '$entry'")
        }
        map[entry.substring(0, eq)] = entry.substring(eq + 1)
    }
    return map
}

private fun parseQueryPairs(rawQuery: String): List<Pair<String, String>> {
    if (rawQuery.isEmpty()) return emptyList()
    return rawQuery.split('&').filter { it.isNotEmpty() }.map { pair ->
        val eq = pair.indexOf('=')
        if (eq >= 0) {
            formDecode(pair.substring(0, eq)) to formDecode(pair.substring(eq + 1))
        } else {
            formDecode(pair) to ""
        }
    }
}

private fun encodeQuery(pairs: List<Pair<String, String>>): String =
    pairs.joinToString("&") { (k, v) -> "${formEncode(k)}=${formEncode(v)}" }

private fun formDecode(s: String): String =
    URLDecoder.decode(s, StandardCharsets.UTF_8.name())

private fun formEncode(s: String): String =
    URLEncoder.encode(s, StandardCharsets.UTF_8.name())

private fun percentDecode(s: String): String {
    val bytes = ArrayList<Byte>(s.length)
    var i = 0
    while (i < s.length) {
        if (s[i] == '%' && i + 2 < s.length) {
            val hex = s.substring(i + 1, i + 3).toIntOrNull(16)
            if (hex != null) {
                bytes.add(hex.toByte())
                i += 3
                continue
            }
        }
        for (b in s[i].toString().toByteArray(StandardCharsets.UTF_8)) {
            bytes.add(b)
        }
        i++
    }
    return String(bytes.toByteArray(), StandardCharsets.UTF_8)
}

private fun isWindowsPipePath(path: String): Boolean {
    return path.length >= 9 &&
        path[0] == '\\' && path[1] == '\\' &&
        (path[2] == '.' || path[2] == '?') &&
        path[3] == '\\' &&
        path.substring(4).lowercase().startsWith("pipe\\")
}

private fun commandPairs(command: EndpointCommand): List<Pair<String, String>> = when (command) {
    is EndpointCommand.Argv -> command.argv.map { ARGV_PARAM to it }
    is EndpointCommand.Command -> listOf(COMMAND_PARAM to command.command)
}

private fun appendEnvPairs(out: MutableList<Pair<String, String>>, env: Map<String, String>?) {
    if (env == null) return
    for ((k, v) in env) {
        out.add(ENV_PARAM to "$k=$v")
    }
}
