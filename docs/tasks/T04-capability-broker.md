---
id: T04
status: todo
depends_on: [T03]
requirements: [R1, R4, R6, R8, R9, R10, S5]
---
# T04 — Trusted capability broker, quotas and cancellation

## Goal and GAP

Runtime không được giữ upstream credentials. Broker trusted phải là con đường duy nhất từ sandbox tới MCP, chống confused deputy và enforce current policy mỗi dispatch.

## Scope and files

New `src/execution/broker.ts` and protocol validators/tests; `src/policy.ts`, `src/upstream.ts`, trace/state modules. Chưa cần expose execute tới client.

## Work checklist

- [ ] Chọn/ghi data-only framed IPC abstraction; không deserialize executable/prototype-bearing objects.
- [ ] Validate schema và byte size trước parse/dispatch và trước trả kết quả.
- [ ] Bind message vào execution ID + monotonic call ID + pending call; reject unknown/duplicate/replay/late response.
- [ ] Resolve exact stable identity; check current non-degraded policy ngay trước dispatch.
- [ ] Enforce call/concurrency/result/aggregate/trace budgets atomically dưới concurrent calls.
- [ ] Queue hoặc deny khi concurrency full theo contract; pending queue cũng có cap.
- [ ] Cancellation terminal đóng bridge, abort pending best-effort và không nhận call mới.
- [ ] Trace event không chứa secrets/arguments/results mặc định; có policy version và timings/status.
- [ ] Permission denial có exact identity + request ID nhưng không có auto-grant.

## Verification and acceptance

- [ ] Tests: forged identity, replay call ID, duplicate reply, malformed/oversized/deep payload đều fail closed.
- [ ] Tests: revoke giữa hai inner calls chặn call sau; degraded policy chặn dispatch.
- [ ] Tests: concurrent quota counters không oversubscribe; result/trace budgets độc lập.
- [ ] Tests: cancellation/timeout cleanup và late reply không phát terminal thứ hai.
- [ ] Broker tests không cần Docker và deterministic.

## Handoff

T05 chỉ nhận bridge capability đã định nghĩa; runner không được gọi upstream trực tiếp hoặc bypass evaluator.

## Evidence

Chưa triển khai.

## Risks / blockers

IPC transport cụ thể phải đáp ứng no-network container profile. Unix socket/bind mechanism nếu dùng phải mount tối thiểu và không mở filesystem host tùy ý.
