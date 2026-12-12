# Configuration và CLI

YAML là nguồn cấu hình runtime độc lập. Schema strict: root chấp nhận `servers` và `policy`; mỗi server dùng một trong hai dạng bên dưới. `servers` mặc định là map rỗng; `args` mặc định là mảng rỗng. Không có cơ chế nội suy biến môi trường được triển khai.

```yaml
servers:
  local-example:
    transport: stdio
    command: node
    args: ["/absolute/path/to/example-server.js"]
    env:
      MODE: example
    inheritEnv: [HOME]
    idleTimeoutMs: 60000
    maxTotalTimeoutMs: 300000
  http-example:
    transport: http
    url: https://example.invalid/mcp
    headers:
      X-Example: placeholder
policy:
  allow:
    - server: local-example
      tool: read_document
```

`policy.allow` là allowlist theo đúng cặp tên server và tên tool gốc; thiếu hoặc rỗng nghĩa là từ chối toàn bộ. Wildcard, prefix và fields bổ sung không được hỗ trợ. Tên tool, description hay MCP `readOnlyHint` không tự cấp quyền. Snapshot policy chuẩn hóa thứ tự và có version hash ổn định để các lớp native/execute có thể audit cùng một quyết định. Native dispatch áp dụng policy này; client hiện có phải được cấp quyền chính xác trước khi gọi tool.

`command` và tên server không rỗng; `env`/`headers` là map string; `inheritEnv` chứa tên biến hợp lệ. `url` phải là HTTP(S). Timeout là số nguyên 1–2147483647 ms, mặc định idle 60 giây, tổng tối đa 300 giây. Progress reset idle timer; hard deadline độc lập không reset. List tools có timeout cho từng request nhưng không có deadline chung cho toàn bộ pagination hoặc initialization. Child stdio chỉ nhận `PATH`, các biến được chọn qua `inheritEnv`, và `env` tường minh; `env` là literal và ghi đè. Hạn chế truyền secret; file YAML có thể chứa giá trị nhạy cảm nên đặt ngoài version control và giới hạn quyền đọc.

```sh
node dist/cli.js config validate --input gateway.yaml
node dist/cli.js config import --from codex --input /path/to/config.toml
node dist/cli.js config import --from claude --input /path/to/config.json
node dist/cli.js config import --from claude --input /path/to/config.json --scope /path/to/project
node dist/cli.js serve --config gateway.yaml --port 20219
```

Import chỉ in JSON preview và warnings, không ghi file hay chạy upstream. Codex đọc `mcp_servers` trong TOML; Claude đọc `mcpServers` ở root hoặc trong project được chọn chính xác qua `--scope` (scope không hỗ trợ Codex). Parser chỉ chấp nhận tập trường hạn chế và từ chối trường không hỗ trợ; server Codex disabled bị bỏ qua có warning. Giá trị env/header và arguments được redaction, trừ chuỗi có dạng chính xác `${NAME}`; argument cần khôi phục thủ công. URL có thể được biên tập lại; không giả định preview hoàn chỉnh hoặc dùng được ngay. Placeholder `${NAME}` không tự được thay thế khi runtime. Kiểm tra warning và cấu hình trước khi chạy; xem [migration](client-migration.md).

## Reload policy

Sau khi cập nhật hoặc thay thế atomically file cấu hình, gửi `SIGHUP` tới process gateway. Gateway đọc và validate toàn bộ file rồi publish policy mới atomically; kết nối upstream và MCP session không bị khởi tạo lại. Các thay đổi server khác cần restart và không được áp dụng bởi reload. CLI ghi trạng thái `healthy` hoặc `degraded` cùng hash version, không ghi nội dung cấu hình. Nếu file lỗi hoặc không đọc được, mọi dispatch mới bị từ chối; version còn lại chỉ là bằng chứng snapshot hợp lệ gần nhất, không cấp quyền. Sửa file và gửi lại `SIGHUP` để phục hồi; client có thể retry trong cùng session. Những call đã dispatch không bị thu hồi. Discovery hiển thị quyết định quyền nhưng catalog vẫn hiển thị, không dùng để bảo mật metadata.
