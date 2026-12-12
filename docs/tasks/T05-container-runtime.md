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
- [x] Build non-root one-shot image with read-only root, network none, no host mounts/credentials/socket, dropped capabilities, no-new-privileges.
- [x] Only minimal data IPC endpoint made available; no Docker socket or gateway process access.
- [x] CPU/memory/PID/output/wall/cleanup limits; QuickJS interrupt/memory limits add defense in depth.
- [x] Per-execution fresh container; deterministic cleanup on success/failure/cancel/gateway shutdown; orphan detection.
- [x] Availability/host-profile probe must verify the required execution profile and fail closed; Docker client availability alone is insufficient.
- [x] Pin dependency, lockfile, image base digest; record licenses, integrity/provenance and update procedure.
- [x] Execute remains unregistered/disabled until T06 passes.

## Verification and acceptance

- [x] Positive sequential, parallel and catch behavior through real container+broker.
- [x] Hard loop, memory bomb, result flood hit correct limits and container removed.
- [x] No direct network, host fs, process/module/env access via supported JS surface.
- [ ] Gateway restart/kill and container crash do not leave reusable authority or orphan beyond cleanup detector. Graceful owned-container shutdown is tested; production restart/SIGKILL detection remains unverified.
- [x] Cold-start/runtime overhead measured, not yet compared as final benchmark.

## Handoff

T06 adversarially verifies supported profiles; T07 cannot enable execute based only on this task passing functional tests. T05 remains `in_progress` until restart/SIGKILL orphan-detection evidence matches the checked acceptance claim. Functional container-runtime tests pass, but this task does not approve the isolation profile.

## Evidence

- **RED phase:** Initial state had no container runner (`src/execution/container.ts`, `src/execution/runner.ts` and `sandbox/` did not exist). Attempts to execute untrusted JS resulted in missing runtime errors.
- **GREEN phase:** Implemented `sandbox/` (Dockerfile with pinned `node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498`, `quickjs-emscripten` 0.32.0 MIT), `src/execution/container.ts`, `src/execution/runner.ts`, and unit tests.
- **Profile probe:** `probeContainerRuntime()` and `probeContainerRuntime("kz-codemode-sandbox:latest")` (`probeProfile`) successfully detect Docker availability and verify the hardened execution profile (`--network none`, `--read-only`, `--tmpfs /tmp:rw,noexec,nosuid,size=64m`, `--user 1000:1000`, `--cap-drop ALL`, `--security-opt no-new-privileges=true`, `--pids-limit 64`, `--memory`, `--cpus 1.0`), throwing/failing closed without insecure fallback when unavailable.
- **Image rebuild & real Docker verification (2026-12-12):** Rebuilt `kz-codemode-sandbox:latest` (`sha256:b0311068...`) from `sandbox/` on Docker `29.8.2` (macOS OrbStack) so `sandbox/runner.js` inside the image matches current `maxPendingCalls` enforcement. Ran `KZ_RUN_CONTAINER_TESTS=1 KZ_SANDBOX_IMAGE=kz-codemode-sandbox:latest npm test`: **98/98 passed, 0 failed, 0 skipped** (including all 8 `container-integration.test.ts` and 9 `runner-integration.test.ts` tests, plus `ContainerRuntime.closeAll` cleanup test). Warm-image startup sample measured `291.9 ms`. Verified `docker ps -a --filter label=kz-codemode.sandbox=true` returned 0 remaining containers.
- **Independent Security & TypeScript reviews:** Two independent review subagents audited the implementation (`PASS WITH NOTES`); subsequent hardening wired `ContainerRuntime` into `runInContainer`/`executeCode`, enforced cumulative `stdoutTotalBytes` cap against newline-delimited floods, used authoritative `options.executionId`, added `--memory-swap` cap, guarded `createOwnedContainer` `JSON.parse`, failed closed on protocol-less exit `0`, removed `as any` casts in `runner.ts`, and verified container removal on memory/flood tests. Remaining adversarial edge cases (newline stdout flood, `executionId` spoofing, non-string `mcp.call` args, Linux Docker Engine parity) are handed off to T06.
- **Historical execute-disabled checkpoint:** At the original T05 checkpoint, `executeCode` / `runInContainer` were not registered. Current HEAD contains later T07 opt-in wiring; this is not T05 acceptance evidence.
- **Strict TypeScript:** Compiled successfully with strict mode (`no-any` / strict types).
- **Continuation hardening (2026-12-12, RED→GREEN):** Added deterministic regressions and fixes for post-terminal IPC admission, split UTF-8 stream decoding, raw-byte stdout/stderr accounting, strict terminal/call protocol validation, pre-Docker argument serialization, shutdown during in-flight create recovery, retryable runtime-close failures, and consistent timeout/cancel state/trace outcomes. `npm test`: **118 passed, 0 failed, 24 skipped**. Focused real-Docker T05 suite: **48 passed, 0 failed, 0 skipped**, with no labeled containers remaining. Cleanup attempts now deduplicate while in flight, retry after rejection through `ContainerRuntime.closeAll()`, retain failed owned handles, and verify cleanup after unexpected post-ownership failures.
- **Known unrelated integration gap:** The broader execute/gateway Docker test remains outside this T05 runtime unit and currently exposes later-layer upstream dispatch wiring (`gateway.ts` records the server name as `original.name`, so an execution call for `alpha.lookup` is forwarded as tool `alpha`). Track under T07 rather than weakening T05 protocol validation. Full Docker suite before the final cleanup-recovery additions: **141 passed, 1 failed, 0 skipped**; the sole failure is that gateway end-to-end test.
- **Unsupported profiles:** Environments without Docker daemon or where container execution lacks unprivileged capability flags fall back to unavailable status (no insecure fallback).

## Risks / blockers

Container security differs between Docker Desktop macOS and Docker Engine Linux. QuickJS maintainers do not make this a complete OS security boundary; image/runtime compromise remains in threat model. T06 must verify isolation before T07 enablement.

**Prior-instance cleanup blocker:** Discovery of stale labeled containers may be read-only, but deleting containers from previous sessions or other instances is disabled until an operator explicitly authorizes the exact cleanup scope. Approval to run Docker builds and tests does not authorize deleting pre-existing workloads.
