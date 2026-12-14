# Project brief

## Vấn đề và đối tượng

Người dùng cá nhân dùng Codex và Claude Code thường phải quản lý danh sách MCP server ở nhiều client; nhiều định nghĩa tool cũng làm discovery khó sử dụng. Gateway cục bộ độc lập là một nơi cấu hình upstream và một điểm kết nối dùng chung. Persona chính: developer vận hành MCP server tin cậy trên máy cá nhân; người đánh giá cần khả năng kiểm tra cấu hình, khả năng tương thích và rủi ro trước khi chuyển client.

## Mục tiêu và phạm vi

- Kết nối upstream stdio và Streamable HTTP; duy trì catalog và cho phép discovery/proxy native.
- Nhập cấu hình client bằng preview một lần, sau đó gateway sở hữu cấu hình riêng; không phụ thuộc việc đọc cấu hình client khi chạy.
- Code Mode read-only đã được triển khai dưới dạng `execute` opt-in sau isolation gate trên một profile cục bộ đã verify, nhưng ở trạng thái experimental và **không bật mặc định** vì benchmark (T09) chưa đạt ngưỡng round-trip/token; xem [release-checklist](release-checklist.md).

Không thuộc phạm vi hiện tại: hosting nhiều người dùng, xác thực/ủy quyền, triển khai remote, sandbox production/đa người dùng, write tools, tự động sửa cấu hình client, hay đảm bảo tương thích mọi tính năng MCP.

## Tiêu chí thành công đề xuất

Hai client đã pin kết nối cùng gateway và hoàn thành workflow đại diện (T08), gọi đúng upstream từ catalog ổn định, giữ schema/kết quả theo hợp đồng đã kiểm chứng, rollback được và không làm lộ secret trong preview. Benchmark có baseline đã đo (T09): correctness đạt theo rule đã chốt nhưng lợi ích round-trip/token chưa đạt ngưỡng, vì vậy Code Mode giữ experimental. Xem [roadmap](roadmap.md), [testing](testing-benchmarks.md) và [release-checklist](release-checklist.md).
