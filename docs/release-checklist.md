# Release checklist và quyết định phát hành (T10)

Quyết định ngày 2026-12-14, áp dụng cho branch `feat/readonly-code-mode` tại git `c5fc665` + thay đổi T09/T10 (worktree dirty khi đo; xem từng report để biết commit tại thời điểm chạy).

## Quyết định

**Không bật Code Mode theo mặc định.** `execute` được giữ ở trạng thái **experimental, opt-in thủ công** trên đúng supported profile đã verify (`docker-linux-arm64-quickjs-0.32.0`), vì các gate bảo mật/correctness/client đạt trong threat model cục bộ nhưng **outcome gates S1 và S2 fail ở cả hai tier (model-free và billed) và cả hai client** (T09). Không có bằng chứng nào trong release này tuyên bố production-safe, remote hay đa người dùng.

Vận hành mặc định an toàn nhất: **không đặt `KZ_SANDBOX_IMAGE`** khi khởi động gateway. Khi không đặt biến này (hoặc isolation gate không đạt), gateway phục vụ discovery + native với cùng policy, `execute` không xuất hiện trong `tools/list`, gọi trực tiếp fail-closed và không có fallback chạy code ngoài sandbox.

## Release matrix

| Gate | Verdict | Evidence chính | Ghi chú |
| --- | --- | --- | --- |
| Policy: default deny, exact allowlist, invalid reload fail-closed, native parity (R4/R6/R11) | **pass** | [T01](tasks/T01-policy-contract.md), [T02](tasks/T02-policy-reload-native.md); `src/policy.test.ts`; probe: preflight báo cả 2 literal bị deny + `configSuggestions` và dispatch 0, dynamic deny tại broker, native deny/allow cùng snapshot, degraded fail-closed rồi hồi phục (`integration/client-compat/probe.mjs` 21/21) | Revoke qua SIGHUP áp dụng cho dispatch mới ở cả native/execute; call đã dispatch không bị thu hồi (best-effort, không rollback). |
| Isolation (R5): supported profile / fail-closed ngoài profile | **pass (chỉ trên supported profile)** | [T06](tasks/T06-isolation-gate.md); `src/execution/profile-gate.ts`, `src/execution/isolation-gate.test.ts`; [security-model](security-model.md) (profile `docker-linux-arm64-quickjs-0.32.0`, image `sha256:52e21793…`) | Ngoài profile (amd64/Windows/daemon vắng/image mismatch/probe fail): `execute` unavailable — đây là hành vi đúng, không phải lỗi. Không fallback không an toàn. |
| Execution correctness/fidelity/quotas/cancellation/terminal-once (R1/R2/R8/R9/R10) | **pass\*** | `src/execution/*.test.ts` (broker, preflight, runner-terminal, container lifecycle); [T07](tasks/T07-execute-interface.md); probe: bundle đúng 3 upstream, caught `isError` → warning không complete giả, degraded blocked | \*Giới hạn đã biết: final output >256 KiB fail bằng `TOOL_ERROR` kèm assertion nội bộ của QuickJS thay vì `OUTPUT_LIMIT` sạch (vẫn fail tường minh, không có result). Chặn mọi claim “error taxonomy sạch”, không chặn trạng thái experimental/disabled. Sửa defect này đổi image digest, buộc re-qualify T05/T06/T09 — việc của follow-up, không phải T10. |
| Client compatibility pinned (R12) | **pass** | [T08](tasks/T08-client-compatibility.md); `integration/client-compat/results/` (Claude Code 2.1.332, Codex 0.166.0, counters làm ground truth); [protocol-compatibility](protocol-compatibility.md) | Progress/cancellation/list-changed ở tầng render client thật chưa có phase riêng — ngoài tuyên bố. |
| S3 equivalent correctness | **pass\* (theo rule pre-register)** | [T09](tasks/T09-benchmark.md); `bench/results/report-billed-2026-12-14T01-20-45-847Z.{json,md}`; `bench/results/report-model-free-2026-12-13T23-56-45-072Z.{json,md}` | Billed: Claude Code Mode 9/9 vs native 0/9; Codex 6/9 vs 0/9. Caveat: baseline native không hoàn thành rep nào nên “equivalence” mang tính hình thức; đọc cùng limitation fixture `structuredContent` một phần trong T09. |
| S1 round-trip reduction ≥50% | **fail** | T09 reports (cả hai tier): model-free 0%; billed Claude −143%, Codex −106% | Nguyên nhân: discovery tuần tự 4–9 turns/rep của model thật + native fail sớm làm denominator sụp. Miss vững trước mọi denominator hợp lệ. |
| S2 intermediate-token reduction ≥30% | **fail** | T09 reports: model-free −33,9% proxy tokens (bytes −14,7%); billed Claude −377%, Codex −264% | Trace trong execute envelope ≈610 proxy tokens (model-free breakdown) là đòn bẩy ngược lớn nhất ở quy mô payload hiện tại. |
| S4 latency p50/p95 + error report | **pass (báo cáo tồn tại, không có ngưỡng)** | T09 reports: model-free wall p50 299,5 ms (Code Mode) vs 6 ms (native), container overhead warm ~295 ms; billed p50 54–70 s gồm model/provider latency | p95 billed với n=9 essentially là max — không dùng để tuyên bố SLA. |
| Documentation & claims | **pass** | Bộ docs được reconcile trong T10: [ADR 004](adr/004-sandbox.md), [ADR 005](adr/005-fidelity.md), [roadmap](roadmap.md), [README](../README.md), [architecture](architecture.md), [security-model](security-model.md), [operations](operations.md), [configuration](configuration.md), [client-migration](client-migration.md), [protocol-compatibility](protocol-compatibility.md), [testing-benchmarks](testing-benchmarks.md) | Mọi claim nằm trong evidence; không blank = pass. |

**Tổng hợp:** default-enable **fail** (S1/S2). Experimental opt-in trên supported profile **được phép** vì policy/isolation/execution/client gates đạt trong threat model cục bộ. Performance không bao giờ được dùng để nới lỏng isolation.

## Cách bật / tắt / rollback (đã rehearsal)

- **Bật experimental:** build image, đặt `KZ_SANDBOX_IMAGE` (và tùy chọn pin `KZ_SANDBOX_IMAGE_ID`) lúc `serve`. Gate chỉ đánh giá lúc startup; đổi env phải restart gateway. Xem [configuration](configuration.md).
- **Tắt execute (discovery/native giữ nguyên):** restart gateway **không** đặt `KZ_SANDBOX_IMAGE`. Đã rehearsal bằng `integration/release-rehearsal.mjs` (**12/12 checks pass**, chạy hai lần nhất quán ngày 2026-12-14): gateway bật → `execute` có mặt + happy execute dispatch đúng 1; restart không image → `execute` vắng khỏi `tools/list`, gọi trực tiếp fail-closed với **0 dispatch**, `search` vẫn permission-aware, native deny (dispatch 0) rồi allow sau khi cấp quyền ngay trong tiến trình đó; restart lại có image → `execute` trở lại. Lệnh chạy lại: `npm run build && node integration/release-rehearsal.mjs`.
- **Thu hồi quyền từng tool:** sửa `policy.allow` → thay file atomically → `SIGHUP`. Áp dụng cho dispatch mới ở native và execute trong cùng session; call đang chạy cancellation là best-effort, không rollback side effect. File invalid → degraded fail-closed cho mọi dispatch mới tới khi sửa + SIGHUP lại.
- **Rollback client:** dừng session; Claude `claude mcp remove kz` (hoặc bỏ file `--mcp-config` tạm), Codex xóa block/`codex mcp remove kz`, hoặc khôi phục backup; tắt gateway. Chi tiết: [client-migration](client-migration.md).
- **Clean install:** `corepack pnpm install --frozen-lockfile && corepack pnpm build && corepack pnpm test` — đã chạy tại T10: install sạch, build sạch, test **126 pass / 25 skipped / 0 fail** (25 skipped là Docker-gated khi chưa đặt `KZ_RUN_CONTAINER_TESTS=1`; với env đó evidence T06/T07 ghi nhận đạt đầy đủ), `node integration/client-compat/probe.mjs` **21/21 pass** trong lần chạy T10.

## Giới hạn đã biết (không giấu)

- Oversized final output trả `TOOL_ERROR` + assertion QuickJS thay vì `OUTPUT_LIMIT` sạch (fail tường minh, không result giả).
- Native billed 0/9 một phần do fixture `structuredContent` một phần bị client ưu tiên trích hơn text — sensitivity bằng structuredContent đầy đủ là follow-up trước khi diễn giải S3 tuyệt đối.
- Chỉ profile Docker `linux/arm64` đã verify mới bật `execute`; không authN/Z inbound, không multi-user/remote.

## Điều kiện để xét lại default-enable

1. Giảm trace/model-visible overhead và/hoặc discovery turns bằng thay đổi sản phẩm (task riêng, kèm test), rồi chạy lại benchmark cả hai tier: S3 phải đạt trên baseline hoàn thành được task, S1 ≥50% và S2 ≥30% theo denominator đã pre-register không đổi hậu nghiệm.
2. Sửa defect `OUTPUT_LIMIT` và re-qualify image (T05/T06) + benchmark liên quan.
3. Mọi thay đổi Docker/QuickJS/image digest, client version, model alias hay policy đều invalidate evidence tương ứng cho tới khi đo lại.
