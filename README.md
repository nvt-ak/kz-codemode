# kz-codemode

A minimal single-user local MCP gateway. It connects configured stdio or Streamable HTTP upstreams and offers a discovery interface, a native tool proxy, and an opt-in gated `execute` tool that runs agent JavaScript in a hardened one-shot QuickJS container. This is not a production security boundary: there is no authentication, multitenancy, persistence, or remote deployment support, and any local process able to connect can call tools. Only connect trusted upstreams and clients. See [security model](docs/security-model.md) for the exact supported profile and residual risks.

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

The listener binds `127.0.0.1:20219` (override port with `--port`). It validates Host and Origin headers. MCP endpoint `/mcp` exposes `search` and `describe`, plus `execute` only when the sandbox gate below passes; `/mcp?codemode=false` exposes native tools. The query mode must remain unchanged throughout an HTTP session. Native names use a bounded stable SHA-256 identifier of the upstream and original name; a collision fails discovery rather than routing ambiguously. Refresh replaces the discovery snapshot only after every upstream is listed successfully, and sends list-changed notifications. A failed refresh keeps the previous snapshot. There is no automatic reconnect.

## Code execution (opt-in, gated)

`execute` is registered only when the operator sets `KZ_SANDBOX_IMAGE` (and optionally pins `KZ_SANDBOX_IMAGE_ID`) and the isolation profile gate passes at startup (supported profile: Docker `linux/arm64` with the hardened container flags verified by a live probe). Without a configured image or a passing gate, `execute` is omitted from discovery, direct calls fail closed, and code is never run without isolation — there is no fallback. Build the image from `sandbox/` (pinned `node` base digest and `quickjs-emscripten` 0.32.0):

```sh
docker build -t kz-codemode-sandbox:latest sandbox/
KZ_SANDBOX_IMAGE=kz-codemode-sandbox:latest node dist/cli.js serve --config gateway.yaml
```

**Status: experimental, not enabled by default.** The T09 benchmark ([method and raw reports](docs/testing-benchmarks.md), [release checklist](docs/release-checklist.md)) found the S1/S2 outcome gates missed on both model-free and billed runs for both pinned clients, even though the security/correctness gates passed within the local threat model. Until a product change (smaller model-visible trace, fewer discovery turns) passes a re-run of the same pre-registered benchmark, operators should leave `KZ_SANDBOX_IMAGE` unset and use discovery/native. Disabling is a restart without the variable; discovery and native policy keep working (rehearsed by `integration/release-rehearsal.mjs`).

The model-visible schema is `{ code: string, arguments?: object }`. Inside the sandbox, `args` holds the passed arguments and `mcp.call` is the only capability:

```js
const item = mcp.json(await mcp.call("alpha", "lookup", { id: args.id }));
// Equivalent toolRef form using the { server, tool } pair from search/describe:
const item2 = mcp.json(await mcp.call({ server: "alpha", tool: "lookup" }, { id: args.id }));
return { item, item2 };
```

`mcp.text(res)` joins text content of a raw MCP tool envelope; `mcp.json(res)` parses it. Tool errors (`isError: true`) throw catchable errors recorded as warnings, so `try/catch` can continue with partial output; policy denials, malformed calls, and quota errors are fatal. The final result must be a JSON value — functions, symbols, bigint, cyclic structures, non-finite numbers, and nested `undefined` are rejected explicitly. Statically known literal `mcp.call` targets are policy-checked by AST preflight before any container starts (all denied tools are reported together with exact `configSuggestions`, and policy is never mutated); computed targets are checked again by the broker immediately before dispatch. After an operator policy hot reload (`SIGHUP`), rerunning `execute` in the same MCP session starts fresh from the beginning — results are never resumed or auto-retried. Sizes are bounded (code/arguments 64 KiB each; default quotas: 32 calls, concurrency 4, 256 KiB per result, 512 KiB aggregate, 256 KiB final output, 64 KiB trace). The trace returned to the model contains per-call server/tool, status, duration and output byte counts plus a policy-version summary — no arguments or result payloads. That trace is model-visible overhead: on the T09 benchmark workload it measured ~610 proxy tokens per execute envelope, a key reason the S2 token gate missed. Stale labeled containers from a killed gateway are reported at startup and removed only manually (see [operations](docs/operations.md)).

## Read-only configuration preview

```sh
node dist/cli.js config import --from codex --input /path/to/fixture.toml
node dist/cli.js config import --from claude --input /path/to/fixture.json
node dist/cli.js config import --from claude --input /path/to/fixture.json --scope /absolute/project/path
```

Only the explicit file is read. No client configuration is changed, no imported command or helper is executed and no environment variable is expanded. Claude scope defaults to top-level `mcpServers`; `--scope` selects exactly one `projects[path].mcpServers` entry, without merging scopes. SSE and unsupported server fields are rejected, not converted. Disabled Codex servers are skipped with a warning. This is a lossy preview, not a runnable configuration: arguments, header and environment values are redacted, except simple `${VAR}` references; URL userinfo, query and fragment are removed. Placeholders and removed URL portions must be restored manually. Command names, server names, URL paths and environment/header keys remain visible and may themselves contain sensitive data; inspect before sharing preview output. References are not resolved by the gateway.

## Technical spike and limitations

The official MCP v2 SDK is used for clients, server and HTTP transport; tests exercise mock stdio and HTTP upstreams, pagination and native result forwarding. This does not establish behavior for every MCP version, schema dialect, upstream notification race or transport failure. Native input validation and upstream results are handled by the SDK and upstream; there is no independent arbitrary JSON Schema validation layer. Only tools are proxied, not resources or prompts. `search` and `describe` are discovery; `execute`, when its isolation gate passes, runs inside a container with no network, host filesystem, credentials, or Node APIs and can only reach upstreams through the policy-checking broker. No safety claim is made beyond the verified `linux/arm64` profile in the [security model](docs/security-model.md).

## Upstream isolation and request limits

Stdio children inherit only `PATH` by default. `inheritEnv` explicitly names additional variables copied from the gateway process, while `env` supplies literal values and overrides inherited values. In particular, `HOME`, proxy settings and cloud credentials are not inherited automatically. Some tools require `HOME`, platform-specific variables or proxies; add only what each trusted upstream needs. Passing `HOME` may expose files and credentials accessible to the gateway user: this environment filter is not a filesystem sandbox. Configuration values are not interpolated; keep secrets out of version control.

For each upstream, `idleTimeoutMs` (default 60000) and `maxTotalTimeoutMs` (default 300000) are positive integer milliseconds. Tool progress resets the idle timer, including when the downstream did not request progress; an independent hard deadline cannot be extended by progress. List requests also have both limits, per SDK request; initialization and an entire multi-page listing are not covered by a single total deadline. Cancellation is cooperative and does not prove upstream side effects were rolled back. Calls are not retried by the gateway.

## Design decisions and next steps

Inspired by the Shift audit, native names are deterministic hashes of upstream and original names; native results remain intact, including structured content, metadata and errors. Unsupported schema constructs must be reported explicitly rather than silently weakened when an execution interface is designed. `execute` is provided only behind the verified isolation profile gate; an unapproved or unavailable profile disables it without fallback, and policy denials never fall back to native/tools/call. Future work includes broader cancellation and refresh-race tests, explicit authorization, and deployment/security design; none are implemented or implied by this local prototype.
