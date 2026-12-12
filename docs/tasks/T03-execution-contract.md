---
id: T03
status: todo
depends_on: [T02]
requirements: [R1, R2, R8, R9, R10]
---
# T03 — Execution contract and shared upstream dispatch

## Goal and GAP

Chưa có protocol để generated program gọi nhiều tools, nhận envelope có fidelity, bắt lỗi và tạo một terminal result. Định nghĩa contract trước runtime thật để tránh executor quyết định semantics sản phẩm.

## Scope and files

New `src/execution/types.ts`, `src/execution/trace.ts`, extracted `src/upstream.ts`, tests và `src/mock-upstream.ts`; refactor `src/gateway.ts` nhưng execute vẫn disabled.

## Work checklist

- [ ] Định nghĩa execute input/output, value types data-only, status terminal: succeeded/failed/blocked/timed_out/cancelled.
- [ ] Định nghĩa execution/call IDs, error taxonomy và serialized catchable error.
- [ ] Chuyển MCP `isError: true` thành exception nhưng bảo toàn bounded raw envelope cho code/trace policy.
- [ ] Shared upstream dispatcher giữ idle/hard timeout, progress, cancellation và sanitization cho native/execute.
- [ ] Định nghĩa separate quotas: calls, concurrency, per-result, aggregate intermediate, final output, trace.
- [ ] Định nghĩa warning/truncation markers; không silent truncation.
- [ ] State machine terminal-once; cancellation/timeout đóng nhận calls mới và late result không đổi terminal state.
- [ ] Không retry tự động, không claim rollback.

## Verification and acceptance

- [ ] Sequential dependency và parallel fan-out bằng fake runner/fixture.
- [ ] Caught optional `isError` tiếp tục với warning; uncaught error dừng.
- [ ] Transport/policy/timeout/cancel codes phân biệt; structuredContent/content/_meta/isError fidelity bounded.
- [ ] Race tests: cancel vs completion, timeout vs late reply, multiple failures chỉ có một terminal result.
- [ ] Quota tests mỗi loại và explicit truncation marker.
- [ ] Existing native behavior không regress sau extraction.

## Handoff

T04 implement broker trên exact protocol này. Mọi contract change sau đó phải cập nhật tests và consumers, không để runner dùng private shape.

## Evidence

Chưa triển khai.

## Risks / blockers

MCP cancellation không bảo đảm upstream rollback. `_meta` có thể chứa dữ liệu nhạy cảm; trace không mặc định copy payload.
