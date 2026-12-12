---
id: T02
status: todo
depends_on: [T01]
requirements: [R3, R4, R7, R11, S5]
---
# T02 — Atomic reload and native enforcement

## Goal and GAP

Native `tools/call` hiện gọi upstream không kiểm tra quyền; chưa có reload. Đóng đường vòng policy và thay quyền trong cùng MCP session mà không reconnect upstream.

## Scope and files

`src/gateway.ts`, `src/policy.ts`, `src/cli.ts` khi cần lifecycle/config path, `src/gateway.test.ts`, `src/proxy.test.ts`; configuration/operations/client-migration/security docs. Source endpoint hiện là `/mcp?codemode=false`, không phải `/native`.

## Work checklist

- [ ] Ghi native fidelity baseline trước khi thêm enforcement.
- [ ] Chốt file policy và ownership reload tách biệt upstream connections; không restart clients khi quyền đổi.
- [ ] Read/parse/validate toàn bộ candidate trước atomic publish; version và status operator-visible.
- [ ] Reload invalid/unreadable: giữ last-valid snapshot làm historical evidence nhưng fail-closed mọi dispatch mới khi degraded; không dùng snapshot cũ để tiếp tục cấp quyền.
- [ ] Native dispatch dùng evaluator ngay trước upstream call; denial không gửi upstream.
- [ ] Discovery trả trạng thái quyền nhưng không giả vờ bảo vệ catalog nhạy cảm.
- [ ] Revoke áp dụng calls chưa dispatch; in-flight chỉ cancellation best-effort.
- [ ] Dọn watcher/timers trên shutdown; handle atomic file replacement, rapid edits và overlapping reloads không publish stale revision.
- [ ] Sửa tài liệu endpoint drift và hướng dẫn operator reload/same-session retry.

## Verification and acceptance

- [ ] Native deny-all và allow exact đều được test bằng upstream call counters.
- [ ] Same client/session: allow → revoke → deny → reallow → success; không reconnect upstream.
- [ ] Invalid YAML/schema/missing file chặn calls mới; valid correction phục hồi atomically.
- [ ] Hai reload đua nhau không publish bản cũ sau bản mới; catalog refresh không tự allow tool mới.
- [ ] Native schema/result/progress/error sanitization tests vẫn pass; config fixtures cho phép đúng tools cần thiết.

## Handoff

T03/T04 dùng cùng dispatch/evaluator; không fallback native khi execute bị deny. Nêu rõ semantics degraded cho client và operator.

## Evidence

Chưa triển khai.

## Risks / blockers

Không dựa riêng vào một fs.watch event vì editors có thể replace file; cơ chế reload phải có test xác nhận behavior đã chọn.
