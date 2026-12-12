# Nghiên cứu Cloudflare

Snapshot nguồn tham khảo: `cloudflare/mcp` commit `21f579429970daa4197774b4c67e4dd1979e853e` và `cloudflare/agents` commit `85b53f1340d2e8a0daf3dfc412cc72f5e8cf4c45`. Đây là ghi chú từ đọc source, không phải kết quả chạy thử hoặc xác minh security guarantee.

Code Mode gợi ý tách discovery khỏi thực thi workflow và giảm lượng định nghĩa tool đưa vào context. Tuy nhiên isolation, tài nguyên, quyền và độ an toàn phụ thuộc môi trường thực thi và cấu hình cụ thể; không suy rộng bảo đảm của Cloudflare sang gateway này. Prototype hiện tại không có execute. Trước khi tái sử dụng bất kỳ mã hay thiết kế cụ thể nào cần đối chiếu source, license và các dependency tại commit đã pin.
