# Protocol compatibility

Package snapshot dùng `@modelcontextprotocol/client` 2.5.0, `@modelcontextprotocol/server` 2.5.0 và `@modelcontextprotocol/node` 2.1.2. Phiên bản SDK không tự chứng minh tương thích mọi protocol version hoặc client. Không xác nhận claim về thay đổi lifecycle của protocol version 2026-07-28: cần kiểm tra đặc tả chính thức và chạy test với client/version cụ thể trước khi công bố.

Native proxy cố giữ định nghĩa tool và kết quả upstream theo khả năng SDK/schema, nhưng không tuyên bố wire-level fidelity cho mọi extension, notification, resource, prompt, elicitation, authentication hay transport. Discovery trả thông tin tìm kiếm/mô tả, không đồng nghĩa gọi tool qua endpoint đó. Tên public là hash ổn định theo cặp tên server/tool, không phải tên upstream nguyên bản; client cần discovery để ánh xạ.

Kiểm thử tương thích cần bao gồm schema lồng nhau, annotations, structured content, lỗi tool/protocol, metadata, pagination, thay đổi danh sách tool, session/cancellation và client thực. Sự tồn tại của test mock không chứng minh mọi client hoặc server MCP tương thích. Xem [testing](testing-benchmarks.md).
