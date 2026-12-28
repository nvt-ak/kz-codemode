---
id: T11
status: todo
depends_on: [T07, T08, T09, T10]
requirements: [R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, R12, S1, S2, S3, S4, S5]
---

# T11 — Single execute tool, in-sandbox discovery và slim response

## Goal và phạm vi

Giữ lõi T01–T07: exact allowlist/default deny, broker kiểm tra ngay trước dispatch, preflight, QuickJS container cách ly, quotas, cancellation và terminal-once. Đổi bề mặt Code Mode thành một MCP tool `execute` có sẵn TypeScript signatures của tools được allow; discovery chạy trong sandbox; full trace ở host. Sửa defect oversized final output trong cùng đợt rebuild image. Native proxy tiếp tục chịu cùng policy.

Task được mở ngày 2026-12-14 theo đề xuất redesign của Human; **chưa implement, chưa rebuild, chưa có số đo mới**. T10 vẫn là quyết định phát hành hiện hành: experimental, disabled by default. Đây là amendment thiết kế cho canonical plan, không sửa hoặc phủ nhận evidence T01–T10.

## GAP analysis (đối chiếu source ngày 2026-12-14)

| GAP | Source / evidence hiện tại | Việc cần làm |
| --- | --- | --- |
| Discovery tốn model turns | `src/gateway.ts` đăng ký `search`, `describe`, rồi static `EXECUTE_TOOL_DEFINITION`; T09 billed quan sát 4–9 discovery turns/rep | Khi gate approved, Code Mode chỉ list/call `execute`; không giữ top-level discovery như affordance ngầm. Chốt hành vi khi execute disabled và cập nhật rehearsal/migration. |
| Chưa có catalog/type surface dùng chung | `execute-api.ts` mô tả `mcp.call`; gateway giữ entries riêng và refresh nguyên tử | Sinh description, namespace bindings và discovery từ cùng allowed catalog; ghim version/hash. Bound kích thước catalog/bootstrap; tên không hợp lệ/reserved/prototype/collision phải có mapping chính xác, không dùng metadata như mã thực thi. |
| Sandbox chưa nhận catalog | `sandbox/runner.js` bootstrap có `args`, `mcp.call`, `mcp.text/json` | Truyền snapshot data-only qua bounded IPC lúc execute khởi động; tạo namespaces và `codemode.search/describe` tra cục bộ, không upstream call hay model round trip. |
| Preflight chưa hiểu namespace calls | `src/execution/preflight.ts` chỉ trích static `mcp.call`; `execute-api.test.ts` có multi-denial/configSuggestions | Mở rộng static references cho namespace/bracket calls qua mapping; giữ preflight cũ và broker runtime cho computed targets. Snapshot không cấp quyền dispatch. |
| Return types chưa có contract | Sandbox nhận raw MCP envelope; upstream có thể thiếu output schema hoặc có partial `structuredContent` (T08/T09) | Wrapper trả raw envelope: `Promise<McpToolResult<T>>` khi schema hỗ trợ, thiếu schema dùng `unknown`. Giữ full envelope/helpers; không tự ưu tiên partial structuredContent, bỏ metadata/error hoặc suy đoán domain return type. Unsupported schema phải hiện rõ. |
| Full trace đang trả về model | `handleExecuteToolCall` trả `trace`; T09 đo ~610 proxy tokens/execute cho trace | Tách host audit sink và response serializer; audit bounded/redacted gồm execution ID, policy versions, timing và terminal status. Chốt backpressure/write-failure behavior, không mất audit âm thầm; mặc định không log arguments/results/credentials. |
| Summary dễ đếm sai | `trace.ts` có success/error/blocked/timed_out/cancelled; preflight return trước runner | Chốt counters/audit cả early exits; counters không phụ thuộc trace đã truncate. Không suy ra skipped branches; giữ timeout/cancel trong audit và terminal error. |
| OUTPUT_LIMIT chưa sạch | T08/T10: output >256 KiB thành `TOOL_ERROR` kèm QuickJS assertion | Root-cause và sửa ownership/serialization/limit path; không chỉ đổi tên mọi TOOL_ERROR. Re-qualify với digest mới. |
| Bench giả định surface cũ | `bench/README.md`: discovery batches/full trace; billed reconstruction dùng skeleton trace | Adapter theo surface version; giữ bench-v1/rubric/denominator/categories, reconstruction theo actual response và host observations. Old raw reports bất biến. |

Graph MCP không có trong tool catalog của phiên mở task; GAP dựa trên source và tests đọc trực tiếp, không coi thiếu graph là thiếu implementation.

## Contract mục tiêu

- Giữ tên MCP `execute`, input `{code: string, arguments?: object}`; code vẫn là JavaScript async body. TypeScript signatures trong description là tài liệu, không thêm TypeScript runtime ngầm.
- Pattern 1 cho catalog nhỏ: tất cả signatures được allow có sẵn trong description; model có thể execute ngay lần đầu. `codemode.search/describe` chỉ tra allowed snapshot, không tiết lộ denied schema. Snapshot cố định trong execution; execute sau reload nhận snapshot mới trong cùng MCP session. Notify list-changed khi policy reload/degraded/recovery làm description đổi; stale description không vượt broker.
- Giữ `mcp.call/text/json` tương thích để xử lý full envelopes/explicit refs; namespace calls chỉ là wrapper qua cùng broker. Denied refs xác định tĩnh vẫn nhận exact configSuggestions trước container; dynamic deny fatal, không auto-grant/retry/resume/fallback.
- Response thành công: `{"status":"succeeded","result":{},"warnings":[],"truncations":[],"totalBytes":12345,"traceSummary":{"calls":6,"succeeded":6,"failed":0,"blocked":0}}`. Failure giữ structured `error` và status hiện hành. Không gửi full trace qua text, structuredContent, `_meta` hay tool khác. Warnings/truncations luôn là arrays; giữ ý nghĩa byte accounting hiện hành, không đổi thành response wire size.
- Summary: `calls` đếm call attempts đã ghi nhận, kể cả bị chặn; `failed` gộp error/timeout/cancel, `blocked` tách riêng; `calls = succeeded + failed + blocked`. Preflight denial không tạo call attempt giả: counters bằng 0, denied refs trong error và audit. Audit vẫn phân biệt timeout/cancel, call identity, policy version, timing và truncation.
- Amendment R9: timing/per-call detail thuộc host audit; model nhận summary + terminal status/warnings/truncations. R6/S5 vẫn đòi trace đủ bằng chứng ở host. Giữ quota trace; không mở rộng thành production persistence/multi-user service.
- Pattern 2 (compact index + lazy describe) dành cho task sau nếu catalog lớn gây chi phí đã đo; không thêm adaptive threshold chưa có evidence ở T11.

## Work checklist

- [ ] Ghi `in_progress` trước khi sửa behavior; freeze amendment phương pháp T11 và scenario bổ sung trước chạy lấy số.
- [ ] Implement allowed catalog/signatures/safe mapping; description, namespace bindings và local discovery nhất quán với snapshot, có size bounds.
- [ ] Update gateway registration, policy/list refresh notifications, disabled behavior và migration; direct top-level search/describe không còn dispatch trong Code Mode mới.
- [ ] Extend preflight namespace refs; giữ broker reload/revocation/degraded behavior và native parity.
- [ ] Implement in-sandbox `codemode.search/describe`; verify không tạo upstream dispatch riêng.
- [ ] Implement slim serializer + host audit sink, summary/early exits và failure handling; benchmark lấy host timing mà không đưa trace lại model.
- [ ] Fix OUTPUT_LIMIT bằng root-cause evidence; verify dưới/đúng/trên byte limit, multibyte; unsupported/cyclic values vẫn phân loại đúng.
- [ ] Rebuild image, ghi digest/runtime/QuickJS/profile; re-qualify T05/T06/T07/T08 liên quan và disable/rollback rehearsal. Evidence cũ không tự chuyển sang image mới.
- [ ] Update bench adapters/transcript reconstruction/report breakdown theo response thật, pin surface/catalog hashes; giữ historical T09 reports.
- [ ] Chạy model-free baseline cũ và scenarios bổ sung, rồi billed reps nhỏ theo protocol đã freeze; ghi cả failed/denied/retry/rerun.
- [ ] Reconcile ADR 004/005, architecture/security/configuration/operations/client docs, README và release matrix theo kết quả thật.

## Gate đo lại và kill criteria

1. **Regression/security trước:** build/unit checks; Docker tests với `KZ_RUN_CONTAINER_TESTS=1` và image mới; live isolation gate; client probe và disable/rollback rehearsal. Bao phủ namespace preflight denial, dynamic denial, revoke giữa execution, invalid reload/recovery, caught tool error/warnings, envelope fidelity, cancellation/terminal-once, quotas và audit/summary consistency. Suite bỏ qua Docker không là evidence container.
2. **Primary benchmark bất biến:** chạy lại bench-v1 T09 cùng dataset hash, prompt goal, golden rubric, native parallel schedule, S3 rule (≥60%, gap ≤20pp), tokenizer và S1/S2 denominator. Native tối ưu model-free vẫn 4 turns; Code Mode schedule mới có thể 2 nếu thực tế không cần discovery. Billed dùng turns quan sát trên từng pinned client; không thay native failed reps bằng scripted 4-turn denominator. Completion-conditioned chỉ là sensitivity.
3. **Bổ sung đăng ký trước:** fan-out lớn, chuỗi dependency sâu, warm-session nhiều episodes đo discovery amortization ở cả hai arms; cố định DAG, kích thước, reps, thứ tự, session reuse, quotas, rubric trước chạy. Report riêng từng scenario, không gộp để cứu primary gate. Thêm full-structuredContent sensitivity đối xứng hai arms cho caveat native 0/18; không sửa bench-v1 gốc.
4. **Token accounting:** S2 tính toàn bộ execute envelope mới gồm summary/warnings/error. Tool definitions/discovery theo categories T09 và có trong tool-channel sensitivity. Báo bytes/proxy tokens của generated signatures/catalog và Tier A client usage (input/output/cache/cost nếu có), cả cold/warm session. Không giấu prompt overhead hoặc gọi proxy là billed savings. Reconstruction dựa trên serialized response mới, khai báo nguồn; không dùng skeleton trace cũ hay số dự phóng.
5. **Billed nhỏ:** freeze client/model pins, reps, budget/stop rule trước chạy; giữ guards runner hiện hành. Run cũ được duyệt không là ngân sách vô hạn cho run mới. Lưu raw checkpoint và lý do excluded pre-episode harness failures. S3 pass trước xét S1/S2; release còn yêu cầu native hoàn thành task như T10.
6. **Dừng đầu tư theo workload (Human chọn phương án 1 ngày 2026-12-14):** sau redesign, nếu primary billed S1 <50% hoặc S2 <30% trên một trong hai client đã pin, ghi primary gate là fail và dừng đầu tư tối ưu gateway Code Mode cho workload primary đã đo; không đổi denominator/category/workload hậu nghiệm hay mở vòng tinh chỉnh đo lường để cứu kết quả. Không suy rộng thành đóng toàn bộ hướng gateway Code Mode. S3 fail/thiếu evidence → S1/S2 blocked, không claim pass/default-enable. Scenario bổ sung positive không ghi đè primary miss; chỉ là evidence riêng cho workload tương ứng, không tự cấp phép đầu tư tiếp hoặc phát hành. Ghi quyết định và khuyến nghị native/client orchestration cho workload miss; không tự retirement toàn gateway, xóa lõi policy/native hay evidence.
7. **Release:** chỉ xét lại default-enable sau security/correctness/clients/docs và billed S1/S2 đều pass; mở T11 không cấp phép bật mặc định.

## Dự phóng, chưa phải evidence

- Shallow round trips: 2 (`execute` + final) so với native hoàn thành tối ưu 4 → kỳ vọng giảm 50%; không bảo đảm billed denominator.
- Intermediate: result ~423 + summary ~80 + envelope ~50 ≈553 so với native hoàn thành 844 → kỳ vọng giảm ~34%. Types tăng prompt tokens; phải đo Tier A/tool-channel, không cam kết catalog chỉ tốn vài trăm tokens.
- Phương án thay thế: native Code Mode/agent loop phía client giảm vận hành gateway execute. T09 cho thấy khác biệt completion trên fixture partial-envelope, chưa chứng minh ưu thế phổ quát; full-structuredContent sensitivity bắt buộc trước diễn giải rộng.

## Evidence và trạng thái

Chưa có implementation/verification mới. Baseline: [T09](T09-benchmark.md), [T10](T10-release-gates.md), [release matrix](../release-checklist.md), `bench/README.md`. Khi thực hiện, ghi command, actual results, git state, image/catalog/surface hashes, client/model versions, raw report paths và limitations. Không đánh dấu verified bằng dự phóng.
