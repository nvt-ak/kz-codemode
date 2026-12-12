# ADR 005: Tên ổn định và fidelity

**Trạng thái:** lựa chọn hiện tại, cần tiếp tục kiểm thử. Tên public được dẫn xuất từ cặp server/tool để tránh phụ thuộc thứ tự discovery và xung đột tên giữa server; đổi tên server hoặc tool sẽ đổi tên public. Native proxy ưu tiên giữ schema và kết quả upstream thay vì chuyển mọi output thành text. Giới hạn của SDK và đặc tả phải được kiểm thử; không cam kết bảo toàn mọi extension hay metadata ngoài phạm vi đã xác minh.
