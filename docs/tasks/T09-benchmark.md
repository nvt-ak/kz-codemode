---
id: T09
status: verified
depends_on: [T08]
requirements: [R1, R2, R12, S1, S2, S3, S4]
---

# T09 — Correctness evaluation and benchmark

## Goal and GAP

Chưa có số đo. So sánh native và Code Mode công bằng trên cùng workload; correctness là gate trước claims round-trip/token.

GAP trước khi thực hiện (đã phân tích 2026-12-14): T08 đã có fixture 3 upstream (6 tool workflow), harness gateway thật, probe model-free 21/21 và billed runner, nhưng chưa có `bench/`, schema, rubric, tokenizer hay thống kê nào; fixture T08 chỉ có 1 task và prompt happy còn nêu tường minh `DOC-A` nên không dùng làm golden benchmark được; native mới được đo ở 1 call (`get_tests`) chứ chưa có baseline toàn workload; round-trip/token chưa có định nghĩa đếm (discovery khác nhau theo client: Claude dùng `search`+`describe`, Codex bỏ `describe`; model tự viết execute thiếu call ở 2/3 lần rerun của T08 phải tính là failed attempt); `room-lead` là alias gateway nội bộ chưa rõ tokenizer nên token phải dùng proxy ghim phiên bản + đối chiếu usage client báo; chưa tách cold/warm container hay latency/memory/error rates. Về mặt số học, DAG đại diện 3 tầng (task → search/parallel → read/impact/tests) cho native tối ưu song song 4 assistant turns kể cả final answer, Code Mode tối ưu 3–4 turns kể cả discovery+final, nên S1 ≥50% không thể giả định đạt — benchmark phải pre-register denominator, cho phép native parallel hợp lệ và báo cáo trung thực kể cả khi miss (T10 giữ disabled/experimental).

## Scope and files

New `bench/` deterministic fixtures/runner/report schema, transcript analyzer where permitted, raw redacted results and `docs/testing-benchmarks.md`. Không hardcode kết quả kỳ vọng chưa đo.

## Work checklist

- [x] Freeze synthetic representative data: task → docs search/read → graph search/impact/tests, dependencies và parallel branches. (`bench/data.mjs` bench-v1: 3 task, 6 docs/task gồm distractor, 2 components, body ~1,4k ký tự; hash ghi trong report.)
- [x] Define independently gradeable correctness rubric for task/docs/affected code/tests; baseline và Code Mode cùng rubric. (`bench/rubric.mjs`: format/task/docs/code/tests/dispatch/completeFlag, bắt buộc dispatch đúng args qua counters; S3 rule pre-register ≥60% và gap ≤20pp.)
- [x] Native baseline cho phép valid parallel tool use; same model/client/prompt/data/tool behavior. (Model-free native dùng `Promise.all` ở batch 2–3; billed prompt cho phép parallel cùng turn, cùng goal/schema/data, chỉ khác affordance tool; cùng pinned clients của T08.)
- [x] Include discovery, permission denials, failed attempts và reruns; không chỉ đo successful inner execution. (Counting protocol trong `bench/README.md`: discovery + final + retries đều tính; billed runner có scenario deny-rerun với SIGHUP giữa chừng — phần thực thi billed của scenario này còn chờ duyệt ngân sách.)
- [x] Define model round-trip counting và intermediate-token boundary; pin tokenizer/model usage source. (Claude: distinct assistant message ids; Codex: inferred tool-batch proxy đã khai báo; intermediate của Code Mode = toàn bộ execute envelope gồm trace; tokenizer proxy ghim `gpt-tokenizer 4.1.2` `cl100k_base` + bytes sensitivity + client usage Tier A tách riêng.)
- [x] Measure upstream calls, p50/p95 end-to-end, cold/warm container overhead, memory/error/rerun rates. (Model-free đủ cả cold/warm/memory; billed đủ upstream/p50/p95/error-rerun ở cả hai scenario — xem Evidence.)
- [x] Record machine, OS/runtime/image/client/model versions, warmup, repetitions, raw observations và confidence/variation. (Cả hai tier ghi env đầy đủ vào report; billed: warmup 0 đã khai báo, 3 reps/task, bootstrap CI + raw records.)
- [x] Redact payload/secrets; publish methods/raw aggregate before claims. (Records chỉ chứa hash/count/size/synthetic id; method công bố trong `bench/README.md` trước mọi số billed.)

## Verification and acceptance

- [x] S3 equivalent correctness passes before S1/S2 considered. (Theo rule pre-register: pass cả hai client ở billed tier — Claude Code Mode 9/9 vs native 0/9, Codex 6/9 vs 0/9 — với caveat equivalence mang tính hình thức vì native không hoàn thành rep nào; xem Evidence. Model-free scripted 100% cả hai arm chỉ chứng minh harness.)
- [x] S1 ≥50% model round-trip reduction and S2 ≥30% intermediate-token reduction are computed from declared denominator. (Model-free computed từ denominator đã khai báo: S1 = 0%, S2 = −33,9% proxy tokens / −14,7% bytes — đều miss, báo cáo trung thực bên dưới; billed computed khi có duyệt.)
- [x] S4 p50/p95/error report exists even if threshold misses. (Model-free report có đủ p50/p95/error/rerun dù S1/S2 miss.)
- [x] Re-run produces results within explained variability; report failures honestly. (Hai lần model-free liên tiếp: S1 0%/0%, S2 −33,90%/−33,88%, wall p50 310/299,5 ms, CV ~0,10.)
- [x] No workload asymmetry, serialized-native gaming or output-category shifting. (Upstream calls đối xứng 6=6 mỗi rep; native parallel hợp lệ; execute trace tính vào intermediate của Code Mode; discovery/final tách category riêng.)

## Handoff

T10 enables default only if mandatory gates including S1/S2 pass. Nếu correctness/security pass nhưng outcomes miss, keep experimental/disabled by default.

## Evidence

- **Harness đã tích hợp:** `bench/` gồm dataset đóng băng + fixture upstream riêng, rubric grader độc lập, tokenizer proxy ghim phiên bản, stats (percentile tuyến tính, paired bootstrap seed cố định), transcript analyzers cho Claude/Codex, runner model-free, runner billed có guard hai lớp + checkpoint sau mỗi episode, report builder/CLI và method pre-register trong `bench/README.md`. Unit tests: `npm run bench:test` đạt 36/36 pass (stats/rubric/tokenizer/transcript/report, gồm kiểm tra toàn vẹn dataset, các ca S3-block-S1/S2 và grouping Codex theo reasoning boundaries).
- **Model-free measured (2026-12-14, gateway + container thật, không tốn model):** 10 reps/task × 3 tasks + 2 warmup mỗi arm, 60 counted records (`bench/results/model-free-2026-12-13T23-56-45-072Z.json`, report `report-model-free-2026-12-13T23-56-45-072Z.{json,md}`), môi trường macOS Apple M3 Pro/11 core/18 GiB, Node v22.23.4, Docker 29.8.2 linux/aarch64, sandbox `sha256:52e21793…`, git `c5fc665` dirty (chính thay đổi T09). Kết quả: correctness scripted 100% cả hai arm; round trips 4,0 = 4,0 → **S1 0% (miss)**; intermediate 1130 vs 844 proxy tokens → **S2 −33,9% (CI95 −34,3..−33,4), bytes −14,7% (miss)** với breakdown execute envelope = result 423 + **trace 610** + overhead ~97 token; wall p50/p95 native 6/7 ms vs Code Mode 299,5/357,6 ms (CV 0,19/0,10); upstream calls 6=6; error/rerun 0; container overhead warm mean ~295 ms, cold đầu tiên (n=1) 369 ms; gateway RSS mean ~97 MB. Chạy lại liền trước tương đương (S2 −33,90%, wall p50 310 ms).
- **Billed measured (2026-12-14, đã duyệt ngân sách phương án nhỏ):** happy 3 reps/task × 3 tasks × 2 arms × 2 clients = 36 + deny-rerun 4 episodes, warmup 0; raw `bench/results/billed-2026-12-14T01-20-45-847Z.json`, report `report-billed-2026-12-14T01-20-45-847Z.{json,md}`, log `billed-run.log`. Clients Claude Code 2.1.332 / Codex 0.166.0; observed models `gpt-5.6-sol` + alias `room-lead`; gateway startup 1012 ms; env máy như model-free, git `c5fc665` dirty. Chi phí Claude của run chính thức ≈ $2,07 (một lần chạy trước bị dừng theo yêu cầu sau ~76 phút với records chỉ trong bộ nhớ — không truy vết đầy đủ, đã minh bạch trong `testing-benchmarks.md`).
  - **S3 (theo rule pre-register): pass cả hai client** — Claude native 0/9 vs Code Mode 9/9; Codex native 0/9 vs Code Mode 6/9 (3 fail còn lại chỉ fail category dispatch do gọi thừa wrong-argument trong khi final bundle đúng). Caveat bắt buộc: native pass 0% khiến “equivalence” mang tính hình thức; bằng chứng thật là độ chính xác tuyệt đối của Code Mode và nguyên nhân native fail (thiếu `read_doc` 18/18: 9/18 sai query `search_docs`, 6/18 dừng sau `get_task` — nhất quán với client ưu tiên `structuredContent` một phần của fixture, finding T08; cần sensitivity bằng structuredContent đầy đủ ở follow-up).
  - **S1: fail cả hai client** — Claude −143% (CI95 −248..−77%), Codex −106% (CI95 −157..−68%). Round trips Code Mode passing gồm 4–9 discovery turns/rep từ model thật gọi `search`/`describe` tuần tự (execute chỉ 1 turn, final 1 turn); native fail sớm (3,3/3,8 turns) làm denominator sụp. So với native hoàn thành tối ưu ở model-free (4 turns), Code Mode passing (8,1/7,2) vẫn âm — miss vững trước mọi denominator hợp lệ.
  - **S2: fail cả hai client** — Claude −377%, Codex −264% (bytes −365%/−253%). Toàn bộ happy reps dùng payload reconstruction vì transcript client chứa projection cắt ngắn (đã kiểm chứng bằng smoke; native reconstruction chính xác theo fixture envelopes, Code Mode theo skeleton trace đã khai báo). Completion-conditioned indicative: Code Mode passing 783 token cả hai client vs native hoàn thành model-free 844 → khoảng −7%, vẫn miss ngưỡng 30% vì trace 610 token trong execute envelope (model-free breakdown).
  - **S4:** wall p50/p95 billed — Claude native 21,1s/46,5s, Claude Code Mode 54,4s/62,3s, Codex native 29,8s/40,1s, Codex Code Mode 70,0s/105,3s (gồm model/provider latency, tách riêng với overhead container model-free ~295–310 ms); harness/turn error rate 0, happy rerun rate 0 (các lần retry trong episode tính vào round trips), deny-rerun rate 1 theo thiết kế.
  - **Deny-rerun:** Code Mode hoàn thành sau SIGHUP grant ở cả hai client (Claude tổng 18 round trips/120,9s/11 upstream, Codex 9/90,4s/10); native vẫn fail sau rerun ở cả hai (9/8 round trips). Zero-dispatch khi deny được chứng minh ở T08/probe; ở đây counters theo dõi attempt+rerun gộp.
  - **Tier A usage:** Codex `turn.completed` cộng dồn 9 reps — native ~614k input/6,1k output, Code Mode ~1.797k input/16,4k output (gồm system/tool definitions lặp lại mỗi internal turn, chỉ để đối chiếu, không dùng cho S2).
- **Finding cho T10:** ở quy mô payload đại diện này, trace đầy đủ trong execute response (610 proxy tokens) lớn hơn toàn bộ lợi ích lọc dữ liệu; giảm trace/model-visible overhead là quyết định sản phẩm nếu muốn S2 đạt, không được giải quyết bằng cách đổi counting category.

## Risks / blockers

- **Outcome cho T10 (không phải blocker của T09):** S1/S2 miss ở cả hai tier và cả hai client → Code Mode giữ experimental/disabled by default kể cả khi correctness/isolation đạt. Hai finding quyết định sản phẩm: (1) discovery tuần tự 4–9 turns/rep của model thật — cần investigate batch search/describe ở tầng model-facing trước khi kỳ vọng S1; (2) trace đầy đủ (~610 proxy tokens) trong execute response nuốt lợi ích S2 ở quy mô payload hiện tại.
- Gateway không tự biết model token count: proxy tokenizer đã ghim và tách khỏi client-reported usage, nhưng tuyệt đối hoá proxy là rủi ro đã khai báo trong `bench/README.md`; billed S2 dựa trên reconstruction từ fixture envelopes do transcript client bị cắt ngắn.
- Round-trip của Codex là inferred proxy (không có turn boundary trong `exec --json`); chỉ so sánh paired trong cùng client.
- Fixture dùng `structuredContent` một phần (kế thừa T08) làm native bất lợi qua client rendering; S3 billed phải đọc cùng caveat này và sensitivity structuredContent đầy đủ là việc follow-up ngoài scope T09.
