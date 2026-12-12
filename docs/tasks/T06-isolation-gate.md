---
id: T06
status: verified
depends_on: [T05]
requirements: [R5, R10, S5]
---
# T06 — Isolation verification gate

## Goal and GAP

Chứng minh boundary trong threat model và supported host profile trước khi agent có thể execute generated code. Container flags hoặc functional test pass đơn lẻ không phải chứng nhận an toàn.

## Scope and files

Adversarial runner/protocol tests, evidence report, `docs/security-model.md`, ADR 004 evidence reference. Không mở rộng sang remote/multi-user hoặc hạ R5 khi test fail.

## Work checklist

- [x] Ghi assets/trust boundaries: gateway creds/upstreams, host filesystem, Docker daemon, untrusted source, upstream output.
- [x] Ghi exact supported OS/architecture/runtime/image/QuickJS versions và residual risks.
- [x] Test filesystem/network/process/env/module access; verify host canary không bị đọc/ghi.
- [x] Test broker spoofing/replay/malformed/deep/oversized messages và tool identity confusion.
- [x] Test synchronous loops, promise/microtask flood, memory/output/trace floods và parallel execution aggregate limits.
- [x] Test gateway disconnect/shutdown, runtime crash, cancel/timeout races và orphan cleanup.
- [x] Unknown/unsupported profile fail closed; image/config mismatch không được dùng evidence profile khác.
- [x] Record pass/fail/raw evidence; nếu boundary không đáp ứng R5 giữ execute disabled hoặc escalate runtime design, không fallback thiếu isolation.

## Verification and acceptance

- [x] All mandatory cases có expected/observed result và reproducible check.
- [x] Profile gate kiểm tra được tự động ở startup/execution; không chỉ boolean operator tự nhận an toàn.
- [x] Evidence review chỉ kết luận phạm vi đã test, không blanket production-safe.
- [x] Failed cases được giữ và giải quyết hoặc ghi blocker; không đánh dấu verified với skipped mandatory test.

## Handoff

T07 nhận approved profile/gate API (`verifyIsolationProfileGate`, `APPROVED_SANDBOX_PROFILES` trong `src/execution/profile-gate.ts`). T10 cập nhật ADR chỉ khi có evidence. Nếu unsupported host, phần policy/native vẫn có thể dùng nhưng execute unavailable.

## Evidence

- **Profile gate API:** Implement `src/execution/profile-gate.ts` (`verifyIsolationProfileGate`) kiểm tra tự động daemon platform (`docker info`), exact `expectedImageId`, image OS/arch (`linux/arm64`) và live hardened container probe (`probeProfile`); fail closed trên mọi profile lạ/không hỗ trợ.
- **Adversarial bug catches & fixes:**
  1. Phát hiện QuickJS `vm.getString`/`vm.dump` cắt chuỗi tại NUL-byte (`"allowed\0"` -> `"allowed"`), đã sửa trong `sandbox/runner.js` bằng QuickJS `JSON.stringify` để bảo toàn `\0` và bị `CapabilityBroker` từ chối.
  2. Phát hiện `container.ts` bỏ qua frame `type: "call"` khi `tool === ""` hoặc `server === ""`, đã sửa để fail closed / forward sang `CapabilityBroker` từ chối.
- **Test run (2026-12-12):** `KZ_RUN_CONTAINER_TESTS=1 KZ_SANDBOX_IMAGE=kz-codemode-sandbox:latest npm test` -> **109/109 passed, 0 failed, 0 skipped** (bao gồm `src/execution/isolation-gate.test.ts`, `container-integration.test.ts`, `runner-integration.test.ts`). Warm-image startup sample: `395.0 ms`.
- **Environment:** Host `Darwin 27.0.0` (`arm64`), Node `v22.23.4`, Docker `29.8.2` (`linux/arm64`, OrbStack), sandbox image `sha256:4e2edf4fdb8121cb9ab4a41971b76d02c53be1ad372d664a1ad22a00361e1217`.
- **Orphan check:** `docker ps -a --filter label=kz-codemode.sandbox=true` -> 0 container tồn đọng.
- **Docs updated:** `docs/security-model.md`, `docs/adr/004-sandbox.md`.

## Risks / blockers

Không thể chứng minh mọi engine/kernel escape bằng test suite; phải ghi threat model, runtime maintenance và residual risk rõ ràng.
