# Security model

## Hiện tại: local trust, không phải security boundary

Gateway không xác thực, phân quyền, phân biệt principal hay hỗ trợ nhiều tenant. Bất kỳ process cục bộ nào kết nối được có thể gọi native tool với toàn bộ quyền upstream. Loopback, Host/Origin validation giảm một số đường truy cập ngoài ý muốn, không thay thế authentication; không expose gateway ra mạng hoặc dùng trên máy có người dùng không tin cậy. Không có execute hay sandbox.

Cấu hình stdio chạy command với quyền OS của gateway; HTTP upstream có thể nhận headers và thực hiện hành động với quyền riêng. Chỉ dùng server, config và client tin cậy. Endpoint HTTP do người vận hành cấu hình không có SSRF policy toàn diện. Timeout/cancellation không đảm bảo side effect upstream đã dừng. Không đặt secrets thật trong ví dụ, log hay version control. Preview redacts một số trường, không phải công cụ khử mọi dữ liệu nhạy cảm.

Child environment và thời hạn request được giới hạn như [configuration](configuration.md); `PATH` và các biến được chọn vẫn có thể nhạy cảm. Không coi các giới hạn này là isolation.

## Yêu cầu mục tiêu, chưa có

Threat model cần bao gồm client ác ý, prompt/tool injection, upstream bị xâm nhập, secret exfiltration, SSRF và thao tác phá hoại. Trước triển khai execute cần xác thực principal, policy theo tool và dữ liệu, phê duyệt theo từng lệnh gọi nhạy cảm, cô lập thực thi, hạn chế filesystem/network/egress, audit có redaction và giới hạn tài nguyên. Cần kiểm tra DNS rebinding, redirect và địa chỉ nội bộ cho SSRF; không tuyên bố một policy an toàn khi chưa có implementation và test.

## Isolation verification gate (T06)

### Assets và Trust Boundaries

- **Gateway credentials & upstreams:** `stdio` env allowlist và `http` headers/tokens nằm hoàn toàn ở gateway host; sandbox container không nhận env/credentials/mounts của gateway.
- **Host filesystem & Docker socket:** `--read-only`, `--tmpfs /tmp:rw,noexec,nosuid,size=64m`, `--user 1000:1000`, `--cap-drop ALL`, `--security-opt no-new-privileges=true`, không bind-mount host path hay `/var/run/docker.sock`.
- **Untrusted JS source:** Chạy trong `quickjs-emscripten` (`0.32.0`, WASM) không có Node globals (`process`, `require`, `fetch`, `WebSocket`, `fs`). Giao tiếp duy nhất là JSON-lines trên `stdin`/`stdout` qua `CapabilityBroker` (`src/execution/broker.ts`).
- **Docker daemon & IPC:** Container ownership gắn `kz-codemode.owner` (32-byte random hex) và `kz-codemode.sandbox=true`; `ContainerLifecycle` chỉ xóa container thuộc sở hữu và `discover()` chỉ đọc. Host dùng `options.executionId` chuẩn và giới hạn `1MB` stdout/stderr lũy kế.
- **Upstream output:** Kết quả upstream được validate an toàn, đếm byte theo UTF-8/aggregate quota và redact khỏi trace/warnings.

### Supported Host Profile (Verified 2026-12-12)

- **Profile ID:** `docker-linux-arm64-quickjs-0.32.0` (`src/execution/profile-gate.ts`, `verifyIsolationProfileGate()`)
- **Host / Daemon:** macOS `Darwin 27.0.0` (`arm64`), Node `v22.23.4`, Docker Server `29.8.2` (`linux/arm64`, OrbStack)
- **Base image digest:** `node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498`
- **Sandbox image:** `kz-codemode-sandbox:latest` (`sha256:4e2edf4fdb8121cb9ab4a41971b76d02c53be1ad372d664a1ad22a00361e1217`), `quickjs-emscripten` `0.32.0` (MIT)
- **Fail-closed:** Profile ngoài danh sách (`linux/amd64`, Windows, daemon không kết nối được, image ID mismatch, hoặc flag probe fail) bị từ chối với `{ approved: false }`.

### Residual Risks

- QuickJS/WASM và Docker container không loại bỏ hoàn toàn rủi ro lỗ hổng zero-day trong V8/Node/QuickJS/Linux kernel hoặc Docker Desktop/OrbStack VM boundary.
- Bằng chứng hiện tại chỉ áp dụng cho local single-user trust model trên profile `linux/arm64` đã kiểm thử, không phải chứng nhận production multi-tenant.
- `execute` vẫn giữ trạng thái chưa đăng ký trong `src/gateway.ts` và `src/cli.ts` cho tới T07.
