---
id: T07
status: in_progress
depends_on: [T02, T04, T06]
requirements: [R1, R2, R3, R4, R6, R7, R8, R9, S5]
---
# T07 — Execute interface, preflight and permission workflow

## Goal and GAP

Expose code orchestration cho agent với discovery/schema đủ rõ, nhưng không bật runtime chưa qua gate hoặc tạo auto-grant/resume.

## Scope and files

`src/gateway.ts`, new execution server/API module, preflight parser, tests, README/architecture/configuration/operations docs. Reuse broker/policy/runtime, không tạo direct MCP dispatch thứ hai.

## Work checklist

- [ ] Define model-visible execute source+arguments schema và bounded final result/status/warnings/trace.
- [ ] Gate availability rõ ràng theo verified profile; missing runtime không chạy fallback.
- [ ] Document capability API, exact toolRef mapping và raw-envelope extraction helpers/examples.
- [ ] AST preflight collects all statically known literal references, không chạy code; dynamic refs vẫn runtime-check.
- [ ] Missing tools return permission IDs + exact config suggestions; never mutate policy.
- [ ] Permission-aware search/describe; unknown tool/schema errors không bị return null im lặng trong execute flow.
- [ ] Same-session hot reload → fresh execute reruns from start; no resume/auto-retry.
- [ ] Catch errors retains warnings managed by gateway; final output excludes raw intermediate dumps.
- [ ] Bound source/args/output sizes, reject unsupported serialization/invalid return explicitly.

## Verification and acceptance

- [ ] One execute dependent multi-upstream flow và independent parallel branches.
- [ ] Two literal denied tools reported together; computed tool denial caught at dispatch.
- [ ] `try/catch` optional failure gives partial output+warning; uncaught error stops with accurate trace.
- [ ] Same MCP session deny → operator allow → rerun succeeds without reconnect/restart.
- [ ] No native fallback when policy denies; no credentials/args/results in default trace.
- [ ] Failed/unavailable isolation gate never executes program.

## Handoff

T08 tests exact client-visible contract; T09 measures output/turns including discovery and reruns.

## Evidence

Chưa triển khai.

## Risks / blockers

Client result size limits và tool-list-changed behavior khác nhau; availability strategy phải được xác minh bằng clients, không suy từ SDK.
