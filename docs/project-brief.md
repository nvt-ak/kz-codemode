# Project brief

## Vấn đề và đối tượng

Người dùng cá nhân dùng Codex và Claude Code thường phải quản lý danh sách MCP server ở nhiều client; nhiều định nghĩa tool cũng làm discovery khó sử dụng. Gateway cục bộ độc lập là một nơi cấu hình upstream và một điểm kết nối dùng chung. Persona chính: developer vận hành MCP server tin cậy trên máy cá nhân; người đánh giá cần khả năng kiểm tra cấu hình, khả năng tương thích và rủi ro trước khi chuyển client.

## Mục tiêu và phạm vi

- Kết nối upstream stdio và Streamable HTTP; duy trì catalog và cho phép discovery/proxy native.
- Nhập cấu hình client bằng preview một lần, sau đó gateway sở hữu cấu hình riêng; không phụ thuộc việc đọc cấu hình client khi chạy.
- Mục tiêu tiếp theo là Code Mode với execute có ranh giới bảo mật được thiết kế và kiểm thử; hiện chưa tồn tại.

Không thuộc phạm vi hiện tại: hosting nhiều người dùng, xác thực/ủy quyền, triển khai remote, sandbox, tự động sửa cấu hình client, hay đảm bảo tương thích mọi tính năng MCP.

## Tiêu chí thành công đề xuất

Hai client kết nối cùng gateway, gọi đúng upstream từ catalog ổn định, giữ schema/kết quả theo hợp đồng đã kiểm chứng, rollback được và không làm lộ secret trong preview. Đánh giá bằng integration test thực tế và benchmark có baseline, không xem các mục tiêu này là kết quả đã đo. Xem [roadmap](roadmap.md) và [testing](testing-benchmarks.md).
