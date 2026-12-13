# Testing và benchmarks

## Các tầng kiểm thử hiện có

1. **Unit/integration của repo** (`src/**/*.test.ts`, Node test runner, mock upstream + Docker-gated container tests): `npm test` ngày 2026-12-14 đạt **126 pass, 25 skipped, 0 fail** (25 skipped là Docker-gated khi không đặt `KZ_RUN_CONTAINER_TESTS=1`; với env đó T07 đã ghi 151 pass). Đây là bằng chứng cho các trường hợp trong source, không phải chứng nhận client thật.
2. **Probe model-free qua CLI gateway thật** (`integration/client-compat/probe.mjs`): lái gateway đã build bằng MCP SDK — discovery permission, execute bundle 3 upstream kèm counters, preflight/dynamic deny không dispatch, native parity + fidelity, SIGHUP cùng session, warnings khi caught error, oversized output fail tường minh, degraded policy fail-closed/hồi phục, gateway không sandbox không có `execute`. Kết quả 2026-12-14: **21/21 checks pass** (chạy lại exit 0). Probe này cũng gọi transport layer của client thật không tốn model: Claude `mcp list` health-check Connected; Codex `mcp get/list` đúng shape `streamable_http`. Probe không thay thế bằng chứng client thật ở tầng model.
3. **Real-client billed runs** (`integration/client-compat/run-clients.mjs`, chỉ khi có `--confirm-billed` + `KZ_CLIENT_COMPAT_BILLED_OK=1`): Claude qua một process `-p --input-format stream-json` xuyên suốt các phase (SIGHUP giữa chừng), Codex qua `exec`/`exec resume` (cùng agent thread, MCP session mới mỗi invocation). Synthetic fixture + counters là ground truth; transcript chỉ parse trong bộ nhớ, summary redacted ghi ra `integration/client-compat/results/`.

## Billed real-client runs (2026-12-14)

Lần chạy đầu ngày 2026-12-14 bị provider gateway công ty trả `503 ... all targets were skipped by pre-dispatch filters` cho cả hai client (kể cả prompt không dùng MCP); gateway hồi phục sau đó. Kết quả sau hồi phục, chi tiết trong `integration/client-compat/results/`:

- **Codex** (`2026-12-13T23-42-49-539Z.json`): 8/8 phases pass, counters total 15, cùng một thread qua `exec resume`, model gateway `room-lead` (in ~1.07M input / 6.9k output tokens cộng dồn các turn — gồm cả context tích lũy khi resume).
- **Claude** (`2026-12-13T23-37-08-917Z.json`, cost ghi nhận $0.78): phases A–E và G pass; `F.native-allowed` bị checker cũ đánh fail vì kỳ vọng trường `tests` trong khi model trích từ `structuredContent` (`{"component":"COMP-A","tests":null,"ok":true}`) — dispatch được chứng minh bằng counters total = 15 đúng bằng tổng dự đoán (6+0+6+2+0+0+1), tức native call được allow đúng một lần. Checker đã sửa sau đó (chấp nhận cả hai dạng render).
- Hai lần chạy lại Claude sau đó (`...T23-44-20`, `...T23-46-15`): B–G pass mọi lần, riêng phase A có 1 lần model tự viết execute thiếu `get_impact`/`get_tests` và 1 lần thiếu các bước sau `search_docs` — counters chứng minh gateway thực thi đúng chương trình được gửi, đây là biến thiên của model khi tự viết code chứ không phải lỗi transport (T09 phải tính các lượt viết lại như vậy vào round trips).

Cách chạy lại:

```sh
npm run build
KZ_CLIENT_COMPAT_BILLED_OK=1 node integration/client-compat/run-clients.mjs --confirm-billed --client both
```

## Khoảng trống đã biết

- Render của client thật với progress/cancellation, thông báo list-changed; cancellation qua client disconnect (chưa có phase riêng).
- Codex không tự gọi `describe` trong workflow đã đo (dựa vào `search`); cần phase bắt buộc describe nếu muốn khẳng định riêng cho Codex.
- Oversized final output hiện là `TOOL_ERROR` kèm assertion nội bộ của QuickJS thay vì `OUTPUT_LIMIT` sạch (vẫn fail tường minh, không thành công giả).
- Refresh/coalescing và downstream cancellation ở tầng SDK mới được cover một phần.

Chưa có số benchmark được đo (T09). Kế hoạch: dùng workload và upstream cố định, so sánh native baseline với discovery và execute trên cùng rubric correctness (gate S3 trước), đo token của tool definitions, model round trips, latency p50/p95, memory và tỷ lệ lỗi; ghi phiên bản, máy, số lần chạy, warmup, phương pháp và sai số. Không so sánh các phương thức với workload khác nhau hoặc công bố kết quả giả định.
