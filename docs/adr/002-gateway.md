# ADR 002: Gateway độc lập, tái sử dụng SDK có chọn lọc

**Trạng thái:** lựa chọn hiện tại. Gateway sở hữu kết nối upstream và phục vụ nhiều client, thay vì nhúng vào một client hay sao chép nguyên dự án tham khảo. Dùng SDK transport/protocol, còn catalog và routing thuộc gateway. Lợi ích là cấu hình dùng chung và vòng đời độc lập; chi phí là tự chịu trách nhiệm tương thích, refresh, bảo mật và vận hành.
