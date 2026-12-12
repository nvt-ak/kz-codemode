---
id: T01
status: verified
depends_on: []
requirements: [R4, R6]
---
# T01 — Policy contract and evaluator

## Goal and GAP

Hiện `src/config.ts` chỉ định nghĩa upstreams; chưa có quyền theo tool. Thêm contract exact allowlist và evaluator default-deny dùng chung cho native và execute. Không suy quyền từ tool hints.

## Scope and files

`src/config.ts`, new `src/policy.ts`, new policy tests, `docs/configuration.md`. Giữ strict config và không đưa credentials vào policy status. Numeric budgets/executor chưa thuộc task này.

## Work checklist

- [x] Xác minh config/tests hiện tại; ghi characterization baseline.
- [x] Định nghĩa identity theo exact server + original tool name; không wildcard/prefix/description matching.
- [x] Thêm strict policy schema, reject malformed entries/unknown fields; cấu hình thiếu allowlist có nghĩa deny-all.
- [x] Định nghĩa immutable snapshot và deterministic version/hash; không mutable Set/Map lộ ra cho caller sửa.
- [x] Evaluator trả allowed/blocked, reason và policy version; policy không nhận generated-code mutation.
- [x] Tool mới/renamed/catalog refresh không tự được cấp quyền.
- [x] Ghi migration note: existing native calls cần explicit allows.

## Verification and acceptance

- [x] Tests: missing/empty policy deny; exact allow succeeds; cross-server cùng tool không được allow nhầm.
- [x] Tests: wildcard/invalid entries/unknown config fields reject; readOnlyHint không cấp quyền.
- [x] Tests: snapshot không bị caller mutation; version ổn định cho cùng semantics.
- [x] Existing config/import behavior vẫn pass hoặc intentional behavior change được document.

## Handoff

T02 nhận API evaluator/snapshot cụ thể và fixture policy; không tự tạo evaluator thứ hai. Không đổi public tool hashes để giải quyết permission identity.

## Evidence

2026-12-12 — TDD evidence:

- RED: viết 5 tests trong `src/policy.test.ts` trước implementation; `npm test` exit 2 vì thiếu `policy.ts` và trường config `policy`.
- GREEN lần đầu: build phát hiện input type của `startGateway` chưa phân biệt parsed config/defaulted fields; không ép kiểu để bỏ lỗi.
- Refactor boundary: thêm `ConfigInput` và parse bằng strict schema tại entry point gateway để caller được dùng defaults an toàn.
- GREEN cuối: `npm test` đạt 13/13 (5 policy + 8 regression), TypeScript strict build pass, không test skip.
- Snapshot đóng kín Set bằng closure và freeze public API/decision; không `any`, không assertion bypass schema.
- T01 chỉ tạo primitive; native enforcement/reload chưa có, thuộc T02. Không tuyên bố gateway đã default-deny trước T02.

## Risks / blockers

Read-only là đánh giá của operator, không phải assertion an toàn từ schema. Không lưu args/output/credentials trong policy diagnostics.
