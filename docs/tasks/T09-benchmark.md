---
id: T09
status: todo
depends_on: [T08]
requirements: [R1, R2, R12, S1, S2, S3, S4]
---
# T09 — Correctness evaluation and benchmark

## Goal and GAP

Chưa có số đo. So sánh native và Code Mode công bằng trên cùng workload; correctness là gate trước claims round-trip/token.

## Scope and files

New `bench/` deterministic fixtures/runner/report schema, transcript analyzer where permitted, raw redacted results and `docs/testing-benchmarks.md`. Không hardcode kết quả kỳ vọng chưa đo.

## Work checklist

- [ ] Freeze synthetic representative data: task → docs search/read → graph search/impact/tests, dependencies và parallel branches.
- [ ] Define independently gradeable correctness rubric for task/docs/affected code/tests; baseline và Code Mode cùng rubric.
- [ ] Native baseline cho phép valid parallel tool use; same model/client/prompt/data/tool behavior.
- [ ] Include discovery, permission denials, failed attempts và reruns; không chỉ đo successful inner execution.
- [ ] Define model round-trip counting và intermediate-token boundary; pin tokenizer/model usage source.
- [ ] Measure upstream calls, p50/p95 end-to-end, cold/warm container overhead, memory/error/rerun rates.
- [ ] Record machine, OS/runtime/image/client/model versions, warmup, repetitions, raw observations và confidence/variation.
- [ ] Redact payload/secrets; publish methods/raw aggregate before claims.

## Verification and acceptance

- [ ] S3 equivalent correctness passes before S1/S2 considered.
- [ ] S1 ≥50% model round-trip reduction and S2 ≥30% intermediate-token reduction are computed from declared denominator.
- [ ] S4 p50/p95/error report exists even if threshold misses.
- [ ] Re-run produces results within explained variability; report failures honestly.
- [ ] No workload asymmetry, serialized-native gaming or output-category shifting.

## Handoff

T10 enables default only if mandatory gates including S1/S2 pass. Nếu correctness/security pass nhưng outcomes miss, keep experimental/disabled by default.

## Evidence

Chưa có benchmark numbers.

## Risks / blockers

Gateway không tự biết model token count; client response usage hoặc transcript analyzer cần được kiểm chứng. Billed runs require explicit approval/budget at execution time.
