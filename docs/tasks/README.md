# Code Mode implementation tasks

Nguồn yêu cầu và quyết định: [canonical plan](../plans/2026-12-12-1414-feat-readonly-code-mode-plan.md). Task files phân rã công việc và lưu tiến độ/evidence; không thay thế hoặc âm thầm đổi Product Contract.

## Status rules

- `todo`: chưa bắt đầu.
- `in_progress`: đang thực hiện, chưa đạt toàn bộ acceptance.
- `implemented`: code đã có trong canonical checkout, nhưng verification chưa đầy đủ.
- `verified`: mọi checklist bắt buộc đã đạt và có evidence cụ thể.
- `blocked`: ghi blocker và cách gỡ; không bỏ qua gate.

Chỉ đánh dấu `[x]` khi có evidence; mục không áp dụng phải ghi lý do. Không đánh dấu task verified dựa vào báo cáo worker, một commit hoặc một test suite chung không bao phủ acceptance. Evidence phải nêu command/check, kết quả, môi trường/phiên bản và hạn chế. Khi test fail, giữ nguyên kết quả thất bại và ghi cách khắc phục. Worker worktree chưa tích hợp không được coi là code đã implement trong canonical checkout.

## Task index

| ID | Task | Depends on | Status |
| --- | --- | --- | --- |
| T01 | [Policy contract và evaluator](T01-policy-contract.md) | — | verified |
| T02 | [Atomic reload và native enforcement](T02-policy-reload-native.md) | T01 | verified |
| T03 | [Execution contract và shared upstream dispatch](T03-execution-contract.md) | T02 | verified |
| T04 | [Trusted broker, quotas và cancellation](T04-capability-broker.md) | T03 | verified |
| T05 | [Containerized QuickJS runner](T05-container-runtime.md) | T04 | verified |
| T06 | [Isolation verification gate](T06-isolation-gate.md) | T05 | verified |
| T07 | [Execute API, preflight và permission workflow](T07-execute-interface.md) | T02, T04, T06 | verified |
| T08 | [Claude Code và Codex compatibility](T08-client-compatibility.md) | T07 | verified |
| T09 | [Correctness eval và benchmark](T09-benchmark.md) | T08 | verified |
| T10 | [Documentation, ADR và release decision](T10-release-gates.md) | T06, T08, T09 | verified |
| T11 | [Execute surface redesign và re-benchmark](T11-execute-surface-redesign.md) | T07, T08, T09, T10 | todo |

T11 là follow-up đổi bề mặt model-facing, giữ lõi bảo mật và đo lại theo T09; chưa đổi behavior hoặc quyết định experimental/disabled-by-default của T10. Amendment R9/surface và kill criteria nằm trong task T11.

## Requirement coverage

| Contract | Tasks accountable |
| --- | --- |
| R1–R2 orchestration, dependencies, aggregation | T03, T04, T05, T07, T09 |
| R3 permission-aware discovery | T02, T07 |
| R4 exact allowlist/default deny | T01, T02, T04, T07 |
| R5 isolation before enablement | T05, T06, T10 |
| R6 suggestions/preflight/runtime deny | T01, T04, T07 |
| R7 hot reload/same-session rerun | T02, T07, T08 |
| R8 failures/try-catch/no retry | T03, T04, T07 |
| R9 final result/warnings/trace | T03, T04, T07 |
| R10 budgets/cancellation/truncation | T03, T04, T05, T06 |
| R11 native policy parity | T02, T08 |
| R12 pinned clients/fair comparison | T08, T09 |
| S1 ≥50% model-round-trip reduction | T09 |
| S2 ≥30% intermediate-token reduction | T09 |
| S3 equivalent correctness | T08, T09 |
| S4 p50/p95 latency and errors | T09 |
| S5 trace/no forbidden dispatch/isolation gate | T02, T04, T06, T07, T10 |

## Baseline evidence

Trước triển khai ngày 2026-12-12: `npm test` đạt 8/8 tests; Docker daemon trả server version `29.8.2`. Đây không phải evidence của tính năng Code Mode hoặc isolation. Chưa build image, chưa chạy generated code, chưa chạy real-client benchmark.

Một worker đã được giao Unit 1 trong worktree riêng trước khi yêu cầu phân rã tasks xuất hiện. Đã yêu cầu dừng ở boundary an toàn; chỉ cập nhật trạng thái T01/T02 sau khi nhận báo cáo và kiểm tra actual diff.

## Update protocol

1. Đọc task và dependencies trước khi chỉnh code; đối chiếu source hiện tại.
2. Ghi trạng thái `in_progress`, lựa chọn evidence và baseline trước khi đổi behavior.
3. Cập nhật checklist theo actual changes; task lệch phạm vi phải ghi GAP và đối chiếu canonical plan.
4. Chỉ `implemented` sau khi code đã tích hợp; chỉ `verified` khi toàn bộ acceptance có evidence.
5. Cập nhật cả task file và index; ghi unresolved blockers rõ ràng. Không tự commit/push/PR.
