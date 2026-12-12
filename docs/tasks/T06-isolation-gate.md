---
id: T06
status: todo
depends_on: [T05]
requirements: [R5, R10, S5]
---
# T06 — Isolation verification gate

## Goal and GAP

Chứng minh boundary trong threat model và supported host profile trước khi agent có thể execute generated code. Container flags hoặc functional test pass đơn lẻ không phải chứng nhận an toàn.

## Scope and files

Adversarial runner/protocol tests, evidence report, `docs/security-model.md`, ADR 004 evidence reference. Không mở rộng sang remote/multi-user hoặc hạ R5 khi test fail.

## Work checklist

- [ ] Ghi assets/trust boundaries: gateway creds/upstreams, host filesystem, Docker daemon, untrusted source, upstream output.
- [ ] Ghi exact supported OS/architecture/runtime/image/QuickJS versions và residual risks.
- [ ] Test filesystem/network/process/env/module access; verify host canary không bị đọc/ghi.
- [ ] Test broker spoofing/replay/malformed/deep/oversized messages và tool identity confusion.
- [ ] Test synchronous loops, promise/microtask flood, memory/output/trace floods và parallel execution aggregate limits.
- [ ] Test gateway disconnect/shutdown, runtime crash, cancel/timeout races và orphan cleanup.
- [ ] Unknown/unsupported profile fail closed; image/config mismatch không được dùng evidence profile khác.
- [ ] Record pass/fail/raw evidence; nếu boundary không đáp ứng R5 giữ execute disabled hoặc escalate runtime design, không fallback thiếu isolation.

## Verification and acceptance

- [ ] All mandatory cases có expected/observed result và reproducible check.
- [ ] Profile gate kiểm tra được tự động ở startup/execution; không chỉ boolean operator tự nhận an toàn.
- [ ] Evidence review chỉ kết luận phạm vi đã test, không blanket production-safe.
- [ ] Failed cases được giữ và giải quyết hoặc ghi blocker; không đánh dấu verified với skipped mandatory test.

## Handoff

T07 nhận approved profile/gate API. T10 cập nhật ADR chỉ khi có evidence. Nếu unsupported host, phần policy/native vẫn có thể dùng nhưng execute unavailable.

## Evidence

Chưa chạy isolation tests; không có profile approved.

## Risks / blockers

Không thể chứng minh mọi engine/kernel escape bằng test suite; phải ghi threat model, runtime maintenance và residual risk rõ ràng.
