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

Đặc điểm phiên bản, license và security guarantees của dependency phải được xác minh ở giai đoạn lựa chọn, không kế thừa từ mô tả tham khảo.
