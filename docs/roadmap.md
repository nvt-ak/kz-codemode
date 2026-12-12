# Roadmap

1. **Foundation một phần, hiện tại:** config độc lập, preview import, kết nối upstream, discovery và native proxy. Chưa xem là MVP hoàn chỉnh; còn phải kiểm chứng client thực tế và bảo mật.
2. **Compatibility:** integration test Codex/Claude Code, schema và kết quả, thay đổi catalog, lỗi, auth/transport và quy trình migration/rollback; xác định chính xác phạm vi hỗ trợ.
3. **Hardening:** threat model, principal/auth, policy, quản lý secret, quan sát và giới hạn tài nguyên; quyết định mô hình triển khai.
4. **Code Mode có kiểm soát:** thiết kế execute và sandbox, approval theo thao tác, egress policy; chỉ triển khai sau khi kiểm chứng isolation.
5. **Đánh giá:** benchmark tái lập, so sánh baseline native với discovery/execute và kiểm thử vận hành dài hạn.

Thứ tự và tiêu chí exit cần được xác nhận; không cam kết ngày giao hàng hay coi các mục tiêu là tính năng hiện có.
