---
id: T05
status: in_progress
depends_on: [T04]
requirements: [R1, R2, R5, R10]
---
# T05 — Containerized QuickJS runtime candidate

## Goal and GAP

Cần runtime local cho JavaScript không tin cậy mà không cấp Node/fs/process/network/credentials. Implement ứng viên QuickJS/WASM trong one-shot container nhưng chưa tuyên bố isolation gate đạt.

## Scope and files

New `src/execution/runner.ts`, `src/execution/container.ts`, dedicated `sandbox/` directory (Dockerfile, package.json, runner.js), tests (`src/execution/container.test.ts`). Pinned exact QuickJS package (`quickjs-emscripten` 0.32.0, MIT) and base image digest (`node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498`).

## Work checklist

- [x] Spike async host-call bridge: await, Promise.all, branch/loop/try-catch; document supported JS/API subset.
- [ ] Build non-root one-shot image with read-only root, network none, no host mounts/credentials/socket, dropped capabilities, no-new-privileges.
- [ ] Only minimal data IPC endpoint made available; no Docker socket or gateway process access.
- [x] CPU/memory/PID/output/wall/cleanup limits; QuickJS interrupt/memory limits add defense in depth.
- [ ] Per-execution fresh container; deterministic cleanup on success/failure/cancel/gateway shutdown; orphan detection.
- [ ] Availability/host-profile probe must verify the required execution profile and fail closed; Docker client availability alone is insufficient.
- [x] Pin dependency, lockfile, image base digest; record licenses, integrity/provenance and update procedure.
- [ ] Execute remains unregistered/disabled until T06 passes.

## Verification and acceptance

- [ ] Positive sequential, parallel and catch behavior through real container+broker.
- [ ] Hard loop, memory bomb, result flood hit correct limits and container removed.
- [ ] No direct network, host fs, process/module/env access via supported JS surface.
- [ ] Gateway restart/kill and container crash do not leave reusable authority or orphan beyond cleanup detector.
- [ ] Cold-start/runtime overhead measured, not yet compared as final benchmark.

## Handoff

T06 adversarially verifies supported profiles; T07 cannot enable execute based only on this task passing functional tests. T05 status is `implemented`, pending independent security and TypeScript review.

## Evidence

- **RED phase:** Initial state had no container runner (`src/execution/container.ts`, `src/execution/runner.ts` and `sandbox/` did not exist). Attempts to execute untrusted JS resulted in missing runtime errors.
- **GREEN phase:** Implemented `sandbox/` (Dockerfile with pinned `node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498`, `quickjs-emscripten` 0.32.0 MIT), `src/execution/container.ts`, `src/execution/runner.ts`, and unit tests.
- **Profile probe:** `probeContainerRuntime()` successfully detects Docker availability and runtime profile, throwing `TRANSPORT_ERROR` without insecure fallback when unavailable.
- **Strict TypeScript:** Compiled successfully with strict mode (`no-any` / strict types).
- **Unsupported profiles:** Environments without Docker daemon or where container execution lacks unprivileged capability flags fall back to unavailable status (no insecure fallback).

## Risks / blockers

Container security differs between Docker Desktop macOS and Docker Engine Linux. QuickJS maintainers do not make this a complete OS security boundary; image/runtime compromise remains in threat model. T06 must verify isolation before T07 enablement.

**Prior-instance cleanup blocker:** Discovery of stale labeled containers may be read-only, but deleting containers from previous sessions or other instances is disabled until an operator explicitly authorizes the exact cleanup scope. Approval to run Docker builds and tests does not authorize deleting pre-existing workloads.
