# Tài liệu kz-codemode

Snapshot mã nguồn 12-12-2026, cập nhật phát hành 2026-12-14 (T10), phiên bản package 0.1.0; dự án đang phát triển, kiểm tra source khi có thay đổi. Phân biệt rõ khả năng hiện tại với mục tiêu thiết kế.

- [Project brief](project-brief.md) — vấn đề, người dùng và phạm vi.
- [Architecture](architecture.md) — gateway hiện tại và kiến trúc mục tiêu.
- [Configuration](configuration.md) — cấu hình, CLI và import preview.
- [Client migration](client-migration.md) — chuyển client có kiểm soát và rollback.
- [Security model](security-model.md) — ranh giới tin cậy và rủi ro.
- [Protocol compatibility](protocol-compatibility.md) — fidelity và giới hạn kiểm chứng.
- [Roadmap](roadmap.md), [Testing & benchmarks](testing-benchmarks.md), [Operations](operations.md), [Release checklist](release-checklist.md) — matrix gate và quyết định experimental/disabled-by-default.
- [T11 — Execute surface redesign](tasks/T11-execute-surface-redesign.md) — task mới với GAP analysis, contract mục tiêu và gate đo lại; chưa triển khai, không thay quyết định T10.
- Nghiên cứu: [Cloudflare](research/cloudflare.md), [Shift](research/shift-codemode.md).
- Quyết định: [TypeScript](adr/001-typescript.md), [gateway độc lập](adr/002-gateway.md), [quyền sở hữu config](adr/003-config.md), [sandbox](adr/004-sandbox.md), [naming và fidelity](adr/005-fidelity.md).
