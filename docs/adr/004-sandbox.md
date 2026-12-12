# ADR 004: Hoãn execute và sandbox

**Trạng thái:** quyết định hiện tại. Không thêm execute trước khi có threat model, thiết kế isolation, policy và test phù hợp. Native proxy vẫn cho phép client gọi upstream có quyền của chúng; việc không có execute không làm gateway an toàn trước client không tin cậy. Chi phí là chưa đạt trải nghiệm Code Mode hoàn chỉnh.

**Cập nhật T06 (2026-12-12):** Đã hoàn thành isolation verification gate cho profile `docker-linux-arm64-quickjs-0.32.0` (`src/execution/profile-gate.ts`, `src/execution/isolation-gate.test.ts`; `109/109` tests pass với `KZ_RUN_CONTAINER_TESTS=1`). Xem chi tiết assets, trust boundaries, supported profile và residual risks tại [security-model.md](../security-model.md). `execute` vẫn giữ nguyên trạng thái disabled trong gateway cho tới T07/T10.
