# ADR 004: Hoãn execute và sandbox

**Trạng thái:** quyết định hiện tại. Không thêm execute trước khi có threat model, thiết kế isolation, policy và test phù hợp. Native proxy vẫn cho phép client gọi upstream có quyền của chúng; việc không có execute không làm gateway an toàn trước client không tin cậy. Chi phí là chưa đạt trải nghiệm Code Mode hoàn chỉnh.
