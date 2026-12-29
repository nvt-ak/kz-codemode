# kz-codemode

A minimal single-user local MCP gateway. It connects configured stdio or Streamable HTTP upstreams and offers a discovery interface, a native tool proxy, and an opt-in gated `execute` tool that runs agent JavaScript in a hardened one-shot QuickJS container. This is not a production security boundary: there is no authentication, multitenancy, persistence, or remote deployment support, and any local process able to connect can call tools. Only connect trusted upstreams and clients. See [security model](docs/security-model.md) for the exact supported profile and residual risks.

## Install

Requires Node.js 22+ and npm. The `fs-ext` native dependency may require a C/C++ toolchain and Python for `node-gyp`. Managed setup and optional Code Mode also require Docker on the supported sandbox profile.

**GitHub Releases:** install the `.tgz` attached to a [versioned release](https://github.com/nvt-ak/kz-codemode/releases). For a private repository, download the asset from GitHub first, then install the local file.

```sh
npm install -g https://github.com/nvt-ak/kz-codemode/releases/download/v0.1.0/nvt-ak-kz-codemode-0.1.0.tgz
kz-codemode --help
```

**GitHub Packages:** configure `@nvt-ak` in your user `~/.npmrc`, with a GitHub personal access token (classic) that has `read:packages` and access to the package. Set `NODE_AUTH_TOKEN` in the shell; keep the token out of the repository.

```ini
@nvt-ak:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

```sh
npm install -g @nvt-ak/kz-codemode@0.1.0
kz-codemode --help
```

### Cut a release

1. Set `version` in `package.json` and add the matching dated `## [X.Y.Z] - YYYY-MM-DD` section in [CHANGELOG.md](CHANGELOG.md). Commit both before tagging.
2. Push the commit, then create and push a matching tag, for example `git tag -a v0.1.0 -m v0.1.0` followed by `git push origin v0.1.0`. A branch push alone does not publish.
3. The [release workflow](.github/workflows/release.yml) checks the tag and changelog, verifies an installation from the npm tarball, and runs the real Docker isolation tests on Ubuntu 24.04 x86-64. When both checks pass, it publishes the same tarball to GitHub Packages and GitHub Releases. Release notes come from the matching changelog section.

## Managed setup

Interactive selection (requires a terminal):

```sh
node dist/cli.js setup --source ~/.omp/agent/mcp.json
```

The picker asks before connecting to upstream servers, lets you select exact
capabilities per scope, and confirms a smoke probe and migration. Use arrow keys
and Enter for argument options; typed values and full JSON are hidden. Optional
fields can be skipped, and Advanced full JSON supplies the complete argument
object. In the structured field wizard, recognized numeric `limit`, `pageSize`,
`page_size`, `perPage`, and `per_page` fields may offer a schema-validated small
smoke default; choose **Omit field** to retain upstream behavior. Advanced full
JSON remains exactly as entered. Discovery has a
120-second per-server default deadline; use `--discovery-timeout-ms MS` to override
it (1–900000 ms) for slow-starting servers. This affects setup discovery only; it
does not change gateway request timeouts or use upstream runtime timeout settings. Tool annotations
are advisory; selected tools can have side effects. For automation, continue to
supply explicit `--allow-read`, `--read-probe`, and
`--acknowledge-closed-writers` options as described below.

Managed setup discovers supported OMP, Claude, and Codex MCP configurations and
explicit project `.mcp.json` files, then migrates enabled entries to a local
managed gateway. It preserves disabled entries and unrelated configuration.
Each provider/project scope receives its own gateway and credential. Stop MCP
clients and other configuration writers before running migration or rollback.

Setup also adds a managed kz-codemode usage block to `AGENTS.md` and `CLAUDE.md`
in each `--project` directory (or the current directory when none is supplied).
Existing content outside that block is preserved. Dry-run previews these paths
without writing; rollback restores existing files and removes files setup created.

Prerequisites: Node 22 or later, a working Docker daemon, and a host matching the
approved sandbox isolation profile. The native `fs-ext` dependency needs a C++
build toolchain and must be built for the Node version and architecture running
setup; after changing Node ABI, rebuild dependencies and reinstall the managed
runtime. The native lock has been verified on macOS arm64 with Node 22; other
platforms require their own verification.

```sh
kz-codemode setup --dry-run --project /path/to/project
kz-codemode setup --acknowledge-closed-writers --project /path/to/project \
  --allow-read server:read_tool \
  --read-probe '{"server":"server","tool":"read_tool","arguments":{}}'
kz-codemode doctor
kz-codemode rollback
```

The current directory is discovered automatically. Repeat `--project` for additional
projects. Alternatively, repeat `--source PATH` to select only named provider files
(`mcp.json`, `.claude.json`, `.mcp.json`, or `config.toml`); selection replaces
automatic discovery, and `--project` does not add files to it. Paths are resolved
through symlinks and duplicate files are processed once. Missing or unsupported
selected files fail setup. Repeat `--allow-read` for each approved tool, and
`--read-probe` for each scope.
Each scope needs an approved read-only probe with safe arguments; the probe invokes
the upstream. The acknowledgment confirms that providers and editors are closed;
it cannot enforce that condition. Without explicit approvals, an interactive terminal can
prompt for them. `--port` selects the first local port (default 20219); each
scope uses a successive port. Dry-run does not start upstreams or change files.
After installing a new CLI version from either source above, update the managed
release and restart its gateways without re-running migration:

```sh
kz-codemode update
kz-codemode doctor
```

`update` builds and verifies the sandbox image before stopping gateways. It keeps
provider files, policy and credentials unchanged, updates all managed scopes, and
restores their previous runtime releases if cutover fails. Reconnect MCP clients
after completion. `setup` on an active migration does not upgrade its runtime.

Run `kz-codemode manage` to open the local browser permission editor at
`http://127.0.0.1:20218`. If the port is in use, close the other listener first.
The Connections and Tool permissions lists scroll independently.
**Select all grantable tools** selects or clears eligible tools for the current
connection without changing its paused state or saved grants missing from the
live catalog. Review exact tool grants or pause a server, then review
**Pending changes** and choose **Save / Apply**. Pausing denies new calls to that
server without deleting its tool selections. Resuming restores those selections;
calls already dispatched are not interrupted. Catalog entries and read-only
annotations do not grant access.

To add an upstream, choose **Add MCP** and select its scope and transport. For
HTTP, choose **No authentication**, **HTTP headers** for a PAT or API key, or
**OAuth**. For OAuth, add any separately hosted authorization-server origins,
preview the change, and choose **Sign in with OAuth**. Complete consent before
choosing **Confirm and restart scope**. The current gateway is not changed by
sign-in alone. Editing defaults to keeping saved authentication; switching modes
replaces it. Saved headers and tokens are not displayed in the manager. New
connections start without tool grants.

The editor reports **Applied** only after the live gateway verifies the saved
policy. If a conflict or timeout leaves an apply unconfirmed, reload saved policy
before retrying; a lost response does not mean the write was undone. Changes
survive a gateway restart and `update`; `rollback` still restores the original
provider files and stops the managed gateways. A running older gateway without
manager support requires a separate `kz-codemode update`; the editor never updates
or starts a gateway. Keep the temporary browser link private and close the editor's
listener with Ctrl+C in the terminal that launched it.

`doctor` checks migration and gateway readiness. `rollback` restores backed-up
originals when the managed files have not changed; reconnect MCP clients after
migration or rollback. The private managed directory contains backups and
credentials; do not share it.

Managed operations coordinate with a private advisory lock and check provider
contents immediately before replacement. Detected external edits are preserved
as conflicts. A writer that ignores the lock can still write between the final
check and rename: the filesystem does not provide a portable atomic
compare-and-replace operation. The lock does not protect noncooperating writers.

## OAuth for managed upstreams

Create an operator-authored YAML mapping, without credentials. `source` is the
realpath of a discovered provider file; `scope` is the exact JSON path to its
server map (for a top-level OMP/Claude file, `[mcpServers]`). The resource must
match the existing HTTP upstream URL. List each separately hosted authorization
server origin explicitly in `trustedOrigins`; only the resource origin and those
origins are allowed for SDK discovery, registration and token requests. Remote
origins must use HTTPS; loopback HTTP is allowed for explicit local fixtures.
Redirects are rejected, and DNS resolution is not pinned. Changing the trust list
creates a separate credential-store identity and requires login again.
OAuth cannot be combined with a static
`Authorization` header. Unsupported provider-native auth fields are rejected.

```yaml
version: 1
upstreams:
  - source: /absolute/real/path/to/mcp.json
    scope: [mcpServers]
    server: example
    resource: https://example.com/mcp
    profile: example-user
    trustedOrigins: [https://login.example.com]
```

Authenticate before setup; use the same source, scope and server selector for
`status` and `logout`. For project sources, repeat `--project /path/to/project`
with both auth and setup commands. The selector scope is a JSON array. Auth
commands discover only their selected `--source` file.

```sh
kz-codemode auth login --auth-config ./auth.yaml --source /absolute/real/path/to/mcp.json --scope '["mcpServers"]' --server example
kz-codemode auth status --auth-config ./auth.yaml --source /absolute/real/path/to/mcp.json --scope '["mcpServers"]' --server example
kz-codemode setup --dry-run --auth-config ./auth.yaml
kz-codemode setup --auth-config ./auth.yaml --acknowledge-closed-writers --allow-read example:read_tool --read-probe '{"server":"example","tool":"read_tool","arguments":{}}'
```

The same selector works after migration and rollback. Setup retains the validated
nonsecret mapping in its private mutable managed directory; modifying the mapping
or migrated provider file causes validation to fail closed.

Replace `login` with `logout` to revoke locally stored credentials. The SDK
supports authorization-code with PKCE, metadata discovery, dynamic client
registration and refresh-token grants. Browser authorization occurs only for
explicit login. Credentials are stored privately in `~/.kz-codemode/oauth`,
outside installed releases; the gateway configuration holds references, not
tokens. The local provider-to-gateway bearer is separate from upstream OAuth.
No OS Keychain integration, provider-cache import or live vendor consent has
been verified.

## Start

Requires Node 22 and pnpm. Install with `corepack pnpm install`, build with `corepack pnpm build`, test with `corepack pnpm test`.
The root test lifecycle installs sandbox dependencies from `sandbox/package-lock.json`
with `npm ci` before building, so QuickJS regression tests need no separate local install.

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

`execute` is registered only when the operator sets `KZ_SANDBOX_IMAGE` (and optionally pins `KZ_SANDBOX_IMAGE_ID`) and the isolation gate passes a live probe at startup. Docker Engine on Ubuntu 24.04 x86-64 uses the `linux/amd64` profile; the `linux/arm64` profile remains supported. The Linux Docker daemon and image must use the same architecture. Without a configured image or a passing gate, `execute` is omitted from discovery, direct calls fail closed, and code is never run without isolation — there is no fallback. Build the native image from `sandbox/` (pinned `node` base digest and `quickjs-emscripten` 0.32.0):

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

Caught tool errors expose `message` (upstream text when present), `code`, `callId`,
and `details` with text `content` and optional `structuredContent`. `_meta`, non-text
content and host stacks are omitted. Treat upstream diagnostics as potentially
sensitive: return only what is needed. Trace and warnings retain generic messages,
not upstream content. Uncaught tool errors retain the same diagnostics in the final
execution error. Rebuild the sandbox image to apply changes to its error bridge.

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
