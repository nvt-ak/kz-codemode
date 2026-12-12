# Client migration

Đây là quy trình thủ công, không phải tính năng tự sửa client. Chỉ thực hiện với upstream và client tin cậy; gateway không xác thực người gọi.

1. Sao lưu cấu hình Codex và Claude Code vào nơi riêng tư. Ghi lại scope và cách khôi phục. Không đưa config/secret vào issue hoặc repository.
2. Chạy import preview riêng cho từng file cần chuyển theo [CLI](configuration.md). Preview không chạy command và không ghi cấu hình. Xem warnings, khôi phục arguments và giá trị đã redaction trong một YAML gateway riêng; xử lý trùng tên server thủ công. Không coi placeholder là secret interpolation.
3. Validate YAML, kiểm tra command, URL, quyền, environment và khởi động gateway. Xác nhận hoạt động trước khi đổi client.
4. Theo tài liệu và phiên bản client của bạn, cấu hình Codex và Claude Code trỏ đến endpoint loopback phù hợp: `/mcp` cho discovery hoặc `/mcp?codemode=false` cho native tools. Xác nhận transport Streamable HTTP và khả năng auth của client trong môi trường thực tế; không giả định gateway hỗ trợ OAuth hay xác thực inbound. Giữ bản sao cấu hình cũ.
5. Kiểm tra catalog, schema và một thao tác an toàn trên từng client. Nếu không đạt, dừng gateway, khôi phục backup client và xác minh kết nối trực tiếp cũ.

Việc chỉnh một client không tự chỉnh client còn lại. Runtime gateway không đọc lại config client; thay đổi sau import phải được áp dụng thủ công vào YAML của gateway.
