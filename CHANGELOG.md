# Changelog

User-visible changes are recorded here by release. Versions follow [Semantic Versioning](https://semver.org/).

## [0.1.3] - 2026-12-30

### Added

- Choose individual MCP servers to migrate during interactive setup or with repeatable `--migrate-server` arguments. Dry-run previews identify servers kept native and why.

### Fixed

- Preserve unsupported and disabled native servers, unrelated JSON and Codex TOML settings, and existing gateway entries during selective migration.
- Reject active migration reselection and precision-changing JSON edits before updating provider files, manifests or backups, including forced dry-run setup.
- Keep OAuth resource query parameters out of setup previews and escape server names in warnings.

## [0.1.2] - 2026-12-30

### Added

- Add `kz-codemode restart` to restart managed gateways and report their health.

### Fixed

- Store managed installations under `~/.kz-codemode/` on every platform and stop when a legacy installation needs manual migration.
- Allow forced setup to accept JSON formatting and `disabledServers` changes without accepting upstream configuration edits or losing the original rollback state.
- Keep `status` read-only and separate gateway health reporting from upstream diagnostics.

## [0.1.1] - 2026-12-29

### Fixed

- Publish the release tarball as a local file so npm does not treat its path as a GitHub repository.

### Documentation

- Rewrite the README around the installed `kz-codemode` command, with separate quick starts for managed setup and standalone use.

## [0.1.0] - 2026-12-29

First packaged release. Includes the local MCP gateway, managed client migration and connection editor, and experimental Code Mode.

### Added

- Local Streamable HTTP gateway for upstream stdio and HTTP MCP servers. `search` and `describe` expose the catalog and upstream schemas; native proxy mode preserves upstream result envelopes.
- Exact tool allowlists with default-deny behavior, scope-aware managed policies, and fail-closed reload on invalid configuration. Catalog refresh publishes a complete snapshot or keeps the previous one. Upstream discovery has a configurable timeout.
- Experimental `execute` for JavaScript orchestration through QuickJS in a one-shot Docker sandbox. Includes permission preflight and dispatch checks, per-call and execution limits, bounded results, and structured traces and error details. Native proxy remains available when the sandbox is disabled.
- Read-only configuration preview and managed migration of discovered client configurations. Interactive setup selects scopes and tool permissions, previews changes, and validates approved probe arguments before cutover. `doctor` checks readiness and `rollback` restores unchanged originals while preserving external edits as conflicts.
- Managed OAuth for HTTP upstreams. Operator-configured trust lists restrict origins; credential storage is scoped to the resource, profile and trust configuration. Managed setup validates the sandbox profile and pins the runtime snapshot and image.
- `kz-codemode update` upgrades all managed gateways without repeating migration or rewriting policy or credentials. Failed cutover restores previous runtimes where recovery succeeds.
- Local `kz-codemode manage` editor for tool permissions and scoped MCP connection inventory, with create, edit and remove workflows. Connection changes are revision-bound and restart/recovery is transactional for the affected scope. Manager and API improvements make connection state and controls easier to use.
- Versioned npm CLI package (`@nvt-ak/kz-codemode`) in GitHub Packages and the same installable tarball in GitHub Releases. The tag workflow requires a matching package version and changelog, and smoke-tests the CLI and its managed runtime snapshot before publishing.
- Docker sandbox support on Ubuntu 24.04 x86-64 (`linux/amd64`), alongside `linux/arm64`, without relaxing isolation. Tagged releases require the real Ubuntu Docker isolation tests to pass.

### Fixed

- Catalog and execution dispatch now use consistent tool resolution and permission checks when catalog state changes. Container shutdown and cleanup handle failed or interrupted executions without an unsafe fallback.
- Managed setup handles duplicate source paths and unsupported mappings, improves probe and timeout diagnostics, and preserves rollback state when migration or gateway startup fails.
- Manager validates the selected scope and revision before writing connections and does not report restoration until ambiguous shutdowns are reconciled.
- CLI help and setup diagnostics are clearer; sandbox failures report structured details without requiring a separate fixture install for tests.

### Limitations

- Local, single-user operation only. No authentication on the gateway or manager, remote deployment support, or multi-tenant isolation.
- `execute` remains experimental and opt-in. Only native Linux Docker `arm64` and `amd64` images with a passing startup probe are accepted. The historical arm64 benchmark missed its round-trip and token-savings targets; see the [release decision](https://github.com/nvt-ak/kz-codemode/blob/v0.1.0/docs/release-checklist.md).
- Requires Node.js 22+. Installing `fs-ext` may require native build tools. Managed setup and Code Mode require Docker; native proxy mode can run without it.
