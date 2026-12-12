---
id: T10
status: todo
depends_on: [T06, T08, T09]
requirements: [R5, R11, R12, S1, S2, S3, S4, S5]
---
# T10 — Documentation, ADR and release decision

## Goal and GAP

Không biến implementation existence thành release approval. Reconcile evidence, ADR, roadmap và user claims; provide disable/rollback path.

## Scope and files

ADR 004, ADR 005 nếu fidelity thay đổi, roadmap, README, architecture/security/operations/configuration/client/testing docs and release checklist. Không claim production-safe ngoài threat model đã test.

## Work checklist

- [ ] Link policy evidence: default deny, exact allowlist, invalid reload fail-closed, native parity.
- [ ] Link isolation evidence per supported profile; unsupported/missing runtime behavior.
- [ ] Link execution correctness/fidelity/quotas/cancellation/terminal-once evidence.
- [ ] Link pinned Claude Code/Codex compatibility evidence.
- [ ] Link correctness/round-trip/token/latency/error benchmark raw report.
- [ ] Update ADR 004 outcome: accepted documented boundary, stronger isolation required, hoặc remain deferred.
- [ ] Reconcile endpoint/config/migration/disable/rollback instructions with source.
- [ ] Ensure no insecure fallback and operator can disable new executions while discovery/native policy remain controlled.
- [ ] Default enable only when policy, isolation, correctness, clients, S1/S2 and docs gates all pass.

## Verification and acceptance

- [ ] Release matrix has pass/fail/blocked/evidence for every gate; no blank equals pass.
- [ ] Failed S1/S2 leaves Code Mode experimental/disabled by default even when secure/correct.
- [ ] Failed isolation always leaves execute unavailable; performance never relaxes security.
- [ ] Policy can revoke future dispatches in native/execute; in-flight behavior described best-effort.
- [ ] README/security claims stay within evidence; roadmap and ADR status agree.
- [ ] Clean install/disable/rollback rehearsal documented on supported profile.

## Evidence

Chưa có release evidence; current state is disabled/not implemented.

## Risks / blockers

Remote/multi-user authentication remains out of scope. Reads may expose sensitive data. Container/image/QuickJS upgrades invalidate relevant evidence until re-qualified.
