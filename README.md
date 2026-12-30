# kz-codemode

`kz-codemode` is a local MCP gateway for one user. Point your MCP client at the gateway instead of connecting it directly to each upstream server. The gateway connects to local commands over stdio or remote services over Streamable HTTP, and only forwards tool calls you explicitly allow.

- **Use an existing MCP configuration:** `kz-codemode setup` migrates supported OMP, Claude Code, or Codex configurations. Use `kz-codemode manage` to add connections and change tool permissions afterward.
- **Run a standalone gateway:** Write a YAML config and start it with `kz-codemode serve`. This does not change your client configuration or require Docker for native tool proxying.

This is a local tool, not a production security boundary. Use trusted clients and upstreams, keep the listener on loopback, and do not expose it to the network. On a standalone gateway, any local process that can reach the listener can call tools allowed by policy. See the [security model](docs/security-model.md).

## Install

Requires Node.js 22+ and npm. Installing the native `fs-ext` dependency may require a C/C++ toolchain and Python. Managed setup and optional JavaScript execution also need Docker on a [supported host](docs/security-model.md).

**From GitHub Releases:** Download `nvt-ak-kz-codemode-0.1.3.tgz` from the [release](https://github.com/nvt-ak/kz-codemode/releases/tag/v0.1.3), then run this from the download directory:

```sh
npm install -g ./nvt-ak-kz-codemode-0.1.3.tgz
kz-codemode --help
```

**Or from GitHub Packages:** Add the following to your user `~/.npmrc`. Set `NODE_AUTH_TOKEN` in your shell to a classic GitHub personal access token with `read:packages` and access to the package. Do not commit the token.

```ini
@nvt-ak:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

```sh
npm install -g @nvt-ak/kz-codemode@0.1.3
kz-codemode --help
```

## Migrate an existing MCP configuration

From your project directory, preview what setup would change. The preview does not connect to upstreams or write files.

```sh
kz-codemode setup --dry-run
```

Close MCP clients and other programs that can change their configuration. Run setup in a terminal, select the scopes and individual tools to allow, and approve one upstream read-only probe per scope. The probe makes a real call, so review its arguments before confirming.

```sh
kz-codemode setup
kz-codemode doctor
```

Reopen your MCP client after setup. Setup preserves disabled entries and unrelated settings. It creates a separate gateway and credential for each provider/project scope and adds a managed usage block to project `AGENTS.md` and `CLAUDE.md`. Runtime releases, upstream configuration, policy, OAuth credentials, manifests and backups are stored under `~/.kz-codemode/` on every platform; do not share this private directory. Client connection files, such as `~/.omp/agent/mcp.json`, stay where their clients require them.

Existing installations in `~/Library/Application Support/kz-codemode`, `~/.config/kz-codemode`, or `$XDG_CONFIG_HOME/kz-codemode` are not moved automatically. If any of these legacy directories contains data, managed commands stop rather than start a duplicate installation. Keep the previous CLI available: close clients, use that CLI to run `rollback`, and archive the legacy managed directory outside its old location. Then run `setup` with the new CLI. Keep the archive until the new installation is verified. If rollback reports conflicts, resolve them before continuing. Do not simply move the old managed directory: its files contain absolute paths. An existing `~/.kz-codemode/oauth/` directory is preserved.

To target specific files instead of using automatic discovery, repeat `--source PATH`. Use `--project PATH` to add project directories when discovering configurations.

The interactive picker asks which compatible servers to migrate **before** starting any MCP connections. `--dry-run` lists servers to migrate and servers to retain, with reasons. Unsupported entries (such as Codex `node_repl` with `env_vars` or `startup_timeout_sec`) stay in the client unchanged. A scope that already contains a `kz-codemode` entry is not rewritten. Retained native servers are **outside the gateway allowlist and audit**; client controls still apply.

For automation, repeat `--migrate-server NAME` to migrate only those servers. If a name appears in more than one scope, copy the JSON selector from `--dry-run`, for example `--migrate-server '["/absolute/path/config.toml",["mcp_servers"],"example"]'`. This checks configuration compatibility, not whether an upstream will work at runtime. To change the server selection of an active migration, roll it back first.

Pass explicit approvals and a probe for each migrating scope instead of using the interactive picker:

```sh
kz-codemode setup --source "$HOME/.omp/agent/mcp.json" \
  --acknowledge-closed-writers \
  --allow-read example:read_document \
  --read-probe '{"server":"example","tool":"read_document","arguments":{"id":"test"}}'
```

For an active installation, `setup --force --source PATH --acknowledge-closed-writers` accepts changes to JSON client `disabledServers` metadata or JSON formatting without rewriting the client file. It backs up the manifest and accepted files under the managed `backups/checksum-*` directory before updating checksums. Changes to gateway credentials, endpoints, upstreams, or other settings are rejected. A disabled `kz-codemode` gateway is rejected, never automatically enabled. Close configuration writers first. Use `--dry-run --force` to validate without updating checksums. Original rollback backups remain unchanged.

Replace the example server, tool and arguments with a safe probe for your configuration. Repeat `--allow-read` for each approved tool and `--read-probe` for each scope. For slow discovery, `--discovery-timeout-ms` overrides the 120-second per-server setup deadline; it does not change runtime request limits.

### Manage, update, or roll back

| Command | What it does |
| --- | --- |
| `kz-codemode manage` | Opens the local browser editor at `http://127.0.0.1:20218`. Add or edit connections, pause a server, or change permissions for individual tools. Review **Pending changes** and select **Save / Apply**. |
| `kz-codemode doctor` | Reports MCP client configuration and each managed gateway’s readiness separately. Exits nonzero if a check fails. Missing OAuth credentials are reported as warnings. |
| `kz-codemode restart` | Restarts registered managed gateways using the currently installed runtime, even if client configuration has changed. Does not rediscover or rewrite client configuration. Reconnect clients afterward. |
| `kz-codemode update` | Rolls out the newly installed CLI version to managed gateways without migrating client files again. Keeps configuration, permissions, and credentials. Reconnect clients afterward. |
| `kz-codemode status` | Runs the same diagnostics as `doctor`: checks client configuration, gateway registration, runtime readiness and OAuth credentials without restarting gateways. Exits nonzero if a check fails. |
| `kz-codemode rollback` | Stops managed gateways and restores backed-up originals. Close clients first; external edits are preserved as conflicts rather than overwritten. |

Use **Add MCP** to add a stdio or HTTP connection. HTTP supports no authentication, custom headers, or OAuth. For OAuth, review any separately hosted authorization origins, finish sign-in, then choose **Confirm and restart scope**. Sign-in alone does not change a running gateway. New connections start with no tool grants. Pausing a server blocks new calls without deleting its grants or interrupting calls already dispatched.

If **Save / Apply** times out, reload the saved policy before retrying; a lost response does not prove the change failed. Keep the browser link private and press Ctrl+C in the terminal to close the editor. For command-line OAuth, use `kz-codemode auth login|status|logout`; run `kz-codemode --help` for source and scope selectors.

## Run a standalone gateway

Save a config such as `gateway.yaml` outside version control. Replace the example command and tool with your own trusted server and an exact tool name. See [configuration](docs/configuration.md) for HTTP upstreams, credentials, environment variables, and request deadlines.

```yaml
servers:
  example:
    transport: stdio
    command: node
    args: ["/absolute/path/to/mcp-server.js"]
policy:
  allow:
    - server: example
      tool: read_document
```

```sh
kz-codemode config validate --input gateway.yaml
kz-codemode serve --config gateway.yaml
```

Validation checks the config format; starting the gateway actually starts configured commands and connects to configured URLs. An empty or omitted allowlist denies tool calls. Discovering a tool does not grant permission to call it.

Configure your client for Streamable HTTP and pick one endpoint per MCP session:

| Endpoint | What the client sees |
| --- | --- |
| `http://127.0.0.1:20219/mcp?codemode=false` | Native proxy tools. Use this for clients that should call upstream tools directly through the gateway. |
| `http://127.0.0.1:20219/mcp` | `search` and `describe` for discovery, plus `execute` only when enabled and the isolation check passes. |

Use `--port` to change the default port. To preview a Claude or Codex config without changing it, run `kz-codemode config import --from claude --input /path/to/config.json` (use `--from codex` for TOML). The preview redacts values and is not a ready-to-run gateway config. See [manual client migration](docs/client-migration.md) for client connection examples.

## Experimental JavaScript execution

`execute` lets an agent call multiple approved MCP tools from one JavaScript program via `mcp.call`. It is off by default. Enable it only if you need it: the [benchmark](docs/testing-benchmarks.md) did not meet its round-trip and token-savings targets.

From a source checkout, build the sandbox image and point the installed CLI at it:

```sh
docker build -t kz-codemode-sandbox:latest sandbox/
KZ_SANDBOX_IMAGE=kz-codemode-sandbox:latest kz-codemode serve --config gateway.yaml
```

The Linux Docker daemon and image must use the same supported architecture (`linux/arm64` or `linux/amd64`, including Docker Engine on Ubuntu 24.04 x86-64 for amd64). The gateway only exposes `execute` if the startup isolation probe passes; there is no unsandboxed fallback. Restart without `KZ_SANDBOX_IMAGE` to turn it off. See [operations](docs/operations.md) for diagnostics and [security model](docs/security-model.md) for limits.

## Develop and release

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

Set the next version in `package.json` and add a matching dated entry to [CHANGELOG.md](CHANGELOG.md). Commit the changes, then push a new `vX.Y.Z` tag for that commit. A branch push alone does not publish. The [release workflow](.github/workflows/release.yml) checks installation from the tarball and runs Docker isolation tests on Ubuntu x86-64 before publishing the same tarball to GitHub Packages and GitHub Releases. Release notes come from the changelog.
