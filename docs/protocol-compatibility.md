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

Đây là các phiên bản quan sát tại thời điểm đo, không phải cam kết hỗ trợ mọi phiên bản trước/sau. T09 đã dùng đúng các client đã pin này và ghi lại model id thực tế từ output của client (`gpt-5.6-sol` ở tầng assistant của Claude, alias `room-lead` ở modelUsage/config) trong raw records của `bench/results/`; xem [testing-benchmarks](testing-benchmarks.md).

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

## Billed real-client verification (2026-12-14)

Cả hai pinned clients đã hoàn thành workflow đại diện qua gateway thật với synthetic fixtures và upstream counters làm bằng chứng (chi tiết từng phase trong `integration/client-compat/results/`):

- **Claude Code 2.1.332**, model thực tế `room-lead` (từ `modelUsage`), một process `claude -p --input-format stream-json` xuyên suốt phases discovery: dùng `search` **và** `describe`, một `execute` trả bundle đúng (counters đủ 6 tool), deny/SIGHUP-rerun cùng session, warnings không bị báo complete, oversized fail tường minh, native deny/allow, gateway không sandbox thì `execute` vắng mặt. Cost của run chính được ghi nhận bởi client là $0.78.
- **Codex 0.166.0**, model `room-lead` qua provider trong user config: 8/8 phases pass trong một agent thread qua `exec resume` (mỗi phase là một MCP transport session mới — khác biệt đã xác nhận thực tế, policy snapshot của gateway áp dụng ngay cho session mới), dùng `search` + `execute` (model không cần `describe` vì `search` đã trả `toolRef`/permission), native phải dùng URL mode riêng ở session mới.
- Renderer khác nhau đã quan sát: ở native `get_tests`, cả hai client đều trích `structuredContent` (`ok:true`) và có thể để trường suy từ text content thành `null` — client không làm mất dispatch, nhưng agent muốn lấy `tests` thì phải đọc text content của envelope.
- Model tự viết code có biến thiên: trong 2 lần chạy lại Claude, phase A model viết execute thiếu một số call (gateway thực thi đúng phần được gửi, counters cho thấy rõ) trong khi các phase deny/native/truncation deterministic mọi lần. Đây là hành vi của model, không phải của transport; T09 tính cả các lượt viết lại.

Cách ly config đã dùng: Claude dùng `--mcp-config` ephemeral + `--strict-mcp-config` (không ghi config gốc); Codex dùng `CODEX_HOME` tạm chỉ copy whitelist trường provider/model từ user config, symlink `auth.json`, không copy mục `mcp_servers` nào — hai cách thay thế (`--ignore-user-config` → 401 vì token là của gateway cấu hình; `-c ...enabled=false` → hỏng entry nội bộ `codex_app`/`cua_repl`) đã thử và ghi nhận thất bại trong T08 evidence.

## Giới hạn đã biết

- Output cuối >256 KiB hiện fail bằng `TOOL_ERROR` kèm message assertion nội bộ của QuickJS (container teardown) thay vì `OUTPUT_LIMIT` sạch — vẫn là failure tường minh (`isError=true`, không result). T10 quyết định giữ đây là giới hạn đã biết trong [release-checklist](release-checklist.md) thay vì sửa sandbox trong task docs: sửa sẽ đổi image digest và buộc re-qualify evidence T05/T06/T09, được xử lý ở follow-up nếu Code Mode được xét lại cho default-enable.
- Chỉ profile Docker `linux/arm64` đã verify mới bật `execute`.
- Không authN/Z inbound, không multi-user/remote; chỉ dùng với client/upstream tin cậy trên loopback.
