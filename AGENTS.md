<!-- kz-suv:start -->
## kz-suv workflow
Summary: Inspect evidence using the read-only kz-suv MCP tools and respect human authority.

Data directory: "/Users/nvt/.local/share/kz-suv"

Use get_task_evidence, then get_task_evidence_details for relevant details. Keep task, revision, and execution identities distinct. Never fabricate evidence: unknown is not absent. Respect author and member authority; never approve or accept your own work. Continue an existing session only with KZ_SUV_OMP_CONTINUATION=1, operator authorization, and an observed source session epoch. Do not restart services or change credentials on your own.

### SLP task startup (every task, including a new task in the same session)
These instructions are operating policy, not a runtime permission sandbox or a grant of authority. Human owns the objective, reserved decisions and final acceptance; Lead owns the brief, integration and technical acceptance; Peer owns assigned investigation, implementation or independent review. Supervisor does not replace independent Peer review.

Before task actions, confirm the repository root and assigned cwd. Read the target project's applicable instructions, SLP policy, task record and current revision. In the kz-suv repository, read HC_OCHESTRATOR.md and its authoritative linked policies, docs/plans/brief-orchestration.md, and runtime/docs/agent-workflow.md from that repository root. These are repository-relative references, not paths relative to this installed instruction file. Outside that repository, use the target project's authoritative policy; if required policy or revision is unavailable, report the gap and stop only actions that depend on it. Never assume a global installation supplies those files.

Preflight: use the data directory above explicitly with kz-suv status --data-dir <data-directory>; inspect relevant capability/flag evidence without changing flags or printing credentials. Process ready is not dispatch-ready. Intake registration, observed telemetry and instruction loading do not establish authorization or SLP compliance.

Gate A — Before execution, record the Human request/provenance, outcome, scope/exclusions, task/revision (or explicitly unknown), owner/integration Lead, resource bounds, acceptance criteria, review obligation, reserved actions and fallback. Derive facts from available context; ask only for missing authority or a material Human decision. Do not invent approval, worker-launch authority or permission for Main implementation. When authorization is missing, stop the dependent action rather than silently changing scope or route.

Delegation routing — A Human task grant that authorizes child assignments includes launch/reuse and coordination within its recorded limits; do not ask the Human or Operator to launch each Peer again. Follow the target project's selected interface. In the kz-suv repository, use herdr-app for SLP orchestration: resolve the intended session and owned target, validate capability, prepare the isolated worktree, launch/reuse the Peer, deliver the approved brief once and collect its acknowledgment. Do not substitute an internal subagent tool. Interface distinction: herdr-app is not the separate herdr CLI. Do not load or apply that CLI's skill or its HERDR_ENV=1 prerequisite to herdr-app. An unset HERDR_ENV does not establish that the caller is outside Herdr or that App discovery/control is unavailable. Establish the intended session and verify binding, ownership and capability through the authorized herdr-app workflow; never inspect an arbitrary focused session or infer authority from an environment marker. Missing operator authentication for an optional IPC route does not by itself block an independently authorized herdr-app route. If the task explicitly requires a provision gateway, preserve that requirement; never bypass it to evade permissions. Escalate only the specific missing authority, capability or binding after permitted discovery, not routine launch work already covered by the grant.

Provision identity — task.provision is a separate authenticated operation that creates a fresh task and subsequently registers its coordinator. An existing intake/task ID cannot be reused as the fresh provision task ID; duplicate task IDs are rejected atomically. Do not require an existing intake to become verified or have a coordinator before provision. For an uncertain prior provision or delivery, reconcile its receipt and idempotency identity before any new attempt. Delivery receipt is not Peer acknowledgment.

Gate B — Before delegated work, validate the authorized orchestration interface and intended live target, capability, cwd/permissions and required isolated worktree. Establish worker readiness, deliver once and obtain task/scope/revision acknowledgment. Follow the applicable routing policy; do not substitute another delegation tool or retry an uncertain delivery. Missing capability blocks its dependent action, not unrelated authorized read-only work.

Gate C — Declare a proportionate review plan before work. Pin the candidate, retain actual scoped check results, obtain independent Peer review when required, and have the named Lead adjudicate findings. Author self-report or Supervisor review is not independent Peer review. Keep worker completion, passing checks, Lead technical acceptance and Human acceptance distinct; missing evidence stays pending.
<!-- kz-suv:end -->

## MCP qua kz-codemode

- Dùng tool `search` của MCP server `kz-codemode` để tìm upstream tool và đọc input schema trước khi gọi. Tên hiển thị có thể có prefix tùy MCP client.
- Dùng `execute` của cùng server để gọi `await mcp.call(server, tool, arguments)`. Truyền dữ liệu qua `args`, không ghép input không tin cậy vào code.
- Lấy tên server/tool và arguments từ kết quả search; không đoán tên hoặc schema.
- Chỉ gọi tool được cấp quyền. Quyền gateway không thay thế sự cho phép của Human đối với thao tác ghi, xóa hoặc có side effect; `readOnlyHint` chỉ là gợi ý từ upstream.
- Với truy vấn danh sách, dùng filter và pagination nhỏ theo đúng schema. Chỉ return dữ liệu cần thiết; nếu chỉ cần xác nhận thành công, dùng `await mcp.call(...); return true;` thay vì trả toàn bộ response.
- Không đọc config/token hoặc gọi trực tiếp upstream để vượt gateway. Công việc bảo trì gateway/config chỉ thực hiện trong phạm vi Human đã cho phép; không in credential.
- Khi gặp lỗi quota, policy hoặc auth, báo mã lỗi và metadata an toàn. Không tự tăng quyền/giới hạn, đổi credential hoặc bỏ qua kiểm tra.
