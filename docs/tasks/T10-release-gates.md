---
id: T10
status: verified
depends_on: [T06, T08, T09]
requirements: [R5, R11, R12, S1, S2, S3, S4, S5]
---
# T10 — Documentation, ADR and release decision

## Goal and GAP

Không biến implementation existence thành release approval. Reconcile evidence, ADR, roadmap và user claims; provide disable/rollback path.

GAP trước khi thực hiện (đã phân tích 2026-12-14): outcome T09 là S1/S2 fail cả hai tier và cả hai client nên mặc định bật Code Mode bị cấm theo handoff, nhưng ADR 004 vẫn ghi “hoãn execute”, roadmap và project brief còn nói Code Mode “chưa tồn tại”, README chưa công bố outcome benchmark, security-model còn đoạn viết như execute chưa triển khai, và chưa có release matrix/lịch sử disable-rollback rehearsal tập trung. Source xác nhận cơ chế disable thật: `execute` chỉ đăng ký khi isolation gate approved lúc startup (mặc định disabled khi không đặt `KZ_SANDBOX_IMAGE`, không fallback), tắt execute = restart gateway không đặt env; revoke policy qua SIGHUP chỉ áp dụng cho dispatch mới. Defect oversized output (`TOOL_ERROR` thay vì `OUTPUT_LIMIT` sạch, từ T08) vẫn còn — T10 quyết định ghi nhận như giới hạn đã biết chặn default-enable chứ không sửa sandbox trong task docs này (sửa sẽ đổi image digest và invalidate evidence T05/T06/T09).

## Scope and files

ADR 004, ADR 005 nếu fidelity thay đổi, roadmap, README, architecture/security/operations/configuration/client/testing docs and release checklist. Không claim production-safe ngoài threat model đã test.

## Work checklist

- [x] Link policy evidence: default deny, exact allowlist, invalid reload fail-closed, native parity. (Matrix trong `docs/release-checklist.md` dẫn T01/T02, `src/policy.test.ts`, probe 21/21.)
- [x] Link isolation evidence per supported profile; unsupported/missing runtime behavior. (T06 + profile-gate + security-model; ngoài profile là fail-closed unavailable theo thiết kế.)
- [x] Link execution correctness/fidelity/quotas/cancellation/terminal-once evidence. (Các `src/execution/*.test.ts` + T07 + probe; kèm giới hạn `TOOL_ERROR` oversized đã biết.)
- [x] Link pinned Claude Code/Codex compatibility evidence. (T08 results + protocol-compatibility.)
- [x] Link correctness/round-trip/token/latency/error benchmark raw report. (T09 model-free + billed raw/report trong `bench/results/`.)
- [x] Update ADR 004 outcome: accepted documented boundary, stronger isolation required, hoặc remain deferred. (ADR 004 cập nhật: chấp nhận ranh giới đã kiểm chứng cho experimental opt-in trên supported profile; default-enable hoãn tới khi S1/S2 đạt; ADR 005 bổ sung amendment fidelity không đổi phạm vi.)
- [x] Reconcile endpoint/config/migration/disable/rollback instructions with source. (README, architecture, security-model, operations, configuration, client-migration, protocol-compatibility, project-brief, roadmap, docs index đã đối chiếu `src/gateway.ts`/profile gate/policy reload.)
- [x] Ensure no insecure fallback and operator can disable new executions while discovery/native policy remain controlled. (Rehearsal `integration/release-rehearsal.mjs` 12/12: restart không `KZ_SANDBOX_IMAGE` → execute absent + direct call fail-closed 0 dispatch, discovery/native deny-allow nguyên vẹn; restart lại có image → execute trở lại.)
- [x] Default enable only when policy, isolation, correctness, clients, S1/S2 and docs gates all pass. (Đánh giá: S1/S2 fail → **không** default-enable; quyết định ghi trong release-checklist và ADR 004.)

## Verification and acceptance

- [x] Release matrix has pass/fail/blocked/evidence for every gate; no blank equals pass. (`docs/release-checklist.md`: 9 hàng gate có verdict + evidence; tổng hợp default-enable fail.)
- [x] Failed S1/S2 leaves Code Mode experimental/disabled by default even when secure/correct. (Vận hành mặc định không đặt `KZ_SANDBOX_IMAGE`; README/operations/configuration/release-checklist thống nhất.)
- [x] Failed isolation always leaves execute unavailable; performance never relaxes security. (Gate fail-closed lúc startup + probe no-sandbox checks; không có đường fallback trong source.)
- [x] Policy can revoke future dispatches in native/execute; in-flight behavior described best-effort. (SIGHUP reload cùng snapshot cho cả hai đường; tài liệu ghi rõ call đã dispatch không thu hồi/rollback.)
- [x] README/security claims stay within evidence; roadmap and ADR status agree. (Đã sửa các đoạn stale ở ADR 004/005, roadmap, project-brief, security-model, README; mọi tuyên bố dẫn về evidence cụ thể.)
- [x] Clean install/disable/rollback rehearsal documented on supported profile. (`pnpm install --frozen-lockfile` sạch; build sạch; `npm test` 126 pass/25 skipped/0 fail; probe 21/21; rehearsal 12/12 hai lần — tất cả trong lần chạy T10 ngày 2026-12-14.)

## Evidence

- **Release matrix + quyết định:** `docs/release-checklist.md` — 9 gates có verdict/evidence; tổng: default-enable **fail** (S1/S2), experimental opt-in trên `docker-linux-arm64-quickjs-0.32.0` được phép.
- **Rehearsal disable/rollback:** `integration/release-rehearsal.mjs` 12/12 pass (chạy 2 lần trong T10): bật → execute đúng 1 dispatch; tắt bằng restart không image → execute absent, direct fail-closed 0 dispatch, discovery permission-aware, native deny 0 dispatch rồi allow sau grant trong cùng tiến trình; bật lại → execute trở lại.
- **Fresh verification trong T10:** `corepack pnpm install --frozen-lockfile` sạch; `npm run build` sạch; `npm test` 126 pass/25 skipped/0 fail; `node integration/client-compat/probe.mjs` 21/21 (oversized vẫn `TOOL_ERROR` — defect giữ làm giới hạn đã biết chặn default-enable claim sạch, không sửa sandbox trong task docs để khỏi invalidate image evidence T05/T06/T09).
- **Docs đã reconcile:** ADR 004 (outcome mới), ADR 005 (amendment), roadmap, project-brief, README (trạng thái experimental + trace overhead), architecture, security-model (mục “đã triển khai/còn thiếu”), operations (đường tắt execute), configuration, client-migration, protocol-compatibility (T09 đã dùng model đã pin; defect có quyết định T10), testing-benchmarks (mục T10), docs index.

## Risks / blockers

Remote/multi-user authentication remains out of scope. Reads may expose sensitive data. Container/image/QuickJS upgrades invalidate relevant evidence until re-qualified.
