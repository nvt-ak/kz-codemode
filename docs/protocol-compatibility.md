# Protocol compatibility

## Pinned snapshot (quan sát 2026-12-14, máy phát triển)

| Thành phần | Giá trị đã ghi | Ghi chú |
| --- | --- | --- |
| Claude Code | `2.1.332` (`claude --version`) | Qua gateway công ty cấu hình trong user settings (`room-lead` alias); xem Blocker bên dưới |
| Codex CLI | `0.166.0` (`codex --version`, standalone aarch64) | Qua cùng gateway công ty (`/v1/responses`) |
| MCP SDK | client/server `2.5.0`, node `2.1.2` | Từ `package.json`; không tự chứng minh tương thích mọi client |
| Node / Docker | Node `v22.23.4`; Docker Server `29.8.2` `linux/aarch64` | Host macOS `arm64` |
| Sandbox image | `kz-codemode-sandbox:latest` = `sha256:52e21793a622…` | Profile gate `docker-linux-arm64-quickjs-0.32.0` |
| Gateway | `0.1.0`, bind `127.0.0.1:20219` mặc định | Xem endpoint bên dưới |

Đây là các phiên bản quan sát tại thời điểm đo, không phải cam kết hỗ trợ mọi phiên bản trước/sau. T09 phải dùng đúng các client/model đã ghi ở lần chạy thành công tiếp theo và ghi lại model id thực tế từ output của client.

## Endpoint và mode (nguồn sự thật: `src/gateway.ts`)

- Chỉ phục vụ path `/mcp` trên loopback; Host/Origin không phải localhost bị từ chối. Gateway không xác thực inbound, không hỗ trợ OAuth với client.
- `/mcp` (discovery): tools `search`, `describe`, và `execute` **chỉ khi** isolation gate đạt lúc khởi động gateway. Thiếu `KZ_SANDBOX_IMAGE` hoặc gate fail thì `execute` vắng mặt khỏi `tools/list`, gọi trực tiếp fail-closed, không fallback.
- `/mcp?codemode=false` (native): expose upstream tools với tên hash ổn định `t_<sha256(server,tool)>`, chịu cùng policy allowlist như execute (default deny).
- **Mode bị khóa theo MCP session**: session id tạo ở một mode mà gửi sang mode còn lại bị `404`. Đổi mode luôn cần session/client mới.
- Chỉ proxy tools; không proxy resources/prompts, elicitation hay sampling. Không tuyên bố tương thích mọi MCP feature/protocol version.

## Hành vi đã kiểm chứng

Tầng SDK qua CLI gateway thật (`integration/client-compat/probe.mjs`, model-free, 21 checks): discovery có permission state; `execute` trả bundle đúng qua 3 upstream với counters khớp từng tool một lần; preflight báo cả hai literal bị deny kèm `configSuggestions` và không dispatch upstream; dynamic reference bị broker chặn trước dispatch; deny không bao giờ fallback native; native deny/allow dùng cùng snapshot, giữ `structuredContent`/`_meta`; SIGHUP trong cùng SDK session → rerun từ đầu thành công, counters tăng lại từ bước đầu; caught `isError` → `succeeded` kèm `warnings`; policy degraded (file invalid) → fail-closed rồi hồi phục khi sửa file + SIGHUP; gateway không sandbox → không có `execute` và không dispatch.

Tầng transport của client thật (model-free): Claude Code `claude mcp list` health-check **Connected** tới `/mcp` (initialize + tools/list do MCP client của Claude thực hiện, qua `CLAUDE_CONFIG_DIR` tạm). Codex `codex mcp get --json` xác nhận config shape `streamable_http` + URL; Codex không có lệnh connect-probe model-free nên wire-level với Codex chỉ chứng minh được ở billed run.

`execute` trả một JSON text duy nhất `{status, result?, error?, warnings?, truncations, totalBytes, trace?}` với MCP `isError=true` khi status ≠ `succeeded`. `status=succeeded` kèm `warnings` (tool lỗi đã catch) vẫn là partial result — client/model phải đọc `warnings`/`truncations`, không được suy thành complete success.

Progress chỉ được forward khi downstream gửi `progressToken`; cancellation là cooperative (abort signal tới upstream), không rollback side effect. Các hành vi này đã kiểm chứng ở tầng SDK/mock; hành vi render của từng client với progress/cancellation chưa kiểm chứng được ở billed run (xem Blocker).

## Blocker billed run (2026-12-14)

Cả hai client đều được cấu hình qua gateway công ty (`jwcsr02-gw.dev.kaopiz.com`, model alias `room-lead`/`room-supervisor`/`room-peer`). Billed attempts ngày 2026-12-14 (đã có duyệt cho synthetic-only run) đều bị gateway đó trả `503 Service temporarily unavailable: all targets were skipped by pre-dispatch filters` — kể cả một prompt đơn giản không liên quan MCP (Claude `-p` và Codex `exec` đều lỗi tương tự, 0 upstream counters). Đây là lỗi phía provider/gateway của môi trường, không phải gateway kz-codemode: probe model-free tới cùng endpoint vẫn pass. Không thay real-client evidence bằng mock; khi provider khôi phục, chạy lại đúng lệnh trong [testing](testing-benchmarks.md) và cập nhật bảng này bằng model id thực tế.

## Giới hạn đã biết

- Output cuối >256 KiB hiện fail bằng `TOOL_ERROR` kèm message assertion nội bộ của QuickJS (container teardown) thay vì `OUTPUT_LIMIT` sạch — vẫn là failure tường minh (`isError=true`, không result) nhưng code/message chưa đẹp; ghi nhận cho T10 xử lý ở sandbox runner.
- Chỉ profile Docker `linux/arm64` đã verify mới bật `execute`.
- Không authN/Z inbound, không multi-user/remote; chỉ dùng với client/upstream tin cậy trên loopback.
