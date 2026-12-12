---
id: T02
status: verified
depends_on: [T01]
requirements: [R3, R4, R7, R11, S5]
---
# T02 — Atomic reload and native enforcement

## Goal and GAP

Native `tools/call` hiện gọi upstream không kiểm tra quyền; chưa có reload. Đóng đường vòng policy và thay quyền trong cùng MCP session mà không reconnect upstream.

## Scope and files

`src/gateway.ts`, `src/policy.ts`, `src/cli.ts` khi cần lifecycle/config path, `src/gateway.test.ts`, `src/proxy.test.ts`; configuration/operations/client-migration/security docs. Source endpoint hiện là `/mcp?codemode=false`, không phải `/native`.

## Work checklist

- [x] Ghi native fidelity baseline trước khi thêm enforcement.
- [x] Chốt file policy và ownership reload tách biệt upstream connections; không restart clients khi quyền đổi.
- [x] Read/parse/validate toàn bộ candidate trước atomic publish; version và status operator-visible.
- [x] Reload invalid/unreadable: giữ last-valid snapshot làm historical evidence nhưng fail-closed mọi dispatch mới khi degraded; không dùng snapshot cũ để tiếp tục cấp quyền.
- [x] Native dispatch dùng evaluator ngay trước upstream call; denial không gửi upstream.
- [x] Discovery trả trạng thái quyền nhưng không giả vờ bảo vệ catalog nhạy cảm.
- [x] Revoke áp dụng calls chưa dispatch; in-flight chỉ cancellation best-effort.
- [x] Dọn watcher/timers trên shutdown; handle atomic file replacement, rapid edits và overlapping reloads không publish stale revision.
- [x] Sửa tài liệu endpoint drift và hướng dẫn operator reload/same-session retry.

## Verification and acceptance

- [x] Native deny-all và allow exact đều được test bằng upstream call counters.
- [x] Same client/session: allow → revoke → deny → reallow → success; không reconnect upstream.
- [x] Invalid YAML/schema/missing file chặn calls mới; valid correction phục hồi atomically.
- [x] Hai reload đua nhau không publish bản cũ sau bản mới.
- [x] Catalog refresh thêm tool mới không tự allow; integration test xác nhận discovery thấy tool, native catalog refresh nhưng call bị deny và upstream counter giữ 0.
- [x] Native schema/result/progress/error sanitization tests vẫn pass; config fixtures cho phép đúng tools cần thiết.

## Handoff

T03/T04 dùng cùng dispatch/evaluator; không fallback native khi execute bị deny. Nêu rõ semantics degraded cho client và operator.

## Evidence

Baseline trước enforcement: `npm test` trên Node v22.23.4/npm 10.9.9: 13/13 pass, gồm native schema/result/progress/error regression. Reload theo operator signal SIGHUP đọc lại toàn bộ config path, không watcher; thay file atomically được đọc ở signal tiếp theo.

RED: `npm test` dừng ở TypeScript TS2339 vì chưa có `reloadPolicy`/`policyStatus`. Sau implementation, lần đầu 13/15 pass do thiếu explicit grants ở hai fixtures; đã thêm grants chính xác. GREEN: `npm test` 15/15 pass, không skip, gồm same-session grant/revoke/degraded/recovery và overlapping reload. Bổ sung sau implementation: `npm test` 17/17 pass; subprocess test gửi SIGHUP sau atomic rename, kiểm tra malformed/missing file, recovery và cùng session; HTTP upstream counter xác nhận deny không dispatch. Các test bổ sung này được viết sau implementation và chạy xanh ngay, không có RED riêng. Listener SIGHUP được gỡ trong nhánh SIGINT/SIGTERM; chưa có assertion độc lập về listener count. Final canonical verification: `npm test` đạt 19/19, không skips; `git diff --check` đạt. Catalog refresh characterization test dùng bounded discovery requests, không arbitrary sleep, và xác nhận denied call không tới upstream. Test bổ sung xác nhận stale failure sau newer success không làm degraded snapshot mới, invalid schema chuyển degraded và valid policy phục hồi. Đây là characterization pass ngay, không phải RED. Independent security và TypeScript/clean-code reviewers không có actionable findings. Shutdown được kiểm tra qua SIGTERM clean exit và port rebind; không trực tiếp đếm listeners. Main orchestrator đã xác minh actual source và results trước khi đánh dấu verified.

## Risks / blockers

Không dựa riêng vào một fs.watch event vì editors có thể replace file; cơ chế reload phải có test xác nhận behavior đã chọn.
