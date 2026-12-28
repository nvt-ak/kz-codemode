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

Gate B — Before delegated work, validate the authorized orchestration interface and intended live target, capability, cwd/permissions and required isolated worktree. Establish worker readiness, deliver once and obtain task/scope/revision acknowledgment. Follow the applicable routing policy; do not substitute another delegation tool or retry an uncertain delivery. Missing capability blocks its dependent action, not unrelated authorized read-only work.

Gate C — Declare a proportionate review plan before work. Pin the candidate, retain actual scoped check results, obtain independent Peer review when required, and have the named Lead adjudicate findings. Author self-report or Supervisor review is not independent Peer review. Keep worker completion, passing checks, Lead technical acceptance and Human acceptance distinct; missing evidence stays pending.

<!-- kz-suv:end -->
