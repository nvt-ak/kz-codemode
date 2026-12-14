# Testing và benchmarks

## Các tầng kiểm thử hiện có

1. **Unit/integration của repo** (`src/**/*.test.ts`, Node test runner, mock upstream + Docker-gated container tests): `npm test` ngày 2026-12-14 đạt **126 pass, 25 skipped, 0 fail** (25 skipped là Docker-gated khi không đặt `KZ_RUN_CONTAINER_TESTS=1`; với env đó T07 đã ghi 151 pass). Đây là bằng chứng cho các trường hợp trong source, không phải chứng nhận client thật.
2. **Probe model-free qua CLI gateway thật** (`integration/client-compat/probe.mjs`): lái gateway đã build bằng MCP SDK — discovery permission, execute bundle 3 upstream kèm counters, preflight/dynamic deny không dispatch, native parity + fidelity, SIGHUP cùng session, warnings khi caught error, oversized output fail tường minh, degraded policy fail-closed/hồi phục, gateway không sandbox không có `execute`. Kết quả 2026-12-14: **21/21 checks pass** (chạy lại exit 0). Probe này cũng gọi transport layer của client thật không tốn model: Claude `mcp list` health-check Connected; Codex `mcp get/list` đúng shape `streamable_http`. Probe không thay thế bằng chứng client thật ở tầng model.
3. **Real-client billed runs** (`integration/client-compat/run-clients.mjs`, chỉ khi có `--confirm-billed` + `KZ_CLIENT_COMPAT_BILLED_OK=1`): Claude qua một process `-p --input-format stream-json` xuyên suốt các phase (SIGHUP giữa chừng), Codex qua `exec`/`exec resume` (cùng agent thread, MCP session mới mỗi invocation). Synthetic fixture + counters là ground truth; transcript chỉ parse trong bộ nhớ, summary redacted ghi ra `integration/client-compat/results/`.

## Billed real-client runs (2026-12-14)

Lần chạy đầu ngày 2026-12-14 bị provider gateway công ty trả `503 ... all targets were skipped by pre-dispatch filters` cho cả hai client (kể cả prompt không dùng MCP); gateway hồi phục sau đó. Kết quả sau hồi phục, chi tiết trong `integration/client-compat/results/`:

- **Codex** (`2026-12-13T23-42-49-539Z.json`): 8/8 phases pass, counters total 15, cùng một thread qua `exec resume`, model gateway `room-lead` (in ~1.07M input / 6.9k output tokens cộng dồn các turn — gồm cả context tích lũy khi resume).
- **Claude** (`2026-12-13T23-37-08-917Z.json`, cost ghi nhận $0.78): phases A–E và G pass; `F.native-allowed` bị checker cũ đánh fail vì kỳ vọng trường `tests` trong khi model trích từ `structuredContent` (`{"component":"COMP-A","tests":null,"ok":true}`) — dispatch được chứng minh bằng counters total = 15 đúng bằng tổng dự đoán (6+0+6+2+0+0+1), tức native call được allow đúng một lần. Checker đã sửa sau đó (chấp nhận cả hai dạng render).
- Hai lần chạy lại Claude sau đó (`...T23-44-20`, `...T23-46-15`): B–G pass mọi lần, riêng phase A có 1 lần model tự viết execute thiếu `get_impact`/`get_tests` và 1 lần thiếu các bước sau `search_docs` — counters chứng minh gateway thực thi đúng chương trình được gửi, đây là biến thiên của model khi tự viết code chứ không phải lỗi transport (T09 phải tính các lượt viết lại như vậy vào round trips).

Cách chạy lại:

```sh
npm run build
KZ_CLIENT_COMPAT_BILLED_OK=1 node integration/client-compat/run-clients.mjs --confirm-billed --client both
```

## Khoảng trống đã biết

- Render của client thật với progress/cancellation, thông báo list-changed; cancellation qua client disconnect (chưa có phase riêng).
- Codex không tự gọi `describe` trong workflow đã đo (dựa vào `search`); cần phase bắt buộc describe nếu muốn khẳng định riêng cho Codex.
- Oversized final output hiện là `TOOL_ERROR` kèm assertion nội bộ của QuickJS thay vì `OUTPUT_LIMIT` sạch (vẫn fail tường minh, không thành công giả).
- Refresh/coalescing và downstream cancellation ở tầng SDK mới được cover một phần.

## Benchmark T09 (`bench/`)

Harness đóng băng ở `bench/` (phương pháp, counting rules và rubric pre-register trong `bench/README.md`): dataset synthetic 3 task (task → search/find song song → read/impact/tests song song, golden bundle + counters làm ground truth, prompt không leak đáp án), grader độc lập tách khỏi runner, tokenizer proxy ghim `gpt-tokenizer 4.1.2` (`cl100k_base`) với bytes làm sensitivity và usage client báo làm Tier A riêng, report schema + gates S1–S4 tính từ raw records đã redact (chỉ hash/count/size/synthetic id). Round trip đếm cả discovery, final answer, failed attempts và rerun; native được phép parallel call hợp lệ.

**Model-free tier đã đo thật** (`bench/runner-model-free.mjs`, scripted optimal schedule mỗi arm, 10 reps/task + 2 warmup, 60 counted records; raw + report trong `bench/results/model-free-2026-12-13T23-56-45-072Z.json` và `report-model-free-2026-12-13T23-56-45-072Z.{json,md}`; chạy lại liền trước cho kết quả tương đương: S1 0%, S2 −33,9%, wall p50 310 ms — biến thiên đã giải thích bằng CV ~0,10):

| Chỉ số (model-free) | Native | Code Mode |
| --- | --- | --- |
| Correctness rubric (S3, scripted) | 100% (30/30) | 100% (30/30) |
| Model round trips (kể cả discovery + final) | 4,0 | 4,0 → **S1 = 0% (miss ≥50%)** |
| Intermediate proxy tokens (S2; Code Mode gồm cả trace) | 844 | 1130 → **S2 = −33,9% (miss ≥30%)**, bytes −14,7% |
| Wall p50/p95 | 6/7 ms | 299,5/357,6 ms |
| Upstream calls/rep | 6 | 6 |
| Lỗi / rerun | 0 / 0 | 0 / 0 |

Breakdown đáng chú ý: envelope execute trả về model gồm result 423 token + **trace 610 token** + overhead ~97 — trace là nguyên nhân trực tiếp khiến S2 âm ở quy mô payload này, không phải lợi ích lọc dữ liệu. Container overhead (execute wall − inner calls) trung bình ~295 ms; cold execute đầu tiên (n=1) 369 ms so với warm mean 299 ms (mỗi execute tạo container mới nên warm vẫn trả chi phí tạo). Gateway RSS trung bình ~97 MB. Môi trường: macOS (Apple M3 Pro, 11 core, 18 GiB), Node v22.23.4, Docker 29.8.2 linux/aarch64, sandbox `sha256:52e21793…`, git `c5fc665` (dirty do chính thay đổi T09), dataset hash trong report. Đây là số đo model-free (perfect-model schedule), không phải bằng chứng billed S1/S2/S3.

**Billed tier đã chạy** (đã duyệt ngân sách phương án nhỏ ngày 2026-12-14; `bench/runner-billed.mjs` sau guard `--confirm-billed` + `KZ_BENCH_BILLED_OK=1`, fresh episode mỗi rep: happy 3 reps/task × 3 tasks × 2 arms × 2 clients = 36 + deny-rerun 1 rep × 2 arms × 2 clients = 4; raw `bench/results/billed-2026-12-14T01-20-45-847Z.json`, report `report-billed-2026-12-14T01-20-45-847Z.{json,md}`, log tiến độ `billed-run.log`). Observed models: `gpt-5.6-sol` (assistant của Claude) và alias `room-lead` (modelUsage/config); clients Claude Code 2.1.332 / Codex 0.166.0; warmup 0 (đã khai báo); chi phí Claude do client ghi nhận cho run chính thức ≈ **$2,07** (Codex không báo cost; một lần chạy trước bị dừng theo yêu cầu sau ~76 phút không có records — runner đã được vá checkpoint-per-episode cho lần chạy này, chi phí của lần dừng đó không truy vết được đầy đủ).

| Billed happy (n=9/arm/client) | Claude native | Claude Code Mode | Codex native | Codex Code Mode |
| --- | --- | --- | --- | --- |
| Rubric pass (S3) | 0/9 | **9/9** | 0/9 | **6/9** |
| Round trips mean | 3,33 | 8,11 | 3,78 | 7,78 |
| Intermediate proxy tokens mean | 164 | 783 | 249 | 906 |
| Wall p50/p95 | 21,1s/46,5s | 54,4s/62,3s | 29,8s/40,1s | 70,0s/105,3s |
| Upstream calls/rep (mean) | 3,11 | 6,0 | 4,22 | 8,56 |

Gates theo rule pre-register: **S3 pass ở cả hai client** (Code Mode ≥60% và không thấp hơn native — nhưng native 0/9 ở cả hai nên equivalence mang tính hình thức; điều đáng chú ý là độ chính xác tuyệt đối của Code Mode: Claude 100%, Codex 67% với 3 lần fail chỉ ở category dispatch do gọi thừa wrong-argument, final bundle vẫn đúng). **S1 fail cả hai client**: Claude −143% (CI95 −248..−77%), Codex −106% (CI95 −157..−68%) — nguyên nhân kép: native fail sớm nên ít round trips (denominator sụp), và Code Mode tốn 4–9 discovery turns/rep do model gọi `search`/`describe` tuần tự từng tool (passing reps đều đúng 1 execute turn + 1 final). **S2 fail cả hai client**: Claude −377%, Codex −264% (bytes tương tự) — denominator native sụp do fail sớm; ngay cả khi so với native hoàn thành ở model-free (844 token), Code Mode passing vẫn ~783 token (−7%, không đạt 30%) vì trace trong execute envelope. Toàn bộ 36 happy reps dùng `payloadSource=reconstructed` vì transcript của client chỉ chứa projection bị cắt ngắn của tool results (đã kiểm chứng ở smoke) — reconstruction dùng envelope deterministic của fixture theo counters nên phía native là chính xác, còn phía Code Mode dùng skeleton trace (ước lượng đã khai báo).

Nguyên nhân native fail 18/18: thiếu `read_doc` ở cả 18 (9/18 `search_docs` sai query không theo `docQuery`, 6/18 dừng ngay sau `get_task`), nhất quán với việc client ưu tiên `structuredContent` một phần của fixture (T08) khiến model không thấy `docQuery`/`title` trong text. Đây vừa là cơ chế thật (Code Mode đọc full envelope bằng chương trình) vừa là giới hạn của fixture cần sensitivity bằng `structuredContent` đầy đủ ở nghiên cứu tiếp theo — phải đọc S3 billed cùng caveat này. Deny-rerun: Code Mode hoàn thành sau khi cấp quyền ở cả hai client (Claude tổng 18 round trips/120,9s, Codex 9/90,4s); native vẫn fail sau rerun ở cả hai. Harness/turn failure rate = 0; tỉ lệ fail task chính là 1 − pass rate ở bảng trên.

Kết luận T09 chuyển sang T10: **S1 và S2 miss ở cả hai tier và cả hai client** (model-free: S1 0%, S2 −33,9%; billed: âm sâu hơn do denominator native sụp và discovery tuần tự của model thật). Theo handoff, T10 phải giữ Code Mode **experimental/disabled by default** dù correctness/isolation đạt; hai finding cần quyết định sản phẩm là (1) giảm discovery turns (batch search/describe) ở tầng model-facing và (2) thu gọn trace trả về model — không được nới counting rules để đạt gate thay cho sửa sản phẩm.

Không so sánh các phương thức với workload khác nhau hoặc công bố kết quả giả định.

## Release rehearsal T10 (2026-12-14)

Quyết định phát hành và release matrix nằm ở [release-checklist](release-checklist.md): default-enable **fail** vì S1/S2, experimental opt-in trên supported profile được phép vì các gate policy/isolation/execution/client đạt trong threat model cục bộ. Evidence tươi trong lần chạy T10: `corepack pnpm install --frozen-lockfile` sạch; `npm test` 126 pass / 25 skipped (Docker-gated) / 0 fail; model-free client probe (`integration/client-compat/probe.mjs`) **21/21 pass** (gồm oversized vẫn `TOOL_ERROR` — defect được ghi nhận là giới hạn đã biết, xem checklist); rehearsal tắt/bật lại execute (`integration/release-rehearsal.mjs`) **12/12 pass** hai lần liên tiếp: gateway có image thì `execute` hoạt động, restart không đặt `KZ_SANDBOX_IMAGE` thì `execute` vắng mặt, gọi trực tiếp fail-closed với 0 dispatch trong khi discovery + native deny/allow vẫn đúng policy, restart lại có image thì `execute` trở lại. Đây là bằng chứng cho đường disable/rollback vận hành, không thay đổi kết quả benchmark T09.
