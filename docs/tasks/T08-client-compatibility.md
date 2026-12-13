---
id: T08
status: blocked
depends_on: [T07]
requirements: [R7, R11, R12, S3]
---
# T08 — Claude Code and Codex compatibility

## Goal and GAP

Mock SDK tests chưa chứng minh client thật dùng được Code Mode. Verify pinned versions với actual tool discovery/results/permission workflow.

GAP trước khi thực hiện (đã phân tích 2026-12-14): T07/T02 chỉ chứng minh ở tầng SDK — cùng-session SIGHUP, native parity, gate fail-closed đều chưa qua client thật; chưa có fixture/harness client, chưa pin model id, `testing-benchmarks.md` stale, docs client chung chung. Rủi ro riêng cần kiểm chứng bằng client thật: tên tool/permission flow của Claude (`mcp__kz__*`, stream-json control channel), Codex `exec` ngắn hạn nên "cùng session" là agent thread resume chứ không phải cùng MCP transport session, cách client render `isError`/warnings/truncations, và mode bị khóa theo MCP session khi chuyển discovery↔native.

## Scope and files

Integration fixtures/scripts (`integration/client-compat/`), `docs/protocol-compatibility.md`, `docs/client-migration.md`, `docs/testing-benchmarks.md`; redacted evidence. Không sửa user client config tự động hoặc đưa dữ liệu nội bộ ra dịch vụ ngoài chưa được phép. Không đổi runtime `src/` trong task này.

## Work checklist

- [x] Record versions/model/transport/client config và fixture upstreams; không ghi credentials. (Versions quan sát: Claude Code 2.1.332, Codex 0.166.0, Node v22.23.4, Docker 29.8.2 linux/aarch64, sandbox `sha256:52e21793…`, SDK 2.5.0/2.1.2, transport Streamable HTTP. Model alias trong config user là `room-lead` qua gateway công ty; model id thực tế của billed run chưa ghi được vì provider trả 503 — xem Evidence.)
- [ ] Connect both clients theo endpoint source thực tế; verify search/describe/execute. (BLOCKED provider — xem Evidence. Claude transport health-check model-free đã pass; model tool-call chưa chạy được.)
- [ ] Verify unavailable runtime, denied tool, policy reload cùng session và fresh rerun. (BLOCKED ở tầng client thật; tầng SDK qua CLI gateway đã verify bằng probe — không thay thế real-client evidence.)
- [ ] Verify native cùng allowlist, schema/result metadata, errors/progress/cancellation trong supported scope. (BLOCKED ở tầng client thật; SDK probe đã verify allowlist + structuredContent/_meta. Progress/cancellation qua client thật chưa kiểm chứng.)
- [ ] Verify output truncation/warnings không bị client diễn giải thành complete success. (BLOCKED ở tầng model của client thật; SDK probe xác nhận gateway trả warnings kèm partial và oversized fail tường minh.)
- [x] Document migration/rollback và limitations, không claim mọi MCP feature.
- [x] Chỉ chạy model-billed/external real-client experiments khi có quyền phù hợp; nếu chưa có credentials/approval ghi blocked thay vì fabricated evidence. (Đã xin và được duyệt full billed run synthetic-only ngày 2026-12-14; run thất bại vì provider, ghi blocked bên dưới.)

## Verification and acceptance

- [ ] Cả hai pinned clients hoàn thành representative workflow với correct bundle. (Chưa đạt — provider 503, xem Evidence.)
- [ ] Same-session permission workflow và native deny verified bằng upstream counters. (Chưa đạt với client thật; counters qua SDK probe đã khớp mọi kỳ vọng deny/rerun.)
- [x] Source/docs endpoint thống nhất; không lưu secret trong transcript/evidence.
- [x] Missing access/runtime/approval được ghi blocker, không thay real-client evidence bằng mocks.

## Handoff

T09 dùng đúng supported client/model versions và workload fixture. Ghi khác biệt nếu cần adapter instruction thay vì đổi Product Contract ngầm. Khi provider khôi phục, chạy lại `KZ_CLIENT_COMPAT_BILLED_OK=1 node integration/client-compat/run-clients.mjs --confirm-billed --client both` rồi cập nhật task này từ `blocked` kèm model id/cost trong `results/`. Defect ghi nhận: oversized final output trả `TOOL_ERROR` kèm QuickJS assertion thay vì `OUTPUT_LIMIT` sạch (T10 xử lý ở sandbox runner, kèm rebuild image). Khác biệt session đã xác định: Claude giữ một process/MCP session xuyên suốt bằng stream-json; Codex `exec resume` giữ agent thread nhưng tạo MCP session mới mỗi invocation — T09 phải đếm round trips/reruns accordingly.

## Evidence

- **Versions/transport đã ghi (2026-12-14):** Claude Code `2.1.332`, Codex `0.166.0`, Node `v22.23.4`, Docker `29.8.2 linux/aarch64`, sandbox image `sha256:52e21793a622baa4fd8c862ae0a8799d9edb4acbab4cc15ff7051f2cd71df6eb`, MCP SDK client/server `2.5.0` + node `2.1.2`, host `darwin/arm64`. Không ghi giá trị credential nào (đã quét file mới tạo).
- **Model-free probe (pass):** `node integration/client-compat/probe.mjs` — 21/21 checks: discovery permission-aware, describe schema+toolRef, unknown describe error, execute bundle đúng qua 3 upstream synthetic với counters từng tool đúng một lần, preflight báo 2 denied literals + `configSuggestions` và dispatch 0, dynamic deny tại broker dispatch 0, native deny theo cùng snapshot và không dispatch, SIGHUP cùng session rerun từ đầu (counters tăng lại), native allow giữ `structuredContent`/`_meta`, caught error → `succeeded` + warnings + partial, degraded policy fail-closed, Claude `mcp list` health-check Connected tới `/mcp`, Codex `mcp get` đúng `streamable_http`, gateway không sandbox vắng `execute` và direct call fail-closed không dispatch. Probe chạy lại exit 0.
- **Repo suite:** `npm test` 2026-12-14: 126 pass, 25 skipped (Docker-gated không bật env), 0 fail.
- **Billed attempts (đã duyệt, synthetic-only, config client tạm/ephemeral):** Claude stream-json run: cả 4 turn đầu đều nhận `API Error: 503 Service temporarily unavailable: all targets were skipped by pre-dispatch filters`, 0 tool calls, 0 counters; quá trình bị dừng sau khi chẩn đoán (không có result file). Diagnostic Claude `-p` prompt thường cũng timeout/api_error tương tự. Codex diagnostic: qua user config nhận cùng 503 từ `jwcsr02-gw.dev.kaopiz.com/v1/responses`; với `--ignore-user-config` lại chạm `api.openai.com` bằng gateway token → `401`. Kết luận: blocker nằm ở provider/gateway của môi trường cho cả hai client, không nằm ở kz-codemode (probe tới cùng endpoint vẫn pass). Không có fabricated evidence; không ghi model id/cost vì không turn nào hoàn thành.
- **Endpoint consistency:** docs đã sửa khớp source — `/mcp` discovery, `/mcp?codemode=false` native, mode khóa theo session, tên native hash; không còn `/native` trong user docs.

## Risks / blockers

- **Blocker chính (gỡ blocker):** provider gateway công ty trả 503 "all targets skipped by pre-dispatch filters" cho model alias `room-lead` của cả Claude và Codex (401 nếu bypass gateway bằng token của gateway). Cần provider khôi phục hoặc cấp đường truy cập model hợp lệ, rồi rerun billed harness ở trên; đến lúc đó T08 giữ `blocked`, không `verified`.
- Client/provider sessions tính phí và gửi payload ra ngoài — đã giảm thiểu bằng synthetic fixture, config tạm, transcript không lưu raw; vẫn chỉ chạy khi có duyệt rõ ràng như lần này.
- Oversized-output defect (`TOOL_ERROR` + QuickJS assertion) cần sửa ở sandbox runner trước release gate T10.
