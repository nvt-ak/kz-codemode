# Roadmap

Trạng thái tại 2026-12-14 (T01–T10; chi tiết tiến độ trong [tasks](tasks/README.md) và quyết định phát hành trong [release-checklist](release-checklist.md)):

1. **Foundation + policy — đã hoàn thành (T01, T02):** config độc lập, preview import, kết nối upstream stdio/HTTP, discovery, native proxy chịu cùng allowlist mặc-định-từ-chối với execute, hot-reload nguyên tử qua SIGHUP.
2. **Compatibility — đã hoàn thành cho phiên bản đã pin (T08):** Claude Code 2.1.332 và Codex 0.166.0 đã kiểm chứng qua gateway thật bằng synthetic fixtures và upstream counters; các phiên bản khác chưa được tuyên bố hỗ trợ.
3. **Hardening cục bộ — đã hoàn thành trên một profile (T05, T06):** container QuickJS một-shot vượt isolation verification gate trên `docker-linux-arm64`. Auth theo principal, đa người dùng/remote và sandbox production vẫn **chưa có** và không nằm trong tuyên bố hiện tại.
4. **Code Mode có kiểm soát — đã triển khai, experimental (T03, T04, T07):** `execute` opt-in sau gate lúc startup, không fallback. **Không bật mặc định**: benchmark T09 cho thấy S1/S2 miss ở cả hai tier và cả hai client (xem mục 5), dù correctness/isolation đạt trong threat model cục bộ.
5. **Đánh giá — đã đo (T09):** correctness trước, rồi round trips/tokens/latency với baseline native song song hợp lệ. Việc tiếp theo nếu muốn xét lại default-enable: giảm trace trả về model và discovery turns bằng thay đổi sản phẩm, sensitivity cho fixture `structuredContent` đầy đủ ở phía native, sửa defect `OUTPUT_LIMIT`, rồi đo lại đúng denominator đã pre-register.
6. **Phát hành (T10):** experimental trên supported profile; default-enable hoãn theo [release-checklist](release-checklist.md).

Thứ tự các mục tiếp theo cần được xác nhận khi lập task mới; không cam kết ngày giao hàng hay coi các mục tiêu chưa đo là tính năng hiện có.
