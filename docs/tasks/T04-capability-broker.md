---
id: T04
status: verified
depends_on: [T03]
requirements: [R1, R4, R6, R8, R9, R10, S5]
---
# T04 — Trusted capability broker, quotas and cancellation

## Goal and GAP

Runtime không được giữ upstream credentials. Broker trusted phải là con đường duy nhất từ sandbox tới MCP, chống confused deputy và enforce current policy mỗi dispatch.

## Scope and files

New `src/execution/broker.ts` and protocol validators/tests (`src/execution/broker.test.ts`); `src/policy.ts`, `src/upstream.ts`, trace/state modules. Chưa cần expose execute tới client.

## Work checklist

- [x] Chọn/ghi data-only framed IPC abstraction; không deserialize executable/prototype-bearing objects.
- [x] Validate schema và byte size trước parse/dispatch và trước trả kết quả.
- [x] Bind message vào execution ID + monotonic call ID + pending call; reject unknown/duplicate/replay/late response.
- [x] Resolve exact stable identity; check current non-degraded policy ngay trước dispatch.
- [x] Enforce call/concurrency/result/aggregate/trace budgets atomically dưới concurrent calls.
- [x] Queue hoặc deny khi concurrency full theo contract; pending queue cũng có cap.
- [x] Cancellation terminal đóng bridge, abort pending best-effort và không nhận call mới.
- [x] Trace event không chứa secrets/arguments/results mặc định; có policy version và timings/status.
- [x] Permission denial có exact identity + request ID nhưng không có auto-grant.

## Verification and acceptance

- [x] Tests: forged identity, replay call ID, duplicate reply, malformed/oversized/deep payload fail closed (including own-key prototype checks).
- [x] Tests: revoke giữa hai inner calls chặn call sau; degraded policy chặn dispatch.
- [x] Tests: concurrent quota counters không oversubscribe; result/trace budgets độc lập (deterministic queue draining).
- [x] Tests: cancellation/timeout cleanup và late reply không phát terminal thứ hai.
- [x] Broker tests không cần Docker và deterministic.

## Handoff

T05 chỉ nhận bridge capability đã định nghĩa; runner không được gọi upstream trực tiếp hoặc bypass evaluator.

## Evidence

- Environment: Node.js 22, TypeScript 5.9.3, macOS Darwin 27.0.0.
- Command: `npm test`
- Results: 44/44 tests passed (GREEN). Exhaustive test suite in `src/execution/broker.test.ts` covers allowed invocation, policy revocation, public boundary serialized JSON string / Uint8Array acceptance, raw byte size checks before parse, strict `validateSafeData` without invoking getters/toJSON/functions, cycle rejection, deep nesting (> 32) bounds, malformed JSON, prototype own-key checks (`__proto__`, `constructor`, `prototype`), forged execution IDs, deterministic non-cooperative upstream late success ignoring, outbound result safety validation, concurrent quotas with fair deterministic queue draining, and multibyte/byte boundary handling. Status: implemented pending re-review.
- Architecture: Zero `any` usage, zero bracket access to internal state (clean public methods on `ExecutionStateManager`), unified cancellation state, and clean broker resource disposal (`dispose()`).
- Final canonical verification: `npm test` 45/45, strict TypeScript build and `git diff --check` pass. Security reviewer and TypeScript reviewer both returned explicit clean after serialized-only boundary, late-result handling and idempotent AbortSignal listener cleanup fixes.

## Risks / blockers

IPC transport cụ thể phải đáp ứng no-network container profile. Unix socket/bind mechanism nếu dùng phải mount tối thiểu và không mở filesystem host tùy ý.
