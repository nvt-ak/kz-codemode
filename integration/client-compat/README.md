# T08 client-compatibility harness

Deterministic synthetic fixtures + runners used to verify pinned Claude Code
and Codex against the shipped gateway. Nothing here touches real user data:
fixture upstreams are stdio MCP servers invented for this harness, and every
tool call appends one line to a temp counters file (whitelisted synthetic
argument keys only). Counters are the ground truth for "denied means not
dispatched" claims.

## Files

- `fixture-upstream.mjs` — three synthetic stdio upstreams (`tasks`, `docs`,
  `graph`) selected by `FIXTURE_SERVER`, counters to `FIXTURE_COUNTERS`.
  Workflow: `get_task → search_docs + find_components → read_doc + get_impact
  + get_tests`. `read_doc(DOC-MISSING)` returns `isError: true`; `graph`
  tools return `structuredContent`/`_meta` for fidelity checks.
- `harness.mjs` — temp workspace, generated gateway YAML, CLI gateway child
  process (real `dist/cli.js serve`, SIGHUP policy reload), counter reads,
  version recording.
- `probe.mjs` — **model-free**. Drives the shipped CLI gateway via the MCP
  SDK (discovery, execute bundle, preflight deny ×2, dynamic deny, native
  parity, same-session SIGHUP rerun, caught-error warnings, oversized
  output, degraded policy, unavailable-runtime gateway) plus model-free
  client transport probes: Claude `mcp list` health-check under a temp
  `CLAUDE_CONFIG_DIR`, Codex `mcp get/list` shape under a temp `CODEX_HOME`.
  This is harness validation, **not** real-client evidence.

  ```sh
  npm run build
  node integration/client-compat/probe.mjs
  ```

- `run-clients.mjs` — **model-billed**. Real Claude Code (`-p --input-format
  stream-json`, one process across discovery phases so SIGHUP happens
  mid-session) and Codex (`exec` + `exec resume`, same agent thread, new
  MCP transport session per invocation by design). Phases: happy execute,
  preflight deny (operator SIGHUP between turns), grant + fresh rerun,
  caught-error warnings, oversized output, native allow/deny, unavailable
  runtime. Requires explicit approval:

  ```sh
  KZ_CLIENT_COMPAT_BILLED_OK=1 node integration/client-compat/run-clients.mjs --confirm-billed --client both
  ```

  Client config isolation: Claude gets an ephemeral `--mcp-config` file +
  `--strict-mcp-config` (default auth store retained; a temp
  `CLAUDE_CONFIG_DIR` has no login), built-in tools disabled, session
  persistence off. Codex runs under a temp `CODEX_HOME` whose `config.toml`
  copies only whitelisted provider/model fields from the user config
  (bearer-token fields and all `mcp_servers` entries excluded; `auth.json`
  symlinked, not copied), plus the kz server via `-c`, read-only sandbox.
  (`--ignore-user-config` fails auth against the configured gateway on
  this machine, and `-c ...enabled=false` overrides corrupt
  app/plugin-internal MCP entries — both recorded in T08 evidence.) No
  user MCP config is modified. Transcripts are parsed in memory and
  discarded; only a redacted summary (phase checks, counter deltas, model
  ids, cost/usage) lands in `results/<timestamp>.json`.

## Endpoint truth exercised

Gateway binds `127.0.0.1`, serves only `/mcp`; `/mcp?codemode=false` is
native mode. The mode is locked per MCP session (a session id presented
with the other mode is rejected), so switching modes always means a new
client session. `execute` appears in `tools/list` only when the sandbox
gate passed at gateway startup; without `KZ_SANDBOX_IMAGE` it is absent and
direct calls fail closed.
