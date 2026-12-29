# Security model

## Hiện tại: local trust, không phải security boundary

Gateway không xác thực, phân biệt principal hay hỗ trợ nhiều tenant. Bất kỳ process cục bộ nào kết nối được có thể gọi tool theo policy đã cấu hình. Loopback, Host/Origin validation giảm một số đường truy cập ngoài ý muốn, không thay thế authentication; không expose gateway ra mạng hoặc dùng trên máy có người dùng không tin cậy. `execute` là opt-in: chỉ bật khi operator đặt `KZ_SANDBOX_IMAGE` và isolation profile gate đạt; ngoài profile đã verify thì execute bị tắt fail-closed (xem mục Isolation verification gate bên dưới). Quyết định phát hành (T10): experimental, không bật mặc định vì outcome gates S1/S2 chưa đạt — xem [release-checklist](release-checklist.md); quyết định này không nới lỏng bất kỳ điều kiện bảo mật nào ở đây.

Cấu hình stdio chạy command với quyền OS của gateway; HTTP upstream có thể nhận headers và thực hiện hành động với quyền riêng. Chỉ dùng server, config và client tin cậy. Endpoint HTTP do người vận hành cấu hình không có SSRF policy toàn diện. Timeout/cancellation không đảm bảo side effect upstream đã dừng. Không đặt secrets thật trong ví dụ, log hay version control. Preview redacts một số trường, không phải công cụ khử mọi dữ liệu nhạy cảm.

Child environment và thời hạn request được giới hạn như [configuration](configuration.md); `PATH` và các biến được chọn vẫn có thể nhạy cảm. Không coi các giới hạn này là isolation.

## Đã triển khai trong threat model cục bộ; phần còn thiếu

Đã triển khai và kiểm chứng trên supported profile: allowlist theo từng cặp server/tool mặc định từ chối áp dụng cho cả native lẫn execute, kiểm tra ngay trước dispatch, hot-reload nguyên tử fail-closed, preflight + broker check, cô lập container/QuickJS không credential/network/host filesystem, quota tài nguyên và trace có redaction (không arguments/results/secrets). Vẫn **chưa có**: xác thực principal/phân quyền theo người dùng, phê duyệt theo từng thao tác nhạy cảm, chính sách dữ liệu/egress tinh vi hơn allowlist theo tool, và kiểm tra chuyên sâu DNS rebinding/redirect/SSRF cho HTTP upstream do người vận hành cấu hình. Threat model cần tiếp tục bao gồm client ác ý, prompt/tool injection, upstream bị xâm nhập và secret exfiltration; không tuyên bố an toàn ngoài các cơ chế đã kiểm chứng ở trên.

## Isolation verification gate (T06)

### Assets và Trust Boundaries

- **Gateway credentials & upstreams:** `stdio` env allowlist và `http` headers/tokens nằm hoàn toàn ở gateway host; sandbox container không nhận env/credentials/mounts của gateway.
- **Host filesystem & Docker socket:** `--read-only`, `--tmpfs /tmp:rw,noexec,nosuid,size=64m`, `--user 1000:1000`, `--cap-drop ALL`, `--security-opt no-new-privileges=true`, không bind-mount host path hay `/var/run/docker.sock`.
- **Untrusted JS source:** Chạy trong `quickjs-emscripten` (`0.32.0`, WASM) không có Node globals (`process`, `require`, `fetch`, `WebSocket`, `fs`). Giao tiếp duy nhất là JSON-lines trên `stdin`/`stdout` qua `CapabilityBroker` (`src/execution/broker.ts`).
- **Docker daemon & IPC:** Container ownership gắn `kz-codemode.owner` (32-byte random hex) và `kz-codemode.sandbox=true`; `ContainerLifecycle` chỉ xóa container thuộc sở hữu và `discover()` chỉ đọc. Host dùng `options.executionId` chuẩn và giới hạn `1MB` stdout/stderr lũy kế.
- **Upstream output:** Kết quả upstream được validate an toàn, đếm byte theo UTF-8/aggregate quota và redact khỏi trace/warnings.

### Supported Docker profiles

The gate accepts native `linux/arm64` and `linux/amd64` with matching Docker daemon and image architectures. The Docker flags, image ID checks, start probe and cleanup verification are the same for both. GitHub Actions runs the real Docker isolation tests on Ubuntu 24.04 x86-64 before publishing tagged packages.

#### ARM64 evidence (verified 2026-12-12)

- **Profile ID:** `docker-linux-arm64-quickjs-0.32.0` (`src/execution/profile-gate.ts`, `verifyIsolationProfileGate()`)
- **Host / Daemon:** macOS `Darwin 27.0.0` (`arm64`), Node `v22.23.4`, Docker Server `29.8.2` (`linux/arm64`, OrbStack)
- **Base image digest:** `node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498`
- **Sandbox image:** `kz-codemode-sandbox:latest` (`sha256:52e21793a622baa4fd8c862ae0a8799d9edb4acbab4cc15ff7051f2cd71df6eb` tại thời điểm cập nhật T07; rebuild từ `sandbox/` sau khi sửa `runner.js` sẽ đổi ID), `quickjs-emscripten` `0.32.0` (MIT)
- **Fail-closed:** Daemon không kết nối được, platform không hỗ trợ, image khác kiến trúc daemon, image ID không khớp hoặc probe thất bại đều trả `{ approved: false }`.

### Residual Risks

- QuickJS/WASM và Docker container không loại bỏ hoàn toàn rủi ro lỗ hổng zero-day trong V8/Node/QuickJS/Linux kernel hoặc Docker Desktop/OrbStack VM boundary.
- Bằng chứng T06 áp dụng cho profile `linux/arm64` đã kiểm thử. Cả hai profile chỉ dành cho local single-user; test isolation không phải chứng nhận production multi-tenant.
- `execute` chỉ được đăng ký trong `tools/list` khi gate đạt tại startup; gọi trực tiếp khi gate không đạt sẽ fail closed và không chạy code. Mọi dispatch từ sandbox đi qua `CapabilityBroker`, nơi policy hiện tại được kiểm tra ngay trước khi gọi upstream với đúng tên tool đã kiểm tra.
- Container không giữ credential, network hay socket của gateway nên một gateway bị SIGKILL không để lại reusable authority; container labeled còn sót của instance cũ được phát hiện read-only lúc khởi động (`orphanedSandboxContainers`) và chỉ được người vận hành xóa thủ công sau khi xác minh (xem [operations](operations.md)) — gateway không tự động xóa container của instance trước.
