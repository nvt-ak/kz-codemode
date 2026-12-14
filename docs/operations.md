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

## Execute / sandbox

Chỉ khi `KZ_SANDBOX_IMAGE` được đặt, gateway mới xác minh isolation profile lúc khởi động và đăng ký `execute`. CLI in `Isolation status` sau khi listen. Gate không đạt thì policy/native vẫn dùng được nhưng `execute` bị tắt (không có fallback). Image được build từ `sandbox/` với base digest và `quickjs-emscripten` đã pin; rebuild sau khi sửa `sandbox/runner.js` rồi khởi động lại gateway để image ID khớp bằng chứng đã kiểm chứng.

**Tắt `execute` mà giữ discovery/native:** khởi động lại gateway **không** đặt `KZ_SANDBOX_IMAGE` (gate chỉ đánh giá lúc startup nên không có toggle nóng). `execute` sẽ vắng khỏi `tools/list`, gọi trực tiếp fail-closed với 0 dispatch, còn `search`/`describe` và native dưới cùng policy vẫn hoạt động. Thu hồi **từng tool** thì sửa `policy.allow` + SIGHUP như [configuration](configuration.md): chỉ các dispatch mới bị chặn, call đang chạy hủy best-effort và không rollback. Toàn bộ quy trình bật/tắt/rollback đã rehearsal bằng `node integration/release-rehearsal.mjs` (12/12 checks, xem [release-checklist](release-checklist.md)); trạng thái phát hành hiện tại là experimental, không bật mặc định.

Container của từng execution được xóa xác minh khi kết thúc (kể cả timeout/cancel/crash). Nếu gateway bị SIGKILL hoặc cleanup tạm thời không xác minh được, container labeled có thể còn sót: lần khởi động kế tiếp gateway phát hiện read-only và báo cáo số lượng trong `Isolation status`/`orphanedSandboxContainers` (kèm cảnh báo trên CLI), nhưng **không tự xóa** container của instance trước. Người vận hành kiểm tra và chỉ xóa đúng các ID đã xác nhận là rác của instance cũ:

```sh
docker ps -a --filter label=kz-codemode.sandbox=true
docker inspect <exact-id>   # xác minh label kz-codemode.owner / kz-codemode.sandbox trước khi xóa
docker rm -f <exact-id>
```

Không xóa container chưa xác minh chủ sở hữu; phê duyệt chạy build/test không bao gồm xóa workload có từ trước.
