# Operations

Yêu cầu Node.js >=22 và pnpm (qua Corepack nếu có). Trong thư mục dự án:

```sh
corepack pnpm install
corepack pnpm build
corepack pnpm test
node dist/cli.js config validate --input /path/to/gateway.yaml
node dist/cli.js serve --config /path/to/gateway.yaml --port 20219
```

Xem [configuration](configuration.md) để tạo YAML. Validate chỉ kiểm tra schema, không xác nhận upstream an toàn hay khả dụng. Trước serve, xem xét mọi command và URL vì startup kết nối/chạy upstream. Listener mặc định `127.0.0.1:20219`; dừng foreground bằng Ctrl-C. Không expose qua reverse proxy công khai.

Nếu không chạy: kiểm tra Node/pnpm và build; validate YAML; kiểm tra port, đường dẫn command, upstream và mạng. CLI cố ý in lỗi tổng quát để hạn chế lộ thông tin, nên rà soát cấu hình cục bộ thay vì chia sẻ nguyên file hoặc log chứa secrets. Khi điều tra client, phân biệt endpoint `/mcp` discovery và `/mcp?codemode=false` proxy; thử client và transport tương thích. Nếu chuyển đổi thất bại, dùng [rollback](client-migration.md).
