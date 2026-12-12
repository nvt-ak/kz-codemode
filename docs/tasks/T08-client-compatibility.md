---
id: T08
status: todo
depends_on: [T07]
requirements: [R7, R11, R12, S3]
---
# T08 — Claude Code and Codex compatibility

## Goal and GAP

Mock SDK tests chưa chứng minh client thật dùng được Code Mode. Verify pinned versions với actual tool discovery/results/permission workflow.

## Scope and files

Integration fixtures/scripts, `docs/protocol-compatibility.md`, `docs/client-migration.md`, `docs/testing-benchmarks.md`; redacted evidence. Không sửa user client config tự động hoặc đưa dữ liệu nội bộ ra dịch vụ ngoài chưa được phép.

## Work checklist

- [ ] Record versions/model/transport/client config và fixture upstreams; không ghi credentials.
- [ ] Connect both clients theo endpoint source thực tế; verify search/describe/execute.
- [ ] Verify unavailable runtime, denied tool, policy reload cùng session và fresh rerun.
- [ ] Verify native cùng allowlist, schema/result metadata, errors/progress/cancellation trong supported scope.
- [ ] Verify output truncation/warnings không bị client diễn giải thành complete success.
- [ ] Document migration/rollback và limitations, không claim mọi MCP feature.
- [ ] Chỉ chạy model-billed/external real-client experiments khi có quyền phù hợp; nếu chưa có credentials/approval ghi blocked thay vì fabricated evidence.

## Verification and acceptance

- [ ] Cả hai pinned clients hoàn thành representative workflow với correct bundle.
- [ ] Same-session permission workflow và native deny verified bằng upstream counters.
- [ ] Source/docs endpoint thống nhất; không lưu secret trong transcript/evidence.
- [ ] Missing access/runtime/approval được ghi blocker, không thay real-client evidence bằng mocks.

## Handoff

T09 dùng đúng supported client/model versions và workload fixture. Ghi khác biệt nếu cần adapter instruction thay vì đổi Product Contract ngầm.

## Evidence

Chưa chạy client thật.

## Risks / blockers

Client/provider sessions có thể tính phí hoặc gửi payload ra ngoài. Synthetic fixture mặc định; không dùng task/tài liệu khách hàng làm benchmark chưa được cho phép.
