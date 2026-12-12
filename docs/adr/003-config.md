# ADR 003: Gateway sở hữu config sau import

**Trạng thái:** lựa chọn hiện tại. Codex và Claude Code là nguồn import preview một lần, không phải runtime source of truth. Người vận hành kiểm tra, hoàn thiện và duy trì YAML gateway độc lập; không tự sửa config client. Điều này tránh phụ thuộc format/scope thay đổi ngầm, nhưng tạo công việc đồng bộ thủ công và cần bảo vệ secret trong YAML.
