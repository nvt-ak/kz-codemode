---
id: T03
status: verified
depends_on: [T02]
requirements: [R1, R2, R8, R9, R10]
---
# T03 — Execution contract and shared upstream dispatch

## Goal and GAP

Chưa có protocol để generated program gọi nhiều tools, nhận envelope có fidelity, bắt lỗi và tạo một terminal result. Định nghĩa contract trước runtime thật để tránh executor quyết định semantics sản phẩm.

## Scope and files

New `src/execution/types.ts`, `src/execution/trace.ts`, extracted `src/upstream.ts`, tests (`src/execution/execution.test.ts`, `src/upstream.test.ts`) và `src/mock-upstream.ts`; refactor `src/gateway.ts` nhưng execute vẫn disabled.

## Work checklist

- [x] Định nghĩa execute input/output, value types data-only, status terminal: succeeded/failed/blocked/timed_out/cancelled.
- [x] Định nghĩa execution/call IDs, error taxonomy và serialized catchable error.
- [x] Chuyển MCP `isError: true` thành exception nhưng bảo toàn bounded raw envelope cho code/trace policy.
- [x] Shared upstream dispatcher giữ idle/hard timeout, progress, cancellation và sanitization cho native/execute.
- [x] Định nghĩa separate quotas: calls, concurrency, per-result, aggregate intermediate, final output, trace.
- [x] Định nghĩa warning/truncation markers; không silent truncation.
- [x] State machine terminal-once; cancellation/timeout đóng nhận calls mới và late result không đổi terminal state.
- [x] Không retry tự động, không claim rollback.

## Verification and acceptance

- [x] Sequential dependency và parallel fan-out bằng fake runner/fixture.
- [x] Caught optional `isError` tiếp tục với warning; uncaught error dừng.
- [x] Transport/policy/timeout/cancel codes phân biệt; structuredContent/content/_meta/isError fidelity bounded.
- [x] Race tests: cancel vs completion, timeout vs late reply, multiple failures chỉ có một terminal result.
- [x] Quota tests mỗi loại và explicit truncation marker.
- [x] Existing native behavior không regress sau extraction.

## Handoff

T04 implement broker trên exact protocol này. Mọi contract change sau đó phải cập nhật tests và consumers, không để runner dùng private shape.

## Evidence

- Implemented `src/execution/types.ts`, `src/execution/trace.ts`, `src/execution/state.ts`, `src/upstream.ts`.
- Fixed package test discovery in `package.json` to recursively discover all compiled tests (`dist/**/*.test.js`).
- Implemented minimal framework-agnostic `ExecutionStateManager` enforcing `maxCalls`, `maxConcurrency`, `maxAggregateBytes`, `maxOutputBytes` (with exact UTF-8 multibyte accuracy), terminal-once, admission closing after terminal/cancel/timeout, and deterministic late completion rejection.
- Implemented `ExecutionTraceBuilder` enforcing `maxTraceBytes` (with exact UTF-8 multibyte accuracy), deep freezing input/output records and nested trace data against external mutations, and sealing upon finalization against arbitrary post-finalize mutations, repeated finalization, or record additions.
- Implemented `ExecutionStateManager` tracking active call IDs (`callId`), rejecting duplicate completions or unknown/unadmitted call IDs deterministically to prevent double-decrement and double-accounting, and enforcing `maxCalls`, `maxConcurrency`, `maxAggregateBytes`, and `maxOutputBytes` (with exact UTF-8 multibyte accuracy).
- Added comprehensive unit tests in `src/execution/execution.test.ts` and `src/upstream.test.ts`.
- Final canonical `npm test`: 35/35 tests passed; recursive test discovery includes nested execution tests. `git diff --check` passed.
- TypeScript strict compilation passed with zero errors or warnings.
- TDD RED evidence recorded for trace sealing/deep immutability and call-ID lifecycle; GREEN covers quotas using UTF-8 byte counts, terminal races, duplicate/unknown/interleaved complete/fail, and cancellation vs timeout.
- Independent final re-review verified deep freeze, output/trace quotas, state lifecycle and the T03/T04 boundary with no residual findings. Broker dispatch wiring remains T04.

## Risks / blockers

MCP cancellation không bảo đảm upstream rollback. `_meta` có thể chứa dữ liệu nhạy cảm; trace không mặc định copy payload.
