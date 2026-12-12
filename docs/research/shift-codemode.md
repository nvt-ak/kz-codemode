# Nghiên cứu Shift Code Mode

Snapshot nguồn tham khảo: Shift Code Mode commit `fbdf22c69488b81755d975e005ca4a99163597f6`. Các nhận xét sau dựa trên đọc source, không chạy benchmark hay xác minh bảo mật.

Implementation tham khảo không phải sandbox; không nên dùng nó làm bằng chứng isolation. Một đường chuyển đổi kết quả làm mất `_meta`, minh họa vì sao phải test fidelity thay vì chỉ kiểm tra text. Nguồn `pi-mcp` có xử lý pagination; gateway mới cũng cần kiểm tra pagination và cursor bất thường độc lập.

Có khai báo MIT trong metadata được khảo sát nhưng root license file không thấy trong snapshot nghiên cứu. Cần xác minh license và quyền tái sử dụng với nguồn gốc trước khi sao chép; đây không phải kết luận pháp lý.
