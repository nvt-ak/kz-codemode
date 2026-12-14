# T09 — Correctness evaluation and benchmark harness

Deterministic synthetic benchmark comparing **native MCP** against
**Code Mode** (`search`/`describe`/`execute`) on the same workload, same
golden rubric, same upstream counters. Correctness (S3) is evaluated
**before** round-trip (S1) and token (S2) claims; latency/error (S4) is
always reported. Thresholds are the product-contract values
(S1 ≥ 50%, S2 ≥ 30%); **no expected results are hard-coded** — every
number is computed from raw per-rep records in `results/`.

## Two tiers

| Tier | Runner | Model calls | What it proves |
| --- | --- | --- | --- |
| model-free | `runner-model-free.mjs` | none | Gateway/container latency (cold vs warm), upstream-call symmetry, payload token proxies under a scripted *optimal legal schedule* per arm, rubric/fixture validity. |
| billed | `runner-billed.mjs` | Claude Code / Codex (guarded) | Real model S1/S2/S3/S4 on the pinned clients from T08. Requires `--confirm-billed` **and** `KZ_BENCH_BILLED_OK=1` (explicit approval/budget). |

The model-free tier is a *perfect-model lower bound* for native and a
scripted schedule for Code Mode; it never substitutes for billed evidence.

## Frozen workload (bench-v1)

`data.mjs` is the single source of truth (its sha256 is recorded in every
report as `datasetHash`; `fixture-upstream.mjs` serves exactly those
envelopes). Three tasks (`TASK-101/102/103`), each with 6 search docs
(1 primary + 5 distractors), 2 components, per-component impacted lists
(6–10 services) and test lists. Primary doc bodies are ~1.4k chars with
unique `SYNTHETIC-BODY-<docId>` markers.

Canonical workflow per task (dependencies + parallel branches):

1. `tasks.get_task(id)` → task (contains `docQuery`)
2. **in parallel**: `docs.search_docs(docQuery)` + `graph.find_components(taskId)`
3. **in parallel**: `docs.read_doc(first result)` + `graph.get_impact(first component)` + `graph.get_tests(first component)`
4. Return the bundle `{taskId, title, docId, docTitle, body, components, impacted, tests, complete}`

Prompts for both arms contain **only the taskId and this schema** — never
golden doc/component ids (the T08 happy prompt leaked `DOC-A`; bench
prompts deliberately do not). Native tools are hash-named; the prompt
lists upstream descriptions (exactly what `tools/list` shows) so the
model can match them without answer leakage.

## Correctness rubric (S3, independent grading)

`rubric.mjs` grades three independent artefacts — the model's final
parsed bundle, the frozen golden bundle, and upstream counter deltas
(ground truth for dispatch). Categories: `format`, `task` (id+title),
`docs` (primary id+title+**exact** body; marker-only earns partial score
but not a pass), `code` (exact components + impacted), `tests` (exact),
`dispatch` (every required call present with correct args, no
wrong-argument workflow dispatch), `completeFlag` honesty. Overall pass
requires **all** categories. A lucky final answer without dispatch (or
dispatch without a correct final transcription) fails.

Pre-registered S3 rule (declared before billed data): per client, Code
Mode pass rate ≥ 60% **and** ≤ 20pp below native — equivalence from two
failing arms does not count. S1/S2 status is `blockedByS3` unless S3 passes.

## Counting rules (pre-registered)

### Model round trips (S1 denominator)

One round trip = one assistant/model turn that either issues a tool-call
batch or produces the final answer. Counted per client:

- **Claude** (`-p --output-format stream-json`): distinct assistant
  message ids per episode, final text turn included. (Each id is one API
  response; chunk duplicates of the same id are not double-counted.)
- **Codex** (`exec --json`): the stream exposes no per-internal-turn
  boundary, so turns are *inferred*: batches of consecutive completed
  `mcp_tool_call` items (a `reasoning` item flushes the batch, marking a
  new turn) + one per `agent_message` (minimum 1). Declared proxy;
  comparisons are only ever within-client.
- **model-free**: scripted logical batches — native 3 tool batches + 1
  final = 4; Code Mode search batch + describe batch + execute + final
  = 4 (records also keep `discoveryTurnsExclDescribe` sensitivity).

Discovery, permission denials, failed attempts and reruns are **inside**
the count: a rep is one episode from first prompt to final answer,
including every retry the model makes within it. Repaired-after-failure
episodes are graded on their final bundle but keep all turns/tokens.

Note the arithmetic this exposes: on the shallow 3-level DAG above, even
an optimal native schedule needs 4 turns and Code Mode needs 3–4
(search, optional describe, execute, final), so S1 ≥ 50% is not
attainable on this workload if discovery is honestly counted. The
benchmark reports that outcome rather than excluding discovery.

### Intermediate tokens (S2 denominator)

Pinned proxy tokenizer: `gpt-tokenizer` **4.1.2**, `cl100k_base`
(`tokenize.mjs`). The company-gateway model alias (`room-lead`, T08)
does not disclose its tokenizer, so absolute values are *proxy* tokens;
UTF-8 bytes are reported as sensitivity and client-reported usage
(Tier A: Claude per-message/`modelUsage`, Codex `turn.completed`) is
stored per rep but never mixed into the category sums.

Categories are disjoint and published separately (no category shifting):

- **discovery**: `tools/list` snapshot for the arm + `search`/`describe`
  result envelopes (Code Mode). Excluded from S2 by contract definition,
  included in the `toolChannel` sensitivity total.
- **intermediate** (S2 numerator/denominator): native = every tool-result
  envelope returned to the model; Code Mode = every `execute` result
  envelope returned to the model **including result, warnings and trace**
  (reclassifying the execute result as “final” would fake a ~100% saving).
- **finalAnswer**: the model's final JSON text. Reported, not in S2.

Model-free breakdown of the Code Mode envelope is stored per rep
(`intermediateBreakdown`: result / trace / warnings / overhead). Billed
reps use transcript tool-result payloads when the client emits them
(`payloadSource: "transcript"`); otherwise payloads are reconstructed
from fixture ground-truth envelopes + counter deltas and marked
`payloadSource: "reconstructed"` (Code Mode: final bundle core + a
skeleton trace built from the actual dispatched calls).

### Latency, container, memory, errors (S4)

End-to-end wall time per episode (first tool call/prompt → final answer),
p50/p95 via linear-interpolation percentiles (`stats.mjs`), plus mean/sd/
CV, min/max. Cold container = first execute after gateway start; warm =
subsequent executes (the design creates one container per execute, so
warm still pays creation; overhead = execute wall − sum of trace
inner-call durations). Gateway RSS is sampled per rep (`ps -o rss=`).
Error rate = reps with a harness/model failure; rerun rate = reps with
`rerunCount > 0` (deny scenario). Failed reps stay in denominators; only
pre-episode harness failures are excluded, with reasons in the report.

### Statistics

Paired by `client+scenario+taskId+repIndex`. Reductions are computed on
paired means with a fixed-seed (20261214) paired-bootstrap 95% CI
(10 000 resamples, deterministic). Small billed `n` ⇒ wide CIs and
order-of-max p95; the report keeps raw records so variation is auditable.

## Scenarios

- **happy** (primary, gates S1–S3): fresh episode per rep per task.
- **deny-rerun** (secondary): policy revokes `docs.read_doc` +
  `graph.get_tests`; model attempts the workflow; operator grants via
  SIGHUP mid-session (Claude interactive process / Codex thread resume);
  model reruns from scratch. One record sums attempt+rerun round trips,
  tokens, wall time and upstream calls (`rerunCount: 1`); counters verify
  denied tools dispatched 0 times during the attempt.

## Files

- `data.mjs` — frozen dataset, golden bundles, envelope builders, required calls.
- `fixture-upstream.mjs` — 3 synthetic stdio upstreams + counters (whitelisted args only).
- `rubric.mjs` — independent grader + S3 rule.
- `tokenize.mjs` — pinned proxy tokenizer (gpt-tokenizer 4.1.2 cl100k_base).
- `stats.mjs` — percentiles, summaries, paired bootstrap.
- `transcript.mjs` — Claude/Codex stream analyzers (in-memory only; hashes/counts out).
- `harness.mjs` — gateway process, counters, extended environment recording.
- `runner-model-free.mjs` — scripted SDK driver (no model).
- `runner-billed.mjs` — guarded real-client runner.
- `report.mjs` — aggregate + gates + markdown rendering (also a CLI).
- `results/` — raw redacted records and generated reports (evidence).

## Record schema (per rep, redacted)

`repId, client, arm, tier, scenario, taskId, repIndex, warmup, counted,
startedAt, promptHash, wallMs, roundTrips, roundTripDetail{countMethod,
discoveryTurns, toolTurns, finalTurns}, upstreamCalls{total, byTool},
tokens{discovery, intermediate, finalAnswer, toolChannel, payloadSource,
sources}, clientUsage, models, costUsd, correctness{pass, categories,
scores}, error, rerunCount, attempts, container{coldExecute,
executeWallMs, innerMs, overheadMs}, memory{gatewayRssBytes}, finalHash,
sessionHash`. No prompt text, generated code, doc bodies or credentials
are stored — only hashes, counts, sizes and synthetic ids.

## How to run

```sh
npm run build
npm run bench:test                                   # unit tests (no model)
npm run bench:model-free -- --reps 10 --warmup 2     # model-free tier

# Billed tier — explicit approval/budget required:
KZ_BENCH_BILLED_OK=1 node bench/runner-billed.mjs --confirm-billed \
  --client both --arm both --reps 3 --scenario both

node bench/report.mjs bench/results/billed-<stamp>.json   # re-aggregate
```

## Known limitations

- Proxy tokens ≠ provider tokens for the alias model; within-client
  paired ratios are the claim, bytes are the sensitivity check.
- Codex round trips are inferred from item batches (no turn boundaries
  in `exec --json`); Claude's are exact per message id. Never compare
  Claude absolute turns against Codex absolute turns.
- Model-free discovery for Code Mode scripts one search + one describe
  *per tool* (upper bound; real models vary — T08 observed Claude doing
  both and Codex skipping `describe`).
- Billed p95 at small `n` is effectively the max; latency claims rest
  primarily on the model-free tier, billed wall times include provider
  queueing/model latency.
- One execute creates one container; “cold” is therefore
  first-after-gateway-start (warmup rep), not per-rep cold image pulls.
