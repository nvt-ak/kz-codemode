# Architecture

## Hiện tại

Một process gateway cục bộ sở hữu các kết nối đến upstream được khai báo trong YAML độc lập. Codex và Claude Code có thể được cấu hình thủ công để kết nối cùng gateway; không có đồng bộ tự động với cấu hình của chúng. Khi khởi động gateway kết nối upstream, lấy catalog có phân trang; tool-list change kích hoạt refresh. Gateway bind loopback, kiểm tra Host/Origin và phục vụ Streamable HTTP.

`/mcp` cung cấp discovery `search` và `describe`, cộng thêm `execute` khi sandbox được cấu hình qua môi trường (`KZ_SANDBOX_IMAGE`, tùy chọn `KZ_SANDBOX_IMAGE_ID`) và isolation profile gate đạt. `/mcp?codemode=false` expose tool upstream để client gọi trực tiếp qua proxy. Tên public dùng hash của cặp server/tool, tránh phụ thuộc thứ tự catalog. Khởi động có thể chạy lệnh stdio đã cấu hình. Xem [security](security-model.md) trước khi dùng.

Execute chạy trong container một-shot đã harden (QuickJS/WASM, network none, read-only root, non-root, cap-drop ALL, no-new-privileges, giới hạn CPU/memory/PID/output/thời gian). Code không tin cậy chỉ giao tiếp với gateway qua JSON-lines IPC tới `CapabilityBroker`: broker resolve đúng `(server, tool)`, kiểm tra policy hiện tại (kể cả degraded) ngay trước dispatch, áp quota calls/concurrency/bytes/trace và là đường duy nhất tới upstream — không có direct MCP dispatch thứ hai và không fallback native khi bị deny. Trước khi tạo container, AST preflight thu thập mọi `mcp.call` literal tĩnh (kể cả dạng `mcp.call({server, tool}, args)`) và báo cáo tất cả tool bị deny cùng config suggestion chính xác, không mutate policy; reference động được broker chặn tại dispatch. Tool error `isError: true` trở thành exception bắt được trong sandbox và được ghi thành warning; denial/malformed/quota là fatal. Mỗi lần chạy là một execution mới: hot reload policy trong cùng session cho phép rerun từ đầu, không resume/auto-retry. Khi gateway khởi động, các container labeled còn sót từ instance trước (kể cả bị SIGKILL) được phát hiện read-only và báo cáo qua `isolationStatus`, không bao giờ tự động xóa.

Profile gate (`verifyIsolationProfileGate`) kiểm tra daemon platform, image ID/OS/arch chính xác và probe trực tiếp các hardened flags; profile lạ hoặc daemon không khả dụng thì fail closed: không đăng ký `execute`, không chạy code.

Trạng thái phát hành (T10): `execute` là experimental opt-in trên profile này, không bật mặc định vì benchmark T09 chưa đạt S1/S2 — xem [release-checklist](release-checklist.md) để biết matrix đầy đủ và đường tắt/bật/rollback.

## Chưa hỗ trợ

Hỗ trợ đa người dùng/remote, auth inbound, resource/prompt proxy và profile Docker ngoài `linux/arm64` hoặc `linux/amd64`. Không suy ra các bảo đảm đó từ prototype này.
