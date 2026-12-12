# Security model

## Hiện tại: local trust, không phải security boundary

Gateway không xác thực, phân quyền, phân biệt principal hay hỗ trợ nhiều tenant. Bất kỳ process cục bộ nào kết nối được có thể gọi native tool với toàn bộ quyền upstream. Loopback, Host/Origin validation giảm một số đường truy cập ngoài ý muốn, không thay thế authentication; không expose gateway ra mạng hoặc dùng trên máy có người dùng không tin cậy. Không có execute hay sandbox.

Cấu hình stdio chạy command với quyền OS của gateway; HTTP upstream có thể nhận headers và thực hiện hành động với quyền riêng. Chỉ dùng server, config và client tin cậy. Endpoint HTTP do người vận hành cấu hình không có SSRF policy toàn diện. Timeout/cancellation không đảm bảo side effect upstream đã dừng. Không đặt secrets thật trong ví dụ, log hay version control. Preview redacts một số trường, không phải công cụ khử mọi dữ liệu nhạy cảm.

Child environment và thời hạn request được giới hạn như [configuration](configuration.md); `PATH` và các biến được chọn vẫn có thể nhạy cảm. Không coi các giới hạn này là isolation.

## Yêu cầu mục tiêu, chưa có

Threat model cần bao gồm client ác ý, prompt/tool injection, upstream bị xâm nhập, secret exfiltration, SSRF và thao tác phá hoại. Trước triển khai execute cần xác thực principal, policy theo tool và dữ liệu, phê duyệt theo từng lệnh gọi nhạy cảm, cô lập thực thi, hạn chế filesystem/network/egress, audit có redaction và giới hạn tài nguyên. Cần kiểm tra DNS rebinding, redirect và địa chỉ nội bộ cho SSRF; không tuyên bố một policy an toàn khi chưa có implementation và test.
