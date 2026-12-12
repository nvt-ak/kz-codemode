# Testing và benchmarks

Suite hiện có trong `src/gateway.test.ts` và `src/proxy.test.ts`, dùng Node test runner và mock upstream; `pnpm test` build TypeScript rồi chạy test đã biên dịch. Tại snapshot 12-12-2026, team đã chạy `pnpm test`: 8/8 test pass. Test là bằng chứng cho các trường hợp cụ thể trong source, không phải chứng nhận client thật, mọi upstream hay bảo mật production.

Các khoảng trống đã biết gồm test trực tiếp refresh/coalescing và downstream cancellation. Cần bổ sung kiểm thử end-to-end với phiên bản Codex và Claude Code được ghi lại, server stdio/HTTP thực, thay đổi catalog, pagination, failure/recovery, timeout/cancellation, schema phức tạp và result metadata, cũng như migration/rollback. Security test cần bao gồm boundary local, HTTP endpoint, environment và secret redaction.

Chưa có số benchmark được đo. Kế hoạch: dùng workload và upstream cố định, so sánh native baseline với discovery và execute khi có, đo token của tool definitions, latency p50/p95, memory và tỷ lệ lỗi; ghi phiên bản, máy, số lần chạy, warmup, phương pháp và sai số. Không so sánh các phương thức với workload khác nhau hoặc công bố kết quả giả định.
