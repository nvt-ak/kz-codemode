---
title: kz-codemode Read-only Code Mode - Plan
type: feat
date: 2026-12-12
topic: readonly-code-mode
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-brainstorm
execution: code
readiness: implementation-ready
---

# kz-codemode Read-only Code Mode - Plan

## Goal Capsule

**Objective:** Claude Code và Codex lấy đủ context để implement một task từ nhiều MCP nội bộ qua một execution, giảm các vòng quay lại model giữa những bước có thể điều phối bằng code.

**Product authority:** Product Contract dưới đây ghi nhận phạm vi và các tradeoff đã được người dùng xác nhận trong cuộc hội thoại ngày 2026-12-12. Đây là tài liệu yêu cầu, chưa phải thiết kế triển khai và chưa chứng minh runtime an toàn hay hiệu quả benchmark.

**Open blockers:** Không còn quyết định sản phẩm bắt buộc phải giải quyết trước khi lập kế hoạch. Việc bật execute vẫn bị chặn cho đến khi isolation tối thiểu được kiểm chứng theo R5.

---

## Product Contract

### Summary

Bổ sung Code Mode read-only cho kz-codemode: agent gửi JavaScript điều phối nhiều MCP calls, gateway kiểm tra quyền từng call và trả dữ liệu tổng hợp cuối cùng cùng warnings và trace tóm tắt. Cấp thêm quyền không yêu cầu mở phiên agent mới.

### Problem Frame

Khi implement task, agent cần lấy nội dung task từ kz-project, tìm và đọc tài liệu, rồi dùng CodeGraph để tìm code liên quan, kiểm tra impact và tests. Nếu mỗi bước phụ thuộc kết quả trước đều quay lại model, agent phải đọc nhiều output trung gian và chờ nhiều lượt trước khi có đủ context.

Code Mode chuyển phần điều phối xác định sang chương trình: gọi tool, truyền dữ liệu giữa các bước, chạy nhánh độc lập song song, lọc và tổng hợp. Nó không loại bỏ dependency dữ liệu, không làm giảm số MCP calls một cách mặc định và không thay thế những quyết định ngữ nghĩa cần model suy luận mới.

### Primary User and Representative Flow

Người dùng chính là developer dùng Claude Code hoặc Codex với nhiều MCP nội bộ trong môi trường local, một người vận hành tin cậy.

Workflow đại diện nhận task ID và thực hiện:

1. Lấy task từ kz-project.
2. Tìm tài liệu theo thông tin task; đọc các kết quả liên quan.
3. Tra CodeGraph để tìm các thành phần code, impact và tests liên quan.
4. Chạy song song các nhánh không phụ thuộc nhau; giữ thứ tự các bước có dependency.
5. Lọc và tổng hợp thành context bundle gồm task, tài liệu, affected code và tests.
6. Trả bundle cho agent để tiếp tục suy luận và implement.

Tên MCP tools, schema, số lượng tài liệu và tiêu chí chọn kết quả cụ thể phải được xác minh khi chuẩn bị workload; các bước trên không khẳng định API nội bộ hiện có.

### Requirements

**Orchestration and discovery**

R1. Claude Code và Codex có thể dùng một lần gọi execute để chạy chương trình JavaScript thực hiện nhiều calls qua nhiều MCP upstream, gồm dependency tuần tự, branching và các nhánh độc lập song song. Agent vẫn có thể cần discovery trước execute hoặc một lượt suy luận tiếp theo sau khi nhận kết quả.

R2. Chương trình có thể truyền dữ liệu giữa các bước, lọc và tổng hợp output. Gateway không chứa model reasoning loop riêng; logic cần đánh giá ngữ nghĩa mới được trả về agent.

R3. Discovery phân biệt tool có thể thực thi và tool chưa được allow. Việc nhìn thấy tool/schema không cấp quyền thực thi và không được mô tả như cơ chế bảo vệ catalog nhạy cảm.

**Permissions and isolation**

R4. Người vận hành khai báo allowlist theo từng cặp server/tool, mặc định từ chối. Chỉ tools đã được xem xét là read-only được cấp quyền trong milestone này. Không tự cấp quyền dựa vào tên, description, readOnlyHint hoặc việc tool mới xuất hiện trong catalog. Gateway kiểm tra quyền ngay trước mỗi inner call; generated code không thể sửa policy.

R5. Chỉ bật execute sau khi kiểm chứng isolation tối thiểu: generated code không nhận credentials hoặc quyền trực tiếp của gateway, không truy cập Node.js, filesystem, process hoặc network trực tiếp. Mọi truy cập dịch vụ phải qua capability gọi MCP actions đã được cấp phép. Chặn cú pháp hoặc Node worker thread đơn thuần không được xem là bằng chứng đủ cho isolation. Read-only không đồng nghĩa dữ liệu không nhạy cảm.

R6. Tool chưa allow phải bị chặn trước khi gửi upstream và được ghi vào trace. Gateway cung cấp gợi ý cấp quyền đúng cặp server/tool để người vận hành xem xét, không tự áp dụng và không đề xuất wildcard thay cho quyền cụ thể. Preflight cố gắng tổng hợp các references chưa allow có thể xác định tĩnh; kiểm tra runtime vẫn bắt buộc với mọi call, kể cả lựa chọn động.

R7. Policy được hot-reload nguyên tử, không yêu cầu mở phiên Claude Code/Codex mới, tạo lại MCP session, reconnect upstream hoặc restart gateway. Execution đã bị chặn không tự resume; sau khi cấp quyền, agent gọi execute mới và chạy lại từ đầu trong cùng phiên. Nếu code bắt lỗi từ chối, nhánh khác có thể tiếp tục theo R8; call bị từ chối không tự được phát lại.

**Failures, results and limits**

R8. Mặc định lỗi làm execution dừng. Chương trình được phép dùng try/catch rõ ràng cho bước không bắt buộc; gateway vẫn ghi nhận lỗi và cảnh báo khi trả kết quả một phần. Không có retry tự động mặc định. Việc dừng hoặc hủy không được mô tả là rollback upstream.

R9. Output gồm giá trị cuối do chương trình return cùng trạng thái, warnings, timing và trace tóm tắt do gateway quản lý. Không tự đưa toàn bộ raw MCP output trung gian trở lại context agent. Trace phân biệt các calls đã chạy thành công, thất bại, bị từ chối hoặc bị hủy; bước bị bỏ qua chỉ được khẳng định khi có bằng chứng, không suy ra mọi nhánh code chưa chạy.

R10. Execution có giới hạn tổng thời gian, số calls, concurrency và kích thước output. Khi chạm giới hạn, gateway phải thông báo rõ trạng thái và dữ liệu thiếu/bị cắt, không trả thành công đầy đủ một cách im lặng. Giá trị giới hạn và hành vi cancellation chi tiết thuộc lập kế hoạch.

R11. Không tuyên bố policy của execute bảo vệ toàn gateway nếu native proxy hoặc đường gọi khác vẫn cho phép vượt policy. Kế hoạch phải xác định rõ native mode bị giới hạn, tắt hay giữ như đường truy cập tin cậy riêng; không được biến nó thành fallback ngầm khi execute từ chối quyền.

**Validation**

R12. Kiểm chứng workflow đại diện trên cả Claude Code và Codex, ghi phiên bản client, upstream, runtime và điều kiện thử nghiệm. Benchmark native baseline và Code Mode dùng cùng tập task, cùng dữ liệu và cùng tiêu chí đúng; tính cả discovery, lỗi và lượt chạy lại cần thiết để hoàn thành task.

### Key Decisions

- D1. JavaScript orchestration read-only thay cho việc chỉ gom danh sách calls không có dependency binding. Chưa chọn thư viện hay executor. (session-settled: user-confirmed, qua xác nhận milestone và bản tổng hợp phạm vi)
- D2. Isolation tối thiểu là điều kiện bật execute; chỉ hardening remote/multi-user và sandbox production được hoãn. (session-settled: user-confirmed, sau khi phân biệt read-only và isolation)
- D3. Allowlist thủ công theo từng tool, mặc định từ chối, kiểm tra tại gateway từng inner call. (session-settled: user-confirmed, sau khi thảo luận tool mới và permission suggestions)
- D4. Cấp quyền hot-reload trong cùng phiên; chạy lại execution thay vì giữ stack rồi resume. Đổi lại phải đọc lại dữ liệu và chạy lại các bước read-only đã hoàn thành. (session-settled: user-confirmed, sau khi thảo luận phạm vi phiên và nguy cơ resume)
- D5. Mặc định dừng khi lỗi, cho phép try/catch rõ ràng; output cuối kèm warnings và trace do gateway quản lý. (session-settled: user-confirmed, lựa chọn 3 cho lỗi và lựa chọn 1 cho output)
- D6. Chọn mô hình Code Mode, không mặc định nhận Shift Labs hoặc Cloudflare làm dependency. Chọn runtime theo bằng chứng isolation, compatibility và fidelity. (session-settled: user-confirmed, trong xác nhận bản tổng hợp)
- D7. Các ngưỡng S1–S5 là mục tiêu nghiệm thu cần đo, không phải số liệu hiệu quả đã có. (session-settled: user-confirmed, xác nhận ngưỡng benchmark)

### Success Criteria

S1. Giảm ít nhất **50% model round trips** để hoàn thành các workload đại diện so với native MCP baseline.

S2. Giảm ít nhất **30% intermediate tokens** đưa trở lại model so với cùng baseline. Phương pháp đo phải công bố riêng token discovery, kết quả cuối và output trung gian, tránh chuyển output sang một nhóm khác rồi coi là tiết kiệm.

S3. Không giảm độ chính xác và độ đầy đủ của context bundle: thông tin task, tài liệu liên quan, affected code và tests được đánh giá theo cùng rubric với baseline. S1 và S2 chỉ có giá trị khi S3 đạt.

S4. Báo cáo latency end-to-end p50/p95, điều kiện chạy và tỷ lệ lỗi; chưa đặt ngưỡng latency bắt buộc cho POC.

S5. Mỗi execution có trace đủ phân biệt calls đã thực hiện, bị chặn, thất bại hoặc bị hủy. Không có dispatch tới tool chưa được allow và không bật execute trước khi vượt gate R5.

### Acceptance Examples

- A1 — R1, R2, R9: Sau discovery cần thiết, một execute lấy task, tìm/đọc tài liệu và truy vấn impact/tests qua nhiều MCP; các nhánh độc lập chạy song song và agent nhận context bundle thay vì toàn bộ raw output.
- A2 — R4, R6: Workflow dùng hai tools chưa allow xác định được tĩnh; preflight báo cả hai để người vận hành xem xét. Tool được chọn động vẫn bị kiểm tra trước dispatch và không chạy nếu chưa allow.
- A3 — R7: Người vận hành cấp thêm quyền; agent giữ nguyên phiên và MCP session, gọi execute mới thành công mà không restart gateway. Execution cũ không tự tiếp tục.
- A4 — R8, R9: Một tài liệu tùy chọn không đọc được; try/catch cho phép tiếp tục, nhưng output có warning và trace lỗi. Lỗi không được bắt làm execution dừng với trạng thái rõ ràng.
- A5 — R5, R10: Generated code thử truy cập host hoặc vượt giới hạn execution; thử nghiệm phải xác nhận boundary và cơ chế giới hạn có hiệu lực trước khi bật tính năng. Không lấy việc chặn một ví dụ đơn lẻ làm chứng nhận sandbox production.

### Scope Boundaries

**In scope:** Local-first, một người vận hành tin cậy; nhiều MCP upstream; JavaScript orchestration read-only; discovery có trạng thái quyền; isolation tối thiểu; allowlist, permission suggestions và hot-reload; kết quả tổng hợp và trace; kiểm chứng hai client; benchmark so với native.

**Deferred for later:** Write tools; approval/resume execution đang chạy; thiết kế retry nâng cao; hardening sandbox production; remote/multi-user, identity và quyền theo principal; cơ chế bảo vệ catalog nhạy cảm nếu cần. Hoãn các mục này không nới lỏng R4–R5.

**Outside this product's identity for this milestone:** Thay thế agent reasoning loop, biến toàn bộ task implement thành một call bắt buộc, hoặc đảm bảo mọi workflow chỉ cần một model round trip. Cũng không đặt mục tiêu tương thích mọi tính năng MCP hay mọi upstream chưa kiểm thử.

### Dependencies and Assumptions

- Có thể chọn một tập MCP tools thực sự read-only và đủ quyền đọc cho workload đại diện; người vận hành chịu trách nhiệm xem xét scope dữ liệu trước khi allow.
- Các đoạn orchestration xác định chiếm đủ tỷ trọng để có thể đạt mục tiêu round trips/token; benchmark có thể bác bỏ giả định này.
- Có runtime đáp ứng isolation tối thiểu trong môi trường local mục tiêu. Nếu chưa chứng minh được, execute giữ trạng thái chưa bật, không chuyển sang chạy Node thiếu isolation để đạt tiến độ.
- Native baseline phải phản ánh khả năng parallel tool use hợp lệ của client, không cố ý serialize các bước độc lập để làm lợi cho Code Mode.

### Open Questions

**Resolve Before Planning:** Không có.

**Deferred to Planning:**

- Runtime/executor, boundary kiểm chứng isolation và chiến lược chọn/tái sử dụng SDK.
- Ánh xạ server/tool thành bindings JavaScript, bảo toàn MCP results trong runtime và cách xử lý schema không hỗ trợ.
- Giá trị budgets, cancellation của các calls đang chạy, và policy changes trong execution đang hoạt động; R4 và R7 vẫn phải được giữ.
- Cơ chế vận hành hot-reload, gợi ý quyền và thông báo để agent biết có thể thử lại; không mặc định có UI/popup hay tự động retry.
- Native mode theo R11, workload/fixture, rubric đánh giá bundle và phương pháp đo tokens/round trips.

### Reference Context

Tài liệu nền trong repo: [project brief](../project-brief.md), [architecture](../architecture.md), [security model](../security-model.md), [roadmap](../roadmap.md), [testing và benchmarks](../testing-benchmarks.md), [sandbox ADR](../adr/004-sandbox.md). Kế hoạch triển khai phải đối chiếu source và tests hiện hành; các liên kết này không chứng nhận tính năng hoặc bảo đảm an toàn đã được triển khai.

Nguồn tham khảo mô hình, không phải dependency đã chọn:

- [Shift Labs Codemode](https://github.com/shift-labs-ai/codemode)
- [Cloudflare Code Mode package](https://github.com/cloudflare/agents/blob/main/packages/codemode/README.md)
- [quickjs-emscripten security model](https://github.com/justjake/quickjs-emscripten/blob/main/doc/SECURITY.md)
- [Docker Engine resource constraints](https://docs.docker.com/engine/containers/resource_constraints/)
- [Docker none network driver](https://docs.docker.com/engine/network/drivers/none/)

Đặc điểm phiên bản, license và security guarantees của dependency phải được xác minh ở giai đoạn lựa chọn, không kế thừa từ mô tả tham khảo.

---

## Technical Context and Gap Analysis

### Current baseline

- `src/gateway.ts` đang gộp upstream connection manager, catalog refresh, discovery MCP server, native proxy, HTTP sessions và timeout handling trong một module. Discovery chỉ có `search` và `describe`; native mode chuyển tiếp từng call tới upstream.
- `src/config.ts` chỉ mô tả upstream transports và timeout. Chưa có policy, executor, budgets, runtime profile hay trạng thái enablement của execute.
- Public tool names là hash ổn định của cặp server/tool. Catalog refresh thay thế snapshot sau khi tải xong; chưa có reconnect tự động.
- Native mode hiện được chọn qua `/mcp?codemode=false` và không có authorization. Một số tài liệu nói `/native`, nhưng source không phục vụ path đó.
- Tests hiện dùng Node test runner, mock stdio và mock Streamable HTTP. Chưa có test executor, policy reload, isolation, client thật hoặc benchmark harness.
- ADR 004 cố ý hoãn execute đến khi có threat model, isolation, policy và tests. Việc triển khai không được đổi trạng thái ADR trước khi gate isolation đạt.

### Gap to Product Contract

1. Không có `execute`, JavaScript runtime, host capability bridge, dependency binding, parallel fan-out hay result aggregation.
2. Không có classification read-only hoặc allowlist mặc định từ chối; native mode sẽ là đường vòng nếu chỉ bảo vệ execute.
3. Không có boundary cô lập code không tin cậy, container lifecycle, resource budgets hoặc kill path cho synchronous loop.
4. Không có contract cho MCP `isError`, partial result, warnings, trace, output truncation và terminal state duy nhất khi cancellation đua với late replies.
5. Không có preflight permission analysis, structured permission suggestion hoặc atomic policy reload.
6. Không có instrumentation để đo model round trips/intermediate tokens; gateway chỉ có thể cung cấp dữ liệu execution, còn client/eval harness phải ghi model-level metrics.
7. Compatibility mới được chứng minh bằng SDK/mock tests, chưa bằng phiên bản Claude Code và Codex được pin.

## Technical Approach

### Architecture

Tách trusted gateway khỏi untrusted execution thành các boundary rõ ràng:

```mermaid
flowchart LR
  Agent[Claude Code or Codex] -->|search / describe / execute| Gateway[Trusted MCP gateway]
  Gateway --> Policy[Atomic policy snapshot]
  Gateway --> Runner[Container runner]
  Runner --> Sandbox[One-shot QuickJS/WASM container]
  Sandbox -->|data-only call request| Broker[Capability broker]
  Broker --> Policy
  Broker -->|allowed call only| Upstream[MCP upstream clients]
  Upstream --> Broker
  Broker -->|bounded result| Sandbox
  Sandbox -->|final return| Gateway
  Gateway -->|result + warnings + trace| Agent
  Agent -->|native call| Native[Native proxy]
  Native --> Policy
  Native --> Upstream
```

Gateway là trust boundary duy nhất giữ upstream clients và credentials. Container không nhận config upstream, environment secrets, Docker socket, host mounts hoặc direct network. Mọi inner call đi qua broker dạng message, và broker kiểm tra current policy ngay trước dispatch. Native calls dùng cùng policy evaluator.

### Runtime decision and isolation gate

- Ứng viên ban đầu là `quickjs-emscripten` được pin phiên bản, chạy trong container dùng một lần cho mỗi execution. QuickJS cung cấp JavaScript semantics và interrupt/memory controls; container cung cấp OS boundary bổ sung.
- Container chạy với network `none`, read-only root filesystem, không host mounts, không injected credentials, non-root user, dropped capabilities, `no-new-privileges`, PID/memory/CPU limits và hard wall deadline. Không mount Docker socket. Gateway chỉ trao đổi qua kênh IPC data-only do runner kiểm soát; không dùng localhost network vì network bị tắt.
- Docker hoặc container runtime tương thích trở thành prerequisite khi bật execute. Gateway startup/discovery vẫn có thể hoạt động khi runtime vắng mặt, nhưng `execute` phải báo unavailable rõ ràng và không fallback sang Node `vm`, worker thread, child Node hoặc syntax filtering.
- QuickJS/WASM cộng container vẫn là ứng viên cần kiểm chứng, không phải bảo đảm mặc định. Spike phải thử breakout-oriented negative cases, loop/memory/output bombs, forged/replayed broker messages, malformed payloads, process cleanup, gateway shutdown và supported JS/API fidelity. Nếu không chứng minh được R5 trong threat model đã ghi, giữ execute tắt hoặc thay bằng boundary mạnh hơn.
- Container image được pin bằng digest trong release/test evidence. Dependency, WASM artifact, image provenance, licenses và advisories được ghi lại; không dựa vào floating tag.

### Execution and capability contract

- Model-facing surface giữ `search`, `describe`, thêm `execute`. Input execute gồm source JavaScript và arguments data-only; không nhận arbitrary environment, modules, imports hoặc network configuration.
- Runtime chỉ inject một API capability tối thiểu, về mặt khái niệm là `call(toolRef, args)`. Friendly bindings có thể được tạo trên API này, nhưng stable tool identity vẫn là cặp server/tool/public name từ catalog, không là property traversal tùy ý.
- Chương trình chạy trong async function, có thể `await`, `Promise.all`, branch, loop và `try/catch`. Không có `require`, dynamic import, Node globals, timers không kiểm soát, filesystem, process hoặc network APIs.
- Broker gán execution ID và monotonically increasing call ID; chỉ chấp nhận message đúng execution, đúng call đang pending và trong budgets. Payload được schema-validate và size-check ở cả hai hướng. Unknown/duplicate/late messages bị từ chối và trace lại.
- Mỗi call lấy policy snapshot hiện tại ngay trước dispatch. Nếu policy bị revoke trong execution, call chưa dispatch bị chặn; call đang chạy được cancellation best-effort nhưng không tuyên bố rollback. Policy version được ghi trên từng trace event.
- MCP result `isError: true` được chuyển thành exception có cấu trúc trong sandbox để `try/catch` hoạt động. Transport/protocol/policy/timeout/cancel errors có code riêng. Raw `content`, `structuredContent`, `_meta` và `isError` chỉ tồn tại trong bounded runtime envelope; gateway tạo final result + warnings + trace riêng, không làm mất fidelity bên trong orchestration.
- Execution state machine chỉ cho phát một terminal result: succeeded, failed, blocked, timed_out hoặc cancelled. Terminal transition đóng bridge, hủy pending calls best-effort, kill/remove container và bỏ qua late replies. Cleanup có deadline riêng và orphan detection.
- Không retry tự động. Output và trace có explicit truncation markers. Tool results, final return và trace có quota riêng để một loại không chiếm hết quota loại khác.

### Policy and hot reload

- Mở rộng config bằng policy rõ ràng theo exact server/tool identity; mặc định deny. Không dùng description, hash prefix, wildcard hoặc `readOnlyHint` làm bằng chứng cấp quyền. Config schema vẫn strict và từ chối fields không hỗ trợ.
- Parse và validate policy thành immutable snapshot có version/hash. Reload chỉ publish snapshot sau khi toàn bộ file hợp lệ. Reload lỗi giữ snapshot hợp lệ trước đó cho executions đang chạy nhưng chuyển trạng thái operator-visible degraded; calls mới bị fail-closed cho đến khi người vận hành sửa policy. Hành vi này phải được ghi rõ để tránh hiểu nhầm rằng quyền cũ tiếp tục bình thường.
- Preflight parse source theo AST để thu thập literal tool references và trả tất cả missing permissions tìm thấy. Preflight chỉ là UX: dynamic references và mọi call vẫn qua runtime check. Không thực thi code trong preflight.
- `TOOL_NOT_ALLOWED`/`TOOLS_NOT_ALLOWED` gồm exact server/tool identity, policy version và permission request ID. Suggestion tạo snippet cấu hình tối thiểu để review; gateway không ghi file và không resume execution cũ.
- Native mode giữ để compatibility và benchmark nhưng chịu cùng evaluator mặc định deny. Tool listing có thể hiển thị catalog đầy đủ cùng trạng thái permission; native `tools/call` bị chặn trước upstream. Tài liệu sửa `/native` thành endpoint thực tế hoặc source được đổi nhất quán; không duy trì hai mô tả mâu thuẫn.

### Compatibility and measurement

- Giữ native forwarding fidelity tests cho `content`, `structuredContent`, `isError`, `_meta`, progress và cancellation. Thêm execute tests cho complex JSON Schema arguments và unsupported constructs; unsupported schema phải fail rõ ràng, không silently weaken.
- Tạo deterministic workload fixture mô phỏng `get task → search/read docs → search impact/tests`, gồm dependency và parallel fan-out, optional branch failure và permission block.
- Benchmark runner chạy native và Code Mode trên cùng fixture, pinned seed/data/client versions. Native baseline dùng parallel tool calls khi dependency cho phép. Báo cáo model round trips, model-visible intermediate tokens, end-to-end p50/p95, gateway/container overhead, upstream call count, errors và retries/reruns.
- Gateway trace không thể tự biết chính xác model token usage. Client harness hoặc transcript analyzer ghi turn boundaries và token counts; phương pháp tokenization/model phải được pin. Correctness rubric chấm task, docs, affected code và tests trước khi xét S1/S2.
- Chạy smoke/integration thật với phiên bản pin của Claude Code và Codex qua stdio/Streamable HTTP phù hợp. Ghi rõ client config, endpoint thực tế và khác biệt tool-result handling; không suy compatibility từ SDK version.

## Implementation Units

### Unit 1 — Policy foundation and native closure

**Files:** `src/config.ts`, new `src/policy.ts`, `src/gateway.ts`, `src/gateway.test.ts`, `src/proxy.test.ts`, `docs/configuration.md`, `docs/client-migration.md`, `docs/operations.md`, `docs/security-model.md`.

- Add strict policy configuration, exact tool identities, immutable versioned snapshots and atomic reload lifecycle.
- Route native dispatch through the shared evaluator before upstream call; expose structured denial without leaking credentials or raw transport errors.
- Add permission metadata to discovery and correct endpoint documentation drift.
- Characterize atomic catalog behavior and existing native fidelity before refactoring dispatch out of `gateway.ts`.

**Verification:** config rejects unknown/unsafe policy forms; default deny blocks native; allow succeeds; invalid reload fails closed for new calls; revocation is observed by later calls without reconnect; docs match actual endpoint and trust boundary.

### Unit 2 — Execution protocol and trusted broker

**Files:** new `src/execution/types.ts`, `src/execution/broker.ts`, `src/execution/trace.ts`, extracted `src/upstream.ts`, `src/gateway.ts`, new execution-focused tests and `src/mock-upstream.ts`.

- Define bounded IPC messages, execution/call IDs, error taxonomy, state machine, trace and quota accounting.
- Extract upstream dispatch so native and execute share timeout, cancellation, result-fidelity and policy enforcement paths.
- Map MCP error results into catchable structured exceptions while preserving complete bounded envelopes inside execution.
- Enforce terminal-once behavior and reject duplicate, forged and late bridge messages.

**Verification:** sequential dependency, parallel calls, optional caught error, hard failure, policy denial, cancellation races, late results, quota exhaustion and metadata preservation all produce one terminal result with accurate warnings/trace.

### Unit 3 — Containerized QuickJS runner and isolation gate

**Files:** new `src/execution/runner.ts`, `src/execution/container.ts`, sandbox package/image files under a dedicated `sandbox/` directory, executor tests, build/release configuration and `docs/security-model.md`.

- Build the pinned one-shot QuickJS/WASM image and data-only bootstrap.
- Apply no-network/no-mount/non-root/read-only/capability/resource restrictions and hard kill/cleanup lifecycle.
- Implement availability probe and feature gate; absence or failed gate keeps execute disabled without weakening fallback.
- Record threat model, tested host/container runtime matrix, image digest/provenance and residual risks.

**Verification:** positive orchestration tests plus negative access, loop, memory, process, network, filesystem, malformed IPC, broker spoofing and cleanup tests. Gate must fail closed on every unsupported host profile. Passing tests supports only the documented threat model, not a blanket production sandbox claim.

### Unit 4 — Model-facing execute and permission workflow

**Files:** new `src/execution/server.ts` or equivalent discovery-server extension, `src/gateway.ts`, `src/policy.ts`, integration tests, `README.md`, `docs/architecture.md`, `docs/configuration.md`, `docs/operations.md`.

- Register execute only when runtime gate is available, or expose it with explicit unavailable status according to verified client behavior; never accept and run insecurely.
- Add AST preflight for literal references, runtime authorization, permission request IDs and minimal config suggestions.
- Return final value, warnings and summarized trace with truncation/status fields; keep intermediate raw results out of model context.
- Document same-session hot reload and rerun-from-start behavior.

**Verification:** search/describe permission state, multi-tool execute, multiple preflight denials, dynamic denial, hot reload without MCP reconnect, rerun success and no automatic resume.

### Unit 5 — Client compatibility and benchmark evidence

**Files:** new `bench/` fixtures/runner/report schema, client integration scripts or documented harness, `docs/testing-benchmarks.md`, `docs/protocol-compatibility.md`, `docs/client-migration.md`, and pinned evidence artifacts under `docs/research/` or a dedicated results directory.

- Establish deterministic representative workload and correctness rubric.
- Measure native and Code Mode with identical upstream work, valid native parallelism, discovery and reruns included.
- Verify pinned Claude Code and Codex versions and capture configuration/compatibility limits.
- Publish raw measurements and method before claiming S1/S2; report failure honestly if thresholds are missed.

**Verification:** reproducible report includes correctness gate, round trips, intermediate tokens, p50/p95, resource overhead, error/rerun rates, versions, machine, warmup, repetitions and raw observations.

### Unit 6 — Decision closure and release gate

**Files:** `docs/adr/004-sandbox.md`, `docs/adr/005-fidelity.md` if fidelity scope changes, `docs/roadmap.md`, `README.md`, release/checklist documentation.

- Update ADR 004 only from collected isolation evidence: accept the documented boundary, require stronger confinement, or keep execute deferred.
- Reconcile roadmap and user-facing claims with actual client, security and benchmark evidence.
- Enable execute by default only if isolation, policy, compatibility, correctness and outcome gates S1–S2 pass. Nếu S1–S2 chưa đạt nhưng các security/correctness gates đã đạt, giữ Code Mode experimental hoặc disabled by default; không dùng kết quả performance để nới lỏng isolation.

**Verification:** release checklist links to evidence for every gate; no document calls the runtime production-safe beyond tested scope; native and execute policy behavior is consistent.

## Dependency Order and Delivery Strategy

1. Unit 1 closes the existing native policy bypass and creates the policy primitive used by all later work.
2. Unit 2 defines the trusted broker and state machine independently of a real untrusted runtime, using a fake runner for deterministic tests.
3. Unit 3 supplies the isolated runtime and must pass its gate before execute can run generated code.
4. Unit 4 exposes execute and permission UX only on top of Units 1–3.
5. Unit 5 validates clients and measures outcomes after behavior is stable.
6. Unit 6 decides whether evidence permits release and updates claims.

This should remain one coordinated delivery stream because policy identity, broker envelopes and runtime protocol are shared artifacts. Intermediate merges must keep execute disabled. If split into reviewable pull requests, merge in the order above; no later PR may expose execute before the isolation gate lands.

## Test Strategy

- **Characterization first:** preserve existing catalog pagination, refresh, naming, transport error sanitization, progress, cancellation and native result fidelity before extracting shared dispatch.
- **Unit/property tests:** policy parsing/versioning, exact identity matching, AST preflight, message schema, quota accounting, state transitions and deterministic trace summaries. Use generated malformed/oversized messages for protocol boundaries.
- **Integration tests:** fake runner → broker → mock MCP for execution semantics; container runner → broker → mock MCP for lifecycle and isolation. Include two concurrent executions and policy revocation between inner calls.
- **Adversarial isolation tests:** direct filesystem/network/process/module access, environment discovery, CPU/memory/output bombs, malformed/replayed/late IPC and forced gateway/container termination.
- **Client smoke tests:** pinned Claude Code and Codex sessions for discovery, execute, denial, hot reload and rerun. Record client-visible errors and result sizes.
- **Benchmark/eval:** correctness gate first, then S1/S2 and latency. Run enough repetitions for p50/p95 with raw data retained; distinguish cold container startup from warm gateway/catalog state.

## Operational and Security Risks

- **Container runtime equivalence:** Docker Desktop on macOS and Docker Engine on Linux have different host boundaries. Evidence and supported matrix must name both; unsupported runtimes remain disabled.
- **Broker confused deputy:** if tool identity or arguments can be forged, sandbox code can exceed granted capability. Exact identity, per-call policy check, schema/size validation and execution-bound call IDs are mandatory.
- **Policy reload ambiguity:** keeping an old snapshot after invalid reload can look like continued authorization. New calls fail closed while degraded, and operator-visible status identifies the invalid revision.
- **Native bypass:** every native call shares policy; docs and tests must prevent regressions.
- **Read-only misclassification:** the operator owns classification, but docs must state that hints and names are not proof and that reads can expose sensitive data.
- **Cancellation and side effects:** cancellation is best-effort; even nominally read-only upstreams may log, meter or mutate hidden state. No rollback claim.
- **Output exfiltration:** no network does not prevent allowed tools from returning secrets. Result quotas, trace redaction rules and careful allowlisting remain necessary.
- **Container supply chain:** image and WASM compromise cross the intended boundary. Pin digests, verify provenance and define upgrades.
- **Benchmark gaming:** model behavior and tool parallelism can distort results. Pin model/client versions, workload and rubric; count failed attempts and reruns.

## Release Gates

1. **Policy gate:** default deny, exact allowlist and native/execute parity pass tests; invalid reload behavior is operator-visible and fail-closed.
2. **Isolation gate:** supported host profiles pass documented adversarial tests; no insecure fallback exists; residual risks are accepted explicitly in ADR 004.
3. **Execution correctness gate:** dependency, parallelism, catchable errors, quotas, cancellation and terminal-once behavior pass integration tests without losing bounded MCP result fidelity.
4. **Client gate:** pinned Claude Code and Codex versions complete discovery, permission denial, hot reload/rerun and representative execute workflow.
5. **Outcome gate:** correctness rubric passes before measuring; S1 and S2 meet the confirmed thresholds, with p50/p95 and error rates reported.
6. **Documentation gate:** endpoint, trust boundary, prerequisites, limitations, evidence and rollback/disable procedure match shipped behavior.

## Rollback and Disablement

- Execute remains behind a feature gate until all mandatory gates pass. Operators can disable execute without removing discovery/native connectivity.
- A runtime/image/policy validation failure disables new executions and reports degraded status; it does not silently switch executor.
- Policy can revoke a tool immediately for future dispatches in both native and execute paths. In-flight cancellation is best-effort and audited.
- If compatibility or benchmark gates fail, keep Code Mode experimental/disabled by default while retaining policy hardening and native baseline improvements.

## Planning Resolution

The prior deferred questions are resolved as follows:

- **Runtime:** containerized, pinned QuickJS/WASM candidate, accepted by the user as a local prerequisite; evidence gate remains mandatory.
- **Bindings:** minimal data-only `call(toolRef, args)` capability first; ergonomic generated bindings may wrap it without adding authority.
- **Policy:** exact allowlist, atomic versioned reload, per-dispatch current-policy check, same-session rerun.
- **Native mode:** retained for compatibility and benchmark, governed by the same default-deny policy.
- **Measurement:** client/transcript harness owns model round-trip/token metrics; gateway owns execution trace and runtime metrics.
- **Unresolved at implementation time:** exact container runtime API, QuickJS package/image versions, numeric budgets, IPC transport and client-specific representation of execute availability. Each is constrained by the gates above and must be recorded in evidence rather than guessed during planning.
