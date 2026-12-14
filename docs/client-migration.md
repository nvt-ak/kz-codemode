# Client migration

Đây là quy trình thủ công, không phải tính năng tự sửa client. Chỉ thực hiện với upstream và client tin cậy; gateway không xác thực người gọi. Gateway không đọc lại config client lúc runtime — import preview chỉ là bước khởi đầu, sau đó YAML của gateway là nguồn cấu hình riêng.

## Chuẩn bị

1. Sao lưu cấu hình Codex (`~/.codex/config.toml`) và Claude Code (`~/.claude.json` và/hoặc `.mcp.json` của project) vào nơi riêng tư. Ghi lại scope và cách khôi phục. Không đưa config/secret vào issue hoặc repository.
2. Chạy import preview cho từng file cần chuyển theo [CLI](configuration.md). Preview không chạy command và không ghi cấu hình. Xem warnings, khôi phục arguments và giá trị đã redaction trong một YAML gateway riêng; xử lý trùng tên server thủ công. Không coi placeholder là secret interpolation.
3. Validate YAML, kiểm tra command, URL, quyền, environment, khai báo `policy.allow` đúng từng cặp server/tool (mặc định từ chối toàn bộ), và khởi động gateway. Xác nhận catalog/policy qua SDK hoặc `claude mcp list` trước khi đổi client.

## Nối Claude Code (thủ công, theo phiên bản đã pin 2.1.332)

Discovery + execute (một lần cấu hình, session riêng), hoặc bản tạm cho một lần chạy mà không ghi vào config gốc:

```sh
# Ghi vào config user (lệnh của người vận hành, tool không tự chạy):
claude mcp add-json kz '{"type":"http","url":"http://127.0.0.1:20219/mcp"}' --scope user
claude mcp list   # phải thấy kz Connected trước khi mở session làm việc

# Hoặc chạy một lần không ghi config:
claude -p --strict-mcp-config --mcp-config ./kz-mcp.json "<prompt>"
# với kz-mcp.json chứa {"mcpServers":{"kz":{"type":"http","url":"http://127.0.0.1:20219/mcp"}}}
```

Native mode là một server entry riêng trỏ tới `http://127.0.0.1:20219/mcp?codemode=false` (tên server khác, ví dụ `kz-native`); không đổi URL giữa chừng trong cùng session vì mode bị khóa theo MCP session. Tên tool native là hash `t_<sha256>` — model phải gọi đúng tên trong `tools/list`, discovery (`search`/`describe`) ở mode discovery cho biết mapping server/tool gốc và trạng thái quyền.

## Nối Codex (thủ công, theo phiên bản đã pin 0.166.0)

Thêm vào `~/.codex/config.toml`:

```toml
[mcp_servers.kz]
url = "http://127.0.0.1:20219/mcp"
default_tools_approval_mode = "approve"
```

Native mode dùng một mục riêng, ví dụ `[mcp_servers.kz_native]` với `url = "http://127.0.0.1:20219/mcp?codemode=false"`. Kiểm tra bằng `codex mcp list` và `codex mcp get kz --json` (phải là `streamable_http`). `codex exec` là process ngắn hạn: mỗi lần `exec`/`exec resume` tạo MCP transport session mới tới gateway dù agent thread được resume — policy là snapshot toàn cục của gateway nên quyền cấp qua SIGHUP áp dụng ngay cho lần gọi tiếp theo mà không cần restart gateway.

## Kiểm tra sau khi nối

Trên từng client: thấy đủ `search`/`describe` (và `execute` khi gateway bật sandbox), gọi một thao tác synthetic an toàn, kiểm tra tool bị deny trả lỗi tường minh và tool được allow thành công. Nếu `execute` vắng mặt, kiểm tra `KZ_SANDBOX_IMAGE` lúc khởi động gateway và `Isolation status` của CLI — đừng dùng fallback chạy code ngoài sandbox. Vận hành mặc định theo T10 là không bật sandbox (experimental); khi cần tắt Code Mode phía client, giữ entry native (`?codemode=false`) và bỏ entry discovery/`execute`, đồng thời restart gateway không đặt `KZ_SANDBOX_IMAGE` — xem quy trình đã rehearsal trong [release-checklist](release-checklist.md).

## Rollback

1. Dừng mọi session đang dùng gateway.
2. Claude: `claude mcp remove kz` (và entry native nếu có), hoặc khôi phục file backup đã lưu ở bước chuẩn bị; bản tạm `--mcp-config` thì chỉ cần bỏ file đó.
3. Codex: `codex mcp remove kz`, hoặc xóa block `[mcp_servers.kz]` khỏi `config.toml` / khôi phục backup.
4. Dừng gateway (`Ctrl-C`), xác minh client nối thẳng tới upstream cũ như trước khi chuyển.

Việc chỉnh một client không tự chỉnh client còn lại.
