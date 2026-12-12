---
id: T05
status: todo
depends_on: [T04]
requirements: [R1, R2, R5, R10]
---
# T05 — Containerized QuickJS runtime candidate

## Goal and GAP

Cần runtime local cho JavaScript không tin cậy mà không cấp Node/fs/process/network/credentials. Implement ứng viên QuickJS/WASM trong one-shot container nhưng chưa tuyên bố isolation gate đạt.

## Scope and files

New `src/execution/runner.ts`, `src/execution/container.ts`, dedicated `sandbox/` image/bootstrap/package lock, tests and build docs. Pin exact QuickJS package and image digest/provenance evidence.

## Work checklist

- [ ] Spike async host-call bridge: await, Promise.all, branch/loop/try-catch; document supported JS/API subset.
- [ ] Build non-root one-shot image with read-only root, network none, no host mounts/credentials/socket, dropped capabilities, no-new-privileges.
- [ ] Only minimal data IPC endpoint made available; no Docker socket or gateway process access.
- [ ] CPU/memory/PID/output/wall/cleanup limits; QuickJS interrupt/memory limits add defense in depth.
- [ ] Per-execution fresh container; deterministic cleanup on success/failure/cancel/gateway shutdown; orphan detection.
- [ ] Availability/host-profile probe; missing Docker or failed profile means unavailable, no insecure fallback.
- [ ] Pin dependency, lockfile, image base digest; record licenses, integrity/provenance and update procedure.
- [ ] Execute remains unregistered/disabled until T06 passes.

## Verification and acceptance

- [ ] Positive sequential, parallel and catch behavior through real container+broker.
- [ ] Hard loop, memory bomb, result flood hit correct limits and container removed.
- [ ] No direct network, host fs, process/module/env access via supported JS surface.
- [ ] Gateway restart/kill and container crash do not leave reusable authority or orphan beyond cleanup detector.
- [ ] Cold-start/runtime overhead measured, not yet compared as final benchmark.

## Handoff

T06 adversarially verifies supported profiles; T07 cannot enable execute based only on this task passing functional tests.

## Evidence

Chưa triển khai. Planning research identified `quickjs-emscripten` 0.32.0 as candidate only; implementation must re-verify version, integrity and advisories before pinning.

## Risks / blockers

Container security differs between Docker Desktop macOS and Docker Engine Linux. QuickJS maintainers do not make this a complete OS security boundary; image/runtime compromise remains in threat model.
