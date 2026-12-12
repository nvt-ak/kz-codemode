---
id: T01
status: todo
depends_on: []
requirements: [R4, R6]
---
# T01 — Policy contract and evaluator

## Goal and GAP

Hiện `src/config.ts` chỉ định nghĩa upstreams; chưa có quyền theo tool. Thêm contract exact allowlist và evaluator default-deny dùng chung cho native và execute. Không suy quyền từ tool hints.

## Scope and files

`src/config.ts`, new `src/policy.ts`, new policy tests, `docs/configuration.md`. Giữ strict config và không đưa credentials vào policy status. Numeric budgets/executor chưa thuộc task này.

## Work checklist

- [ ] Xác minh config/tests hiện tại; ghi characterization baseline.
- [ ] Định nghĩa identity theo exact server + original tool name; không wildcard/prefix/description matching.
- [ ] Thêm strict policy schema, reject malformed entries/unknown fields; cấu hình thiếu allowlist có nghĩa deny-all.
- [ ] Định nghĩa immutable snapshot và deterministic version/hash; không mutable Set/Map lộ ra cho caller sửa.
- [ ] Evaluator trả allowed/blocked, reason và policy version; policy không nhận generated-code mutation.
- [ ] Tool mới/renamed/catalog refresh không tự được cấp quyền.
- [ ] Ghi migration note: existing native calls cần explicit allows.

## Verification and acceptance

- [ ] Tests: missing/empty policy deny; exact allow succeeds; cross-server cùng tool không được allow nhầm.
- [ ] Tests: wildcard/invalid entries/unknown config fields reject; readOnlyHint không cấp quyền.
- [ ] Tests: snapshot không bị caller mutation; version ổn định cho cùng semantics.
- [ ] Existing config/import behavior vẫn pass hoặc intentional behavior change được document.

## Handoff

T02 nhận API evaluator/snapshot cụ thể và fixture policy; không tự tạo evaluator thứ hai. Không đổi public tool hashes để giải quyết permission identity.

## Evidence

Chưa triển khai. Baseline toàn repo: xem README tasks.

## Risks / blockers

Read-only là đánh giá của operator, không phải assertion an toàn từ schema. Không lưu args/output/credentials trong policy diagnostics.
