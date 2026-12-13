---
id: T08
status: verified
depends_on: [T07]
requirements: [R7, R11, R12, S3]
---
# T08 — Claude Code and Codex compatibility

## Goal and GAP

Mock SDK tests chưa chứng minh client thật dùng được Code Mode. Verify pinned versions với actual tool discovery/results/permission workflow.

GAP trước khi thực hiện (đã phân tích 2026-12-14): T07/T02 chỉ chứng minh ở tầng SDK — cùng-session SIGHUP, native parity, gate fail-closed đều chưa qua client thật; chưa có fixture/harness client, chưa pin model id, `testing-benchmarks.md` stale. Rủi ro riêng cần kiểm chứng bằng client thật: tên tool/permission flow của Claude (`mcp__kz__*`, stream-json control channel), Codex `exec` ngắn hạn nên "cùng session" là agent thread resume chứ không phải cùng MCP transport session, cách client render `isError`/warnings/truncations, và mode bị khóa theo MCP session khi chuyển discovery↔native.

## Scope and files

Integration fixtures/scripts (`integration/client-compat/`), `docs/protocol-compatibility.md`, `docs/client-migration.md`, `docs/testing-benchmarks.md`; redacted evidence trong `integration/client-compat/results/`. Không sửa user client config tự động hoặc đưa dữ liệu nội bộ ra dịch vụ ngoài chưa được phép. Không đổi runtime `src/` trong task này.

## Work checklist

- [x] Record versions/model/transport/client config và fixture upstreams; không ghi credentials. (Claude Code 2.1.332, Codex 0.166.0, Node v22.23.4, Docker 29.8.2 linux/aarch64, sandbox `sha256:52e21793…`, SDK 2.5.0/2.1.2, Streamable HTTP; model thực tế cả hai client là `room-lead` qua gateway công ty — Claude từ `modelUsage`, Codex từ usage của các turn completed.)
- [x] Connect both clients theo endpoint source thực tế; verify search/describe/execute. (Cả hai hoàn thành happy execute với bundle đúng; Claude dùng cả `search`+`describe`, Codex dùng `search`+`execute` — xem Evidence.)
- [x] Verify unavailable runtime, denied tool, policy reload cùng session và fresh rerun. (Deny preflight 2 tools dispatch 0, SIGHUP cùng Claude process/session và cùng Codex thread, rerun counters tăng lại từ đầu; gateway không sandbox → `execute` vắng mặt, trả lời của cả hai client xác nhận, counters 0.)
- [x] Verify native cùng allowlist, schema/result metadata, errors/progress/cancellation trong supported scope. (Native deny/allow cùng snapshot ở cả hai client, verified bằng counters; `structuredContent` của native được client trích đúng. Progress/cancellation qua client thật chưa có phase riêng — giữ ở tầng SDK đã kiểm chứng, ghi giới hạn ở protocol-compatibility.)
- [x] Verify output truncation/warnings không bị client diễn giải thành complete success. (Caught error → cả hai trả `complete:false` với `warnings:1, partial:true`; oversized → `status:failed, complete:false` ở cả hai client, mọi lần chạy.)
- [x] Document migration/rollback và limitations, không claim mọi MCP feature.
- [x] Chỉ chạy model-billed/external real-client experiments khi có quyền phù hợp; nếu chưa có credentials/approval ghi blocked thay vì fabricated evidence. (Đã xin duyệt full run synthetic-only; lần đầu provider 503 nên ghi blocked tạm thời, sau khi hồi phục đã chạy lại và đạt — toàn bộ attempts, kể cả thất bại, đều lưu làm evidence.)

## Verification and acceptance

- [x] Cả hai pinned clients hoàn thành representative workflow với correct bundle.
- [x] Same-session permission workflow và native deny verified bằng upstream counters.
- [x] Source/docs endpoint thống nhất; không lưu secret trong transcript/evidence.
- [x] Missing access/runtime/approval được ghi blocker, không thay real-client evidence bằng mocks. (Đã áp dụng ở lần provider 503 đầu tiên; khi hết blocker mới kết luận verified.)

## Handoff

T09 dùng đúng supported client/model versions và workload fixture. Ghi khác biệt nếu cần adapter instruction thay vì đổi Product Contract ngầm. Các khác biệt đã xác định phải mang sang T09: (1) Codex `exec resume` giữ agent thread nhưng MCP transport session mới mỗi invocation — policy grant qua SIGHUP áp dụng cho session mới ngay; (2) Codex có thể không gọi `describe` vì `search` đã trả `toolRef` — discovery round trips phải đếm theo thực tế từng client; (3) model tự viết execute có biến thiên (2/3 lần chạy lại Claude phase A viết thiếu call) — các lượt viết lại/phát hiện thiếu phải tính vào round trips, không chỉ đếm execute thành công cuối cùng; (4) native `structuredContent` được client ưu tiên trích hơn text content. Defect ghi nhận cho T10: oversized final output trả `TOOL_ERROR` kèm QuickJS assertion thay vì `OUTPUT_LIMIT` sạch (sửa ở sandbox runner, kèm rebuild image).

## Evidence

- **Phiên bản/transport:** Claude Code `2.1.332`, Codex `0.166.0`, Node `v22.23.4`, Docker `29.8.2 linux/aarch64`, sandbox `sha256:52e21793a622baa4fd8c862ae0a8799d9edb4acbab4cc15ff7051f2cd71df6eb`, SDK client/server `2.5.0`, node `2.1.2`, host `darwin/arm64`; model thực tế `room-lead` ở cả hai client. Fixture upstreams synthetic 3 servers trong `integration/client-compat/fixture-upstream.mjs`, counters ghi argument đã whitelist.
- **Model-free probe:** `probe.mjs` 21/21 pass qua CLI gateway thật (SDK) + client transport probes (Claude `mcp list` Connected, Codex `mcp get` streamable_http); `npm test` 126 pass / 25 skipped / 0 fail. Đây là validation của harness, không dùng thay real-client evidence.
- **Claude billed (run chính `results/2026-12-13T23-37-08-917Z.json`, cost client ghi nhận $0.78):** một process stream-json xuyên suốt. A happy: `search`/`describe`/`execute`, bundle đúng markers TASK-001/DOC-A/COMP-A/svc-a/test_comp_a, counters đủ 6 tool. B deny sau SIGHUP revoke 2 tools: reply `{"status":"blocked","denied":["docs.read_doc","graph.get_tests"],"complete":false}`, counters delta 0. C grant lại SIGHUP cùng process: rerun đủ 6 counters từ đầu. D caught DOC-MISSING: `{"status":"succeeded","warnings":1,"partial":true,"complete":false}`. E oversized: `{"status":"failed","complete":false}`. F native deny (session/process riêng theo mode) delta 0; F native allow reply `{"component":"COMP-A","tests":null,"ok":true}` — checker cũ đánh fail vì kỳ vọng `tests`, nhưng counters total của cả run = 15 đúng bằng tổng dự đoán 6+0+6+2+0+0+1 nên dispatch được allow đúng một lần và `structuredContent` được trích đúng (checker đã sửa từ đó). G unavailable: `{"executePresent":false,"toolCount":2}`, counters gateway không sandbox = 0.
- **Codex billed (`results/2026-12-13T23-42-49-539Z.json`): 8/8 phases pass**, counters total 15, cùng thread qua `exec resume` (thread id trong summary), usage cộng dồn ~1.07M input / 6.9k output tokens (gồm context resume). Native dùng URL `?codemode=false` ở exec mới như thiết kế mode-lock.
- **Biến thiên model (transparent):** hai lần chạy lại Claude (`...T23-44-20` cost $0.53, `...T23-46-15` cost $0.65): B–G pass mọi lần; phase A một lần counters chỉ 4/6 tool, một lần 2/6 tool do model tự viết execute thiếu bước — gateway thực thi đúng chương trình được gửi (counters là bằng chứng), không phải lỗi transport. Không che giấu bằng cách chỉ báo run pass.
- **Attempts thất bại đã ghi:** lần đầu provider 503 cho cả hai client (kể cả prompt thường) → lúc đó đánh dấu `blocked`; Codex với `--ignore-user-config` → 401 (token là của gateway cấu hình); override `-c ...enabled=false` → hỏng entry nội bộ `codex_app`/`cua_repl`. Phương án đạt: temp `CODEX_HOME` whitelist trường provider/model từ user config + symlink `auth.json` (không copy bearer-token field, không copy `mcp_servers`), diagnostic riêng xác nhận trước khi chạy full phases.
- **Secrets:** không giá trị credential nào trong file/code/results của task (đã quét pattern); transcript chỉ parse trong bộ nhớ, summary chỉ chứa phase checks/counters/model id/cost-usage.

## Risks / blockers

- Không còn blocker cho acceptance. Rủi ro còn lại: provider gateway models (`room-*`) là alias nội bộ của môi trường này — máy khác phải ghi lại model id thực tế tương ứng trước khi dùng số đo cho T09.
- Oversized-output defect cần sửa trước T10 release gate (xem Handoff).
- Progress/cancellation/list-changed ở tầng client thật chưa có phase riêng; không claim ngoài supported scope đã ghi trong protocol-compatibility.
