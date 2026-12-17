# VS Code AHP Mesh Setup

Connect two machines — a **desktop** and a **laptop** — into a personal LinkRPC
mesh so VS Code on either machine can reach the other's Agent Host Protocol
(AHP) sessions, run commands, read files, and forward local ports.

- No VPN, no open ports, and no cloning or building from source.
- Machines connect through private, owner-only
  [Dev Tunnels](https://learn.microsoft.com/azure/developer/dev-tunnels/)
  signed in with your Microsoft or GitHub account.
- Every cross-machine call is signed and verified against each hub's trusted
  `rootPrincipalIds`.

## Prerequisites (both machines)

- **Node.js 22+**
- **VS Code Insiders**
- **Azure CLI (`az`)** *or* **GitHub CLI (`gh`)** — used by `linkrpc-devtunnel`
  to obtain Dev Tunnels tokens (`az login` by default, or `gh auth login` with
  `--auth github`)

## 1. Install and sign in (both machines)

```sh
npm i -g @hediet/linkrpc-cli@next @hediet/linkrpc-devtunnel@next @hediet/linkrpc-ahp@next @hediet/linkrpc-studio@next
az login
linkrpc-studio
```

Prebuilt Electron and PTY binaries are downloaded automatically (no native build
toolchain needed). On a fresh Windows machine, if PowerShell blocks `.ps1`
shims, run `Set-ExecutionPolicy RemoteSigned -Scope CurrentUser` once (or use
`cmd.exe`).

In the **LinkRPC Hub** tray window (`linkrpc-studio`):

1. Click **Start** to start the local hub daemon.
2. Under **Startup**, enable **Start hub at login** (and optionally **Start tray at login**).

## 2. Collect machine identities and a local bridge token

On **each** machine, print its CLI identity:

```sh
linkrpc hub identity show
```

Note both `id:key:...` values — they go into `rootPrincipalIds` on both hubs.

Generate one random token for the local loopback WebSocket bridge used by VS Code:

```sh
node -e "console.log(crypto.randomBytes(32).toString('hex'))"
```

## 3. Configure each hub

Click **Open Config File** in LinkRPC Studio (or edit in the window's
Configuration editor). The config file lives at:

- **Windows:** `%LOCALAPPDATA%\linkrpc\hub\config.json`
- **macOS:** `~/Library/Application Support/linkrpc/hub/config.json`
- **Linux:** `$XDG_CONFIG_HOME/linkrpc/hub/config.json`

Pick a short shared namespace (for example `alice`), so your machines are
`alice/desktop` and `alice/laptop`.

> `linkrpc-devtunnel` needs no tunnel-name flags: it reads `hubServiceId` from
> the local hub, creates/reuses a private `linkrpc-hub` tunnel for it, and
> automatically connects to every online peer under its granted `serviceId`
> namespace (`alice`).

### Desktop (`alice/desktop`)

```jsonc
{
    "$schema": "./config.schema.json",
    "hubServiceId": "alice/desktop",
    "forwardChecking": true,
    "rootPrincipalIds": [
        "id:key:<desktop-id>",
        "id:key:<laptop-id>"
    ],
    "services": {
        "devtunnel": { "command": ["linkrpc-devtunnel"], "serviceId": "alice" },
        "compute":   { "command": ["linkrpc", "hub", "compute-node"] },
        "ahp":       { "command": ["linkrpc-ahp", "--hub", "--discover", "code-insiders"], "restart": "always" },
        // Keeps a persistent agent host running even when no VS Code window is open
        "ahp-standalone": {
            "command": ["code-insiders", "agent", "host", "--foreground"],
            "rpc": false, "readiness": "spawned", "restart": "always"
        }
    }
}
```

### Laptop (`alice/laptop`)

Same `rootPrincipalIds`, plus `ahp-export` so VS Code on the laptop can connect
to any machine's AHP hosts over loopback WebSockets:

```jsonc
{
    "$schema": "./config.schema.json",
    "hubServiceId": "alice/laptop",
    "forwardChecking": true,
    "rootPrincipalIds": [
        "id:key:<desktop-id>",
        "id:key:<laptop-id>"
    ],
    "services": {
        "devtunnel": { "command": ["linkrpc-devtunnel"], "serviceId": "alice" },
        "compute":   { "command": ["linkrpc", "hub", "compute-node"] },
        "ahp":       { "command": ["linkrpc-ahp", "--hub", "--discover", "code-insiders"], "restart": "always" },
        "ahp-export": {
            "command": [
                "linkrpc", "hub", "--context", ":empty", "--no-use-env", "--endpoint", "linkrpc:local",
                "json-rpc-export", "--target-endpoint", "listen:ws://127.0.0.1:8123",
                "--target-token", "<shared-token>",
                "--serviceIdPattern", "alice/*/ahp/*"
            ],
            "rpc": false, "readiness": "spawned", "restart": "always"
        }
    }
}
```

Saving `config.json` hot-reloads the daemon immediately; all services should
turn green in LinkRPC Studio. (Add `ahp-export` to the desktop config too if
you want to open laptop sessions from the desktop.)

> If `az` is not on the daemon's `PATH`, pass `"--azure-cli", "<full path to az>"`
> to `linkrpc-devtunnel`. To authenticate with a GitHub account instead of a
> Microsoft account, run `gh auth login` on both machines and pass
> `"--auth", "github"` to `linkrpc-devtunnel`.

## 4. Connect VS Code on the laptop

Add the desktop's agent host to VS Code Insiders `settings.json`:

```jsonc
"chat.remoteAgentHosts": [
    {
        "address": "ws://127.0.0.1:8123/alice/desktop/ahp/ahp.code-insiders-standalone",
        "connectionToken": "<shared-token>",
        "name": "Desktop"
    }
]
```

With `--serviceIdPattern "alice/*/ahp/*"`, the WebSocket path is simply
`/<serviceId>`, so any newly added machine (e.g.
`/alice/laptop/ahp/ahp.code-insiders-editor`) works without changing
`ahp-export`.

The exporter defaults to basic AHP chat and session operations. Local tools,
skills, customizations, attachments, and authentication (including Copilot
tokens) stay on the client. Use a host with its own sign-in. To trust a
specific host with **all** client context, add
`--allow-ahp-client-context alice/desktop/ahp/ahp.code-insiders-standalone`
to the exporter arguments and restart it. See the
[CLI policy and limitations](../typescript/packages/linkrpc-cli/README.md#json-rpc-export).

## 5. Verify and try sample CLI calls

All commands below work identically from either machine.

**Discover all reachable services across the mesh:**

```sh
linkrpc hub ls
```

**Run a command on the desktop (streams stdout/stderr live):**

```sh
# bash / zsh
linkrpc hub call 'alice/desktop/compute::linkrpc.computeNode.command::run' \
  --params '{"command":"hostname"}'
```

```powershell
# PowerShell (pipe JSON via --params - so .cmd shims preserve quotes)
'{"command":"git","args":["status","-sb"],"cwd":"C:\\dev\\my-repo"}' |
  linkrpc hub call 'alice/desktop/compute::linkrpc.computeNode.command::run' --params -
```

**Read a file from the laptop:**

```sh
linkrpc hub call 'alice/laptop/compute::linkrpc.computeNode.filesystem::readFile' \
  --param 'path=C:\Users\alice\notes.txt'
```

**List agent sessions on the desktop or laptop:**

```sh
# bash / zsh
linkrpc hub call 'alice/desktop/ahp/ahp.code-insiders-standalone::ahp::listSessions' \
  --params '{"channel":"ahp-root://"}'
linkrpc hub call 'alice/laptop/ahp/ahp.code-insiders-editor::ahp::listSessions' \
  --params '{"channel":"ahp-root://"}'
```

```powershell
# PowerShell
'{"channel":"ahp-root://"}' |
  linkrpc hub call 'alice/desktop/ahp/ahp.code-insiders-standalone::ahp::listSessions' --params -
```

**Start a new agent session on the desktop:**

```sh
echo '{"prompt":"Summarize git log -5","workingDirectory":"C:\\dev\\my-repo"}' |
  linkrpc hub call 'alice/desktop/ahp/ahp.code-insiders-standalone::ahpSessions::createAndStartTurn' --params -
```

**Keep the laptop awake while running remote work on it (holds until Ctrl+C):**

```sh
linkrpc hub call 'alice/laptop/compute::linkrpc.computeNode.power::keepAwake' \
  --params '{"displayOn":false,"reason":"remote build"}'
```

**Inspect a service's interfaces, schemas, or browse interactively:**

```sh
linkrpc hub ls --service alice/desktop/compute
linkrpc hub schema 'alice/desktop/ahp/ahp.code-insiders-standalone::ahpSessions'
linkrpc hub ui
```

## Optional: forward local HTTP ports (`http-export`)

Add this service to your laptop's `config.json` to open any dev server running
on the desktop in your laptop's browser at
`http://<port>.alice--desktop--compute.localhost/`:

```jsonc
"http-export": {
    "command": ["linkrpc", "hub", "http-export", "--port", "80"]
}
```
