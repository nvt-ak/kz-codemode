---
id: T07
status: verified
depends_on: [T02, T04, T06]
requirements: [R1, R2, R3, R4, R6, R7, R8, R9, S5]
---
# T07 — Execute interface, preflight and permission workflow

## Goal and GAP

Expose code orchestration cho agent với discovery/schema đủ rõ, nhưng không bật runtime chưa qua gate hoặc tạo auto-grant/resume.

## Scope and files

`src/gateway.ts`, new execution server/API module, preflight parser, tests, README/architecture/configuration/operations docs. Reuse broker/policy/runtime, không tạo direct MCP dispatch thứ hai.

## Work checklist

- [x] Define model-visible execute source+arguments schema và bounded final result/status/warnings/trace.
- [x] Gate availability rõ ràng theo verified profile; missing runtime không chạy fallback.
- [x] Document capability API, exact toolRef mapping và raw-envelope extraction helpers/examples.
- [x] AST preflight collects all statically known literal references, không chạy code; dynamic refs vẫn runtime-check.
- [x] Missing tools return permission IDs + exact config suggestions; never mutate policy.
- [x] Permission-aware search/describe; unknown tool/schema errors không bị return null im lặng trong execute flow.
- [x] Same-session hot reload → fresh execute reruns from start; no resume/auto-retry.
- [x] Catch errors retains warnings managed by gateway; final output excludes raw intermediate dumps.
- [x] Bound source/args/output sizes, reject unsupported serialization/invalid return explicitly.

## Verification and acceptance

- [x] One execute dependent multi-upstream flow và independent parallel branches.
- [x] Two literal denied tools reported together; computed tool denial caught at dispatch.
- [x] `try/catch` optional failure gives partial output+warning; uncaught error stops with accurate trace.
- [x] Same MCP session deny → operator allow → rerun succeeds without reconnect/restart.
- [x] No native fallback when policy denies; no credentials/args/results in default trace.
- [x] Failed/unavailable isolation gate never executes program.

## Handoff

T08 tests exact client-visible contract; T09 measures output/turns including discovery and reruns.

## Evidence

- **Pre-existing partial implementation found by GAP audit:** `execute-api.ts` (schema, quotas, gate/degraded/preflight handling), `preflight.ts` (tokenizer-based static extraction), gateway registration behind `verifyIsolationProfileGate`, and a Docker-gated end-to-end test already existed, but the file still claimed "Chưa triển khai" and the e2e failed first at its opening assertions.
- **Root-cause dispatch bug (RED→GREEN):** Gateway built per-server upstream entries with `original.name = server name`; the broker dispatched with that name, so `mcp.call("alpha","lookup",…)` was forwarded upstream as tool `alpha`. Fixed without a second dispatch path: `dispatchUpstream` accepts an explicit `toolName` (native default unchanged) and the broker always passes the policy-checked requested `(server, tool)`. Regression test records the forwarded name in `broker.test.ts`. The previously failing gateway e2e now passes end-to-end.
- **Serialization GAP (RED probe → GREEN):** Probing the real container showed silent coercion: returning a function/cyclic object yielded `succeeded` with `"[object Object]"`/source text, functions inside `mcp.call` arguments were silently dropped, and cyclic arguments corrupted container protocol (`TRANSPORT_ERROR` "Malformed container protocol message"). `sandbox/runner.js` now strict-serializes call arguments and the final result inside QuickJS (rejecting function/symbol/bigint, non-finite numbers, nested `undefined`, and cyclic data) with fatal `TOOL_ERROR` semantics consistent with malformed-call handling; top-level `undefined` return remains "succeeded without result". E2e sections assert invalid return and cyclic-args failures explicitly.
- **toolRef capability form:** `mcp.call({ server, tool }, arguments)` is implemented in the sandbox (exactly `{server, tool}` string fields; a third argument is rejected) and statically extracted by preflight in both key orders/quoting styles; dynamic refs (variables/spread) get no static pass and are broker-checked at dispatch. Tool description, README, architecture and configuration docs describe the mapping from `search`/`describe` results (`server` + `originalName`, equivalently `toolRef`) and the `mcp.text`/`mcp.json` envelope helpers.
- **Permission reporting completeness:** Preflight blocked responses list all denied literal refs together with `policyVersion` and exact `configSuggestions {policy:{allow:[…]}}` and never mutate policy; broker dispatch denials (computed refs) now carry the same exact identity + suggestion shape. Search/describe remain permission-aware and unknown describe targets / invalid search arguments surface as errors (asserted in tests), never silent `null`.
- **Gate/fail-closed:** Without `KZ_SANDBOX_IMAGE` or with an unapproved profile, `execute` is omitted from `tools/list` and direct calls return `TRANSPORT_ERROR` without creating a container; degraded policy returns `blocked`. No native fallback exists on any execute denial path (broker is the only dispatch route).
- **Hot reload:** Docker e2e proves deny → `reloadPolicy` allow → rerun succeeds in the same MCP client/session, starting from scratch; no resume/auto-retry anywhere in the execute path.
- **Trace privacy:** Default trace records contain call ids, server/tool identity, status, timings, policy version and byte counts only; e2e and broker tests assert upstream error text/secrets and results never appear in the trace, while caught `isError` tools surface once as warnings and final output contains only the program's returned value.
- **Final verification (2026-12-14):** Image rebuilt from `sandbox/` (`kz-codemode-sandbox:latest` = `sha256:52e21793a622baa4fd8c862ae0a8799d9edb4acbab4cc15ff7051f2cd71df6eb`). `npm test`: **126 passed, 0 failed, 25 skipped** (Docker-gated tests skipped without env). `KZ_RUN_CONTAINER_TESTS=1 KZ_SANDBOX_IMAGE=kz-codemode-sandbox:latest npm test`: **151 passed, 0 failed, 0 skipped**, including the multi-upstream dependent+parallel e2e, computed-denial, hot-reload rerun, invalid-return and cyclic-args sections. No labeled sandbox containers remain afterwards.

## Risks / blockers

Client result size limits và tool-list-changed behavior khác nhau; availability strategy phải được xác minh bằng clients, không suy từ SDK (T08). Supported execution profile remains `linux/arm64` Docker only; other hosts keep discovery/native but no `execute`.
