# kz-codemode

A minimal single-user local MCP gateway. It connects configured stdio or Streamable HTTP upstreams and offers a discovery interface or native tool proxy. This is not a production security boundary: there is no authentication, authorization, multitenancy, sandbox, persistence, or remote deployment support. Any local process able to connect can call native upstream tools and exercise their privileges. Only connect trusted upstreams and clients.

## Start

Requires Node 22 and pnpm. Install with `corepack pnpm install`, build with `corepack pnpm build`, test with `corepack pnpm test`.

Create a YAML config outside version control. Starting the gateway runs configured stdio commands and connects to configured HTTP services, so inspect it first.

```yaml
servers:
  example:
    transport: stdio
    command: node
    args: ["/path/to/server.js"]
    env:
      EXAMPLE: value
    inheritEnv: [LANG]
    idleTimeoutMs: 60000
    maxTotalTimeoutMs: 300000
  remote:
    transport: http
    url: https://example.com/mcp
    headers:
      Authorization: "Bearer replace-me"
```

```sh
node dist/cli.js config validate --input gateway.yaml
node dist/cli.js serve --config gateway.yaml
```

The listener binds `127.0.0.1:20219` (override port with `--port`). It validates Host and Origin headers. MCP endpoint `/mcp` exposes `search` and `describe`; `/mcp?codemode=false` exposes native tools. The query mode must remain unchanged throughout an HTTP session. Native names use a bounded stable SHA-256 identifier of the upstream and original name; a collision fails discovery rather than routing ambiguously. Refresh replaces the discovery snapshot only after every upstream is listed successfully, and sends list-changed notifications. A failed refresh keeps the previous snapshot. There is no automatic reconnect.

## Read-only configuration preview

```sh
node dist/cli.js config import --from codex --input /path/to/fixture.toml
node dist/cli.js config import --from claude --input /path/to/fixture.json
node dist/cli.js config import --from claude --input /path/to/fixture.json --scope /absolute/project/path
```

Only the explicit file is read. No client configuration is changed, no imported command or helper is executed and no environment variable is expanded. Claude scope defaults to top-level `mcpServers`; `--scope` selects exactly one `projects[path].mcpServers` entry, without merging scopes. SSE and unsupported server fields are rejected, not converted. Disabled Codex servers are skipped with a warning. This is a lossy preview, not a runnable configuration: arguments, header and environment values are redacted, except simple `${VAR}` references; URL userinfo, query and fragment are removed. Placeholders and removed URL portions must be restored manually. Command names, server names, URL paths and environment/header keys remain visible and may themselves contain sensitive data; inspect before sharing preview output. References are not resolved by the gateway.

## Technical spike and limitations

The official MCP v2 SDK is used for clients, server and HTTP transport; tests exercise mock stdio and HTTP upstreams, pagination and native result forwarding. This does not establish behavior for every MCP version, schema dialect, upstream notification race or transport failure. Native input validation and upstream results are handled by the SDK and upstream; there is no independent arbitrary JSON Schema validation layer. Only tools are proxied, not resources or prompts. `search` and `describe` are discovery only. **Code execution is not implemented**: a sandbox escape, resource-limit and isolation spike is required before considering it. No sandbox safety claim is made.

## Upstream isolation and request limits

Stdio children inherit only `PATH` by default. `inheritEnv` explicitly names additional variables copied from the gateway process, while `env` supplies literal values and overrides inherited values. In particular, `HOME`, proxy settings and cloud credentials are not inherited automatically. Some tools require `HOME`, platform-specific variables or proxies; add only what each trusted upstream needs. Passing `HOME` may expose files and credentials accessible to the gateway user: this environment filter is not a filesystem sandbox. Configuration values are not interpolated; keep secrets out of version control.

For each upstream, `idleTimeoutMs` (default 60000) and `maxTotalTimeoutMs` (default 300000) are positive integer milliseconds. Tool progress resets the idle timer, including when the downstream did not request progress; an independent hard deadline cannot be extended by progress. List requests also have both limits, per SDK request; initialization and an entire multi-page listing are not covered by a single total deadline. Cancellation is cooperative and does not prove upstream side effects were rolled back. Calls are not retried by the gateway.

## Design decisions and next steps

Inspired by the Shift audit, native names are deterministic hashes of upstream and original names; native results remain intact, including structured content, metadata and errors. Unsupported schema constructs must be reported explicitly rather than silently weakened when an execution interface is designed. No unisolated `execute` is provided: any future code execution requires a separately designed and reviewed isolation boundary. Future work includes broader cancellation and refresh-race tests, explicit authorization, and deployment/security design; none are implemented or implied by this local prototype.
