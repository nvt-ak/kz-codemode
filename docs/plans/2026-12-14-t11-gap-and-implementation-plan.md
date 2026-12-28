# T11 — GAP và kế hoạch triển khai sau đối chiếu source

Ngày: 2026-12-14. Phạm vi được yêu cầu: GAP analysis và kế hoạch, chưa triển khai behavior.

## Baseline và quyền sở hữu

- Repository: `kz-codemode`; branch `main`; HEAD `c3ef5a2a72a1e883dc2c21da20aa3538cc0590e7`.
- Trước phiên này đã có thay đổi ở `docs/README.md`, `docs/roadmap.md`, `docs/tasks/README.md` và bản nháp untracked `docs/tasks/T11-execute-surface-redesign.md`. Giữ nguyên các thay đổi đó; không nhận là sản phẩm của phiên này.
- Tài liệu này bổ sung bằng chứng source và thứ tự thực hiện, không thay thế quyết định T10 hay tự phê duyệt implementation/billed runs/default-enable.
- CodeGraph đã được khởi tạo tại checkout hiện tại bằng `env ASDF_NODEJS_VERSION=22.23.4 codegraph init -i /Users/nvt/Documents/Workspace/Kaopiz/kz-codemode`; `.codegraph/` để untracked. Dùng CodeGraph thay GitNexus theo standing authorization.
- Không cần task worktree cho tài liệu-only. Trước code edit đầu tiên, implementation phải tạo dedicated worktree và init CodeGraph tại chính worktree đó.

## GAP đã xác minh

| GAP | Bằng chứng hiện tại | Hướng xử lý / acceptance |
| --- | --- | --- |
| Discovery ở ngoài execution | `src/gateway.ts:310` list `search`, `describe`, và execute khi isolation gate approved; handlers tại `src/gateway.ts:374` và `src/gateway.ts:392` | Profile Code Mode mới chỉ quảng cáo/dispatch `execute`; khi execute disabled, list rỗng và direct execute fail-closed. Native endpoint giữ nguyên. Cập nhật disable rehearsal. |
| Discovery đang bao gồm metadata denied | Search duyệt mọi entry rồi gắn permission; describe trả original tool. `src/gateway.ts:374` | Catalog mới chỉ chứa tools đang allow; không đưa denied schemas vào description hoặc sandbox. Giữ exact denied refs/configSuggestions cho explicit calls, không biến discovery thành auto-grant. |
| Signatures chưa tồn tại | Static definition tại `src/execution/execute-api.ts:23` hướng dẫn `mcp.call` và discovery ngoài | Sinh declarations, alias mapping và discovery từ một allowed snapshot có hash/version. Không giả định upstream luôn có output schema. Mapping deterministic, xử lý reserved names/collision/prototype keys; metadata là data, không nối thành mã thực thi tùy ý. |
| Policy reload chưa cần refresh description trước đây | `reloadPolicy` tại `src/gateway.ts:98` thay snapshot/degraded nhưng không gửi tool-list notification; upstream refresh có notification riêng | Rebuild surface và gửi list-changed khi grant/revoke/degraded/recovery. Snapshot execution cố định nhưng broker vẫn kiểm tra live policy trước từng dispatch. Stale client description không tạo quyền. |
| IPC chưa có catalog | Init payload tại `src/execution/container.ts:119`; runner options tại `src/execution/runner.ts:11`; sandbox bootstrap tại `sandbox/runner.js:155` | Truyền catalog data-only, bounded, qua runner/container/bootstrap. Namespace wrappers vẫn gọi cùng broker; local search/describe không dispatch upstream. Kiểm thử payload quá giới hạn và catalog rỗng. |
| Preflight chỉ biết `mcp.call` | `extractStaticMcpCalls` tại `src/execution/preflight.ts:613`, `preflightExecuteCode` tại `src/execution/preflight.ts:643` | Bổ sung static namespace/bracket refs theo alias mapping. Computed refs vẫn qua runtime deny. Không hứa phân tích được mọi chương trình JS. |
| Trace đi thẳng ra model | `src/execution/execute-api.ts:309` trả trace; `src/gateway.ts:422` serialize response thành text | Tách host audit và model serializer; không để trace rò lại qua text/structuredContent/_meta. Response thêm execution ID, summary, warnings/truncations arrays; giữ terminal error/status và byte semantics. |
| Summary không thể chỉ đếm trace giữ lại | Trace quota có thể throw trước push tại `src/execution/trace.ts:49`; early exits nằm trước UUID tại `src/execution/execute-api.ts:218` | Đếm attempts độc lập với trace retention; định nghĩa conservation `calls = succeeded + failed + blocked`. Preflight denial không tạo attempts giả. Audit mọi request đã được handler tiếp nhận, kể cả early exits. |
| Output limit có nhiều lớp khác nhau | `sandbox/runner.js:318` map caught exceptions thành TOOL_ERROR; `src/execution/state.ts:201` dùng QUOTA_EXCEEDED với details OUTPUT_LIMIT; container còn giới hạn stdout riêng | Phân biệt final-result limit, IPC/frame limit và serialization errors. Root cause QuickJS chưa được tái hiện ở phiên này; không kết luận cleanup assertion là nguyên nhân chỉ từ tài liệu cũ. Cần red-first và chốt public error contract trước sửa. |
| Benchmark reconstruction phụ thuộc trace cũ | `skeletonTraceStats` tại `bench/runner-billed.mjs:332`, reconstruction tại `bench/runner-billed.mjs:354`; categories tại `bench/README.md:100` | Version surface adapter; lấy response thật hoặc reconstruction được công khai là estimate. Không cộng skeleton trace cũ cho response mới; không bỏ signatures khỏi accounting. Historical reports bất biến. |

## Kiến trúc đề xuất

1. Catalog builder chạy host-side: input entries + policy; output immutable allowed catalog, safe binding map, declarations và hash. Namespace wrappers trả raw MCP envelope, không tự bỏ metadata/error hoặc ưu tiên partial structuredContent.
2. Gateway tạo description từ catalog; mỗi execute nhận snapshot hiện tại. Catalog là tài liệu/khả năng khám phá, không phải quyền dispatch.
3. Sandbox nhận data-only snapshot; tạo `codemode.search/describe` và bindings cục bộ. Giữ `mcp.call/text/json` cho compatibility và explicit refs. TypeScript declarations là tài liệu, code chạy vẫn là JavaScript.
4. Broker/state giữ authority hiện hành. Summary counters và audit host-side bổ sung mà không thay terminal-once/cancellation/quota semantics.
5. Model serializer trả result/error, execution ID, warnings, truncations, totalBytes và traceSummary. Chi tiết per-call chỉ ở host; không thêm MCP tool đọc trace cho model trong T11.

### Quyết định vận hành cần freeze trước implementation

- Audit sink: đề xuất local bounded, metadata-only, có retention; scrub error messages/details vì upstream có thể chứa dữ liệu nhạy cảm. Không mặc định ghi arguments/results/code/credentials.
- Đề xuất fail-closed khi không tiếp nhận được audit trước dispatch; nếu sink lỗi sau dispatch, không báo success giả và không tự rerun. Đây không phải atomic transaction: call đã dispatch không được rollback.
- Freeze giới hạn catalog/declarations/IPC, retention và hành vi lỗi audit bằng constants/config và tests; chưa có số đo để đặt adaptive threshold pattern 1/2.

### Quyết định Human đã chốt — 2026-12-14

- Human chọn phương án 1: primary billed miss thì dừng đầu tư tối ưu cho workload đã đo, không đóng toàn bộ hướng gateway Code Mode. Đã đồng bộ mục 6 trong gate T11.
- Giữ nguyên ngưỡng S1/S2, S3 prerequisite, denominator/categories và primary verdict. Scenario bổ sung không cứu primary fail; evidence chỉ áp dụng cho workload tương ứng, không tự cấp phép đầu tư tiếp/default-enable.
- Quyết định này chỉ chốt phạm vi dừng đầu tư; không cấp quyền implementation, billed runs, push/deploy hoặc bật mặc định. Các quyết định audit/catalog còn lại vẫn cần freeze trước implementation.

## Thứ tự triển khai và kiểm chứng

| Bước | Write scope dự kiến | Kiểm chứng bắt buộc |
| --- | --- | --- |
| 0. Setup / contract freeze | Dedicated task worktree; T11 method amendment | Verify repo/base/path/ownership; CodeGraph init; kiểm tra active jobs. Chốt contracts trên, chưa tiêu ngân sách billed. |
| 1. Catalog | Catalog module mới, gateway và tests liên quan | Allowed-only, unsupported schemas, deterministic hash/mapping, reserved/colliding names, payload bounds, reload notifications và native parity. |
| 2. Bootstrap / preflight | Runner options, container init, sandbox runner, preflight và tests | Search → describe → namespace call trong một execute; zero discovery dispatch; static/dynamic deny, revocation và envelope fidelity. |
| 3. Audit / slim response | Execute API, trace/state/broker nếu cần, gateway serializer và tests | Early exits có ID/audit, caught errors có warnings, exact counters, trace limit, sink failure, timeout/cancel/terminal-once; không leak raw trace. |
| 4. OUTPUT_LIMIT riêng | Sandbox/output-limit paths và regression tests | Reproduce baseline trước fix; dưới/đúng/trên byte limit, UTF-8 multibyte, cyclic/non-JSON, output frame overhead và QuickJS handle cleanup. Không đổi mọi TOOL_ERROR thành OUTPUT_LIMIT. |
| 5. Re-qualification | Image và integration/client fixtures; docs | Build image mới, ghi digest; container tests, live isolation gate, client probe, disable/rollback rehearsal. Evidence image cũ không tự áp dụng image mới. |
| 6. Benchmark | Bench adapters/tests và protocol amendment | Giữ bench-v1 dataset/rubric/categories/denominator, thêm scenario riêng; ghi signatures/cold/warm overhead. Model-free trước, billed sau khi ngân sách và pins được duyệt. |

Không cần pause/replay/rollback/snippets trong scope này. Không rebuild sandbox, chạy billed clients hay bật mặc định trong giai đoạn GAP/plan.

## Evidence và giới hạn phiên này

- CodeGraph: `codegraph_context`, `codegraph_files`, `codegraph_impact` với projectPath chính xác; impact của `handleExecuteToolCall`, `preflightExecuteCode`, `executeCode` dẫn tới gateway/CLI. Đã đối chiếu source; graph không bao phủ đầy đủ mọi test/dynamic JS reference nên bảng trên bổ sung bằng source và integration fixtures.
- `codegraph init` lần đầu exit 126 do asdf chưa chọn Node; rerun với `ASDF_NODEJS_VERSION=22.23.4` exit 0, index 63 files. Không sửa `.tool-versions`.
- `git diff --check` trước thêm tài liệu: exit 0. Không chạy build/tests/Docker/benchmark vì chưa sửa behavior; không tái xác nhận số liệu T09/T10 như kết quả mới.
- Chưa đối chiếu tài liệu Cloudflare/Claude trên mạng; đề xuất được đánh giá từ repo, không chứng nhận các mô tả vendor trong tin nhắn đầu vào.
- Task: T11 nội bộ; no OpenProject task ID. Không external write, push, commit, branch mới hay thay đổi field OpenProject.
