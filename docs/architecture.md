# Architecture

## Hiện tại

Một process gateway cục bộ sở hữu các kết nối đến upstream được khai báo trong YAML độc lập. Codex và Claude Code có thể được cấu hình thủ công để kết nối cùng gateway; không có đồng bộ tự động với cấu hình của chúng. Khi khởi động gateway kết nối upstream, lấy catalog có phân trang; tool-list change kích hoạt refresh. Gateway bind loopback, kiểm tra Host/Origin và phục vụ Streamable HTTP.

`/mcp` cung cấp discovery `search` và `describe`; `/native` expose tool upstream để client gọi trực tiếp qua proxy. Tên public dùng hash của cặp server/tool, tránh phụ thuộc thứ tự catalog. Gateway không cung cấp execute và không biến upstream thành sandbox. Khởi động có thể chạy lệnh stdio đã cấu hình. Xem [security](security-model.md) trước khi dùng.

## Mục tiêu, chưa triển khai

Một lớp Code Mode có thể tìm tool rồi thực thi workflow, với giới hạn tài nguyên, isolation, policy và quyền riêng cho mỗi lần gọi. Thiết kế này phải giải quyết cấp quyền, egress/SSRF, cancellation và bảo toàn kết quả trước khi dùng với dữ liệu hay thao tác nhạy cảm. Không suy ra các bảo đảm đó từ prototype hiện tại hoặc dự án tham khảo.
