# Testing và benchmarks

## Các tầng kiểm thử hiện có

1. **Unit/integration của repo** (`src/**/*.test.ts`, Node test runner, mock upstream + Docker-gated container tests): `npm test` ngày 2026-12-14 đạt **126 pass, 25 skipped, 0 fail** (25 skipped là Docker-gated khi không đặt `KZ_RUN_CONTAINER_TESTS=1`; với env đó T07 đã ghi 151 pass). Đây là bằng chứng cho các trường hợp trong source, không phải chứng nhận client thật.
2. **Probe model-free qua CLI gateway thật** (`integration/client-compat/probe.mjs`): lái gateway đã build bằng MCP SDK — discovery permission, execute bundle 3 upstream kèm counters, preflight/dynamic deny không dispatch, native parity + fidelity, SIGHUP cùng session, warnings khi caught error, oversized output fail tường minh, degraded policy fail-closed/hồi phục, gateway không sandbox không có `execute`. Kết quả 2026-12-14: **21/21 checks pass** (chạy lại exit 0). Probe này cũng gọi transport layer của client thật không tốn model: Claude `mcp list` health-check Connected; Codex `mcp get/list` đúng shape `streamable_http`. Probe không thay thế bằng chứng client thật ở tầng model.
3. **Real-client billed runs** (`integration/client-compat/run-clients.mjs`, chỉ khi có `--confirm-billed` + `KZ_CLIENT_COMPAT_BILLED_OK=1`): Claude qua một process `-p --input-format stream-json` xuyên suốt các phase (SIGHUP giữa chừng), Codex qua `exec`/`exec resume` (cùng agent thread, MCP session mới mỗi invocation). Synthetic fixture + counters là ground truth; transcript chỉ parse trong bộ nhớ, summary redacted ghi ra `integration/client-compat/results/`.

## Blocker provider ngày 2026-12-14

Billed attempts đã có duyệt synthetic-only nhưng cả hai client bị gateway công ty (`jwcsr02-gw.dev.kaopiz.com`) trả `503 ... all targets were skipped by pre-dispatch filters` cho cả prompt đơn giản không dùng MCP; Codex khi bỏ user config thì chạm `api.openai.com` bằng token của gateway và bị `401`. Model id thực tế (từ `modelUsage`/usage của billed run thành công) do đó chưa ghi được — chỉ ghi được alias cấu hình quan sát thấy (`room-lead`). Khi provider khôi phục, cách chạy lại:

```sh
npm run build
KZ_CLIENT_COMPAT_BILLED_OK=1 node integration/client-compat/run-clients.mjs --confirm-billed --client both
```

## Khoảng trống đã biết

- Billed workflow trên Claude/Codex (discovery → execute → deny → SIGHUP rerun → native → truncation/unavailable) — chờ provider, xem trên.
- Render của client thật với progress/cancellation, `_meta`, thông báo list-changed; cancellation qua client disconnect.
- Oversized final output hiện là `TOOL_ERROR` kèm assertion nội bộ của QuickJS thay vì `OUTPUT_LIMIT` sạch (vẫn fail tường minh, không thành công giả).
- Refresh/coalescing và downstream cancellation ở tầng SDK mới được cover một phần.

Chưa có số benchmark được đo (T09). Kế hoạch: dùng workload và upstream cố định, so sánh native baseline với discovery và execute trên cùng rubric correctness (gate S3 trước), đo token của tool definitions, model round trips, latency p50/p95, memory và tỷ lệ lỗi; ghi phiên bản, máy, số lần chạy, warmup, phương pháp và sai số. Không so sánh các phương thức với workload khác nhau hoặc công bố kết quả giả định.
