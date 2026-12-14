// T09 report builder / CLI.
//
// Aggregates raw per-rep records (model-free and/or billed) into a
// redacted report with pre-registered gates:
//   S3 correctness equivalence FIRST — S1/S2 are only *considered* when
//      S3 passes for that client (otherwise status "blockedByS3").
//   S1 round-trip reduction >= 50% vs the native mean (declared
//      denominator: mean native round trips over all counted reps of the
//      same client/scenario, paired bootstrap CI reported alongside).
//   S2 intermediate-token reduction >= 30% on pinned proxy tokens, with
//      UTF-8 bytes as sensitivity. Code Mode "intermediate" is every
//      execute result envelope returned to the model (result+warnings+
//      trace) — never reclassified away; discovery and final answer are
//      reported as separate categories and also summed into a
//      tool-channel sensitivity total.
//   S4 latency p50/p95 + error/rerun rates always reported when present.
//
// No expected results are hard-coded: thresholds above come from the
// product contract (S1/S2/S3/S4); every number is computed from records.
//
// CLI: node bench/report.mjs <records.json> [...] [--out <prefix>]
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gradeRep, evaluateS3, S3_RULE } from "./rubric.mjs";
import { summarize, rate, pairedBootstrapReduction } from "./stats.mjs";

export const METHOD = Object.freeze({
  roundTrip: Object.freeze({
    claude: "distinct assistant message ids per episode, final text turn included",
    codex: "inferred consecutive mcp_tool_call batches + agent_message turns (proxy)",
    modelFree: "scripted logical batches (search batch + describe batch + execute/native batches + final synthesis); theoretical optimum, not model behaviour",
  }),
  intermediateTokens: Object.freeze({
    native: "sum of serialized MCP tool-result envelopes returned to the model",
    codemode: "sum of serialized execute result envelopes returned to the model (result + warnings + trace)",
    tokenizer: "gpt-tokenizer 4.1.2 cl100k_base proxy tokens; UTF-8 bytes reported as sensitivity",
    discovery: "tools/list snapshot plus search/describe result envelopes; reported separately, excluded from S2 denominator by contract definition but included in toolChannel sensitivity",
  }),
  s3Rule: S3_RULE,
  thresholds: { s1MinReduction: 0.5, s2MinReduction: 0.3 },
  reps: "failed reps (wrong/missing bundle, provider turn failure after episode start) stay in denominators; only pre-episode harness failures are excluded and logged",
  pairing: "native vs codemode paired by client+scenario+taskId+repIndex",
});

const isCodemodeArm = (arm) => String(arm).startsWith("codemode");
const groupKey = (r) => `${r.client}|${r.scenario}|${r.arm}`;

function summarizeGroup(records) {
  const wall = records.map((r) => r.wallMs);
  const correctnessPass = records.filter((r) => r.correctness?.pass).length;
  return {
    n: records.length,
    wallMs: summarize(wall),
    roundTrips: summarize(records.map((r) => r.roundTrips)),
    intermediateProxyTokens: summarize(records.map((r) => r.tokens?.intermediate?.proxyTokens)),
    intermediateBytes: summarize(records.map((r) => r.tokens?.intermediate?.bytes)),
    discoveryProxyTokens: summarize(records.map((r) => r.tokens?.discovery?.proxyTokens)),
    toolChannelProxyTokens: summarize(records.map((r) => r.tokens?.toolChannel?.proxyTokens)),
    finalAnswerProxyTokens: summarize(records.map((r) => r.tokens?.finalAnswer?.proxyTokens)),
    upstreamCalls: summarize(records.map((r) => r.upstreamCalls?.total)),
    correctness: {
      passRate: rate(correctnessPass, records.length),
      passed: correctnessPass,
      categoryPassRates: Object.fromEntries(
        ["task", "docs", "code", "tests", "dispatch"].map((cat) => [
          cat,
          rate(records.filter((r) => r.correctness?.categories?.[cat]).length, records.length),
        ]),
      ),
    },
    errorRate: rate(records.filter((r) => r.error).length, records.length),
    rerunRate: rate(records.filter((r) => r.rerunCount > 0).length, records.length),
    meanRerunsPerRep: rate(records.reduce((a, r) => a + (r.rerunCount ?? 0), 0), records.length),
  };
}

function pairedComparison(nativeRecords, codemodeRecords, pick) {
  const byKey = new Map();
  for (const r of codemodeRecords) {
    byKey.set(`${r.scenario}|${r.taskId}|${r.repIndex}`, r);
  }
  const pairs = [];
  for (const n of nativeRecords) {
    const c = byKey.get(`${n.scenario}|${n.taskId}|${n.repIndex}`);
    if (!c) continue;
    const baseline = pick(n);
    const treatment = pick(c);
    if (Number.isFinite(baseline) && Number.isFinite(treatment)) {
      pairs.push({ baseline, treatment });
    }
  }
  return pairedBootstrapReduction(pairs);
}

export function buildReport({ generatedAt = new Date().toISOString(), env = null, methodExtra = {}, inputs = [] }) {
  const records = inputs.flatMap((i) => i.records ?? []);
  const counted = records.filter((r) => !r.warmup && r.counted !== false);
  const warmupRecords = records.filter((r) => r.warmup);

  const groups = {};
  const byGroup = new Map();
  for (const r of counted) {
    const key = groupKey(r);
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(r);
  }
  for (const [key, recs] of byGroup) groups[key] = summarizeGroup(recs);

  // Per-client gates. Native arm name is "native"; codemode arms vary by
  // tier ("codemode" billed, "codemode-model-free"). Group tiers are kept
  // separate: a client key here is e.g. "claude" or "model-free".
  const clients = [...new Set(counted.map((r) => r.client))].sort();
  const byClient = {};
  for (const client of clients) {
    const nativeRecs = counted.filter(
      (r) => r.client === client && r.scenario === "happy" && !isCodemodeArm(r.arm),
    );
    const codemodeRecs = counted.filter(
      (r) => r.client === client && r.scenario === "happy" && isCodemodeArm(r.arm),
    );
    if (!nativeRecs.length || !codemodeRecs.length) {
      byClient[client] = {
        s3: { status: "notMeasured", reason: "missing native and/or codemode happy reps" },
        s1: { status: "notMeasured" },
        s2: { status: "notMeasured" },
      };
      continue;
    }
    const s3 = evaluateS3(nativeRecs, codemodeRecs);
    const blocked = s3.status !== "pass";
    const s1Cmp = pairedComparison(nativeRecs, codemodeRecs, (r) => r.roundTrips);
    const s2Cmp = pairedComparison(nativeRecs, codemodeRecs, (r) => r.tokens?.intermediate?.proxyTokens);
    const s2BytesCmp = pairedComparison(nativeRecs, codemodeRecs, (r) => r.tokens?.intermediate?.bytes);
    const gate = (cmp, threshold) =>
      blocked
        ? { status: "blockedByS3", thresholds: threshold, comparison: cmp }
        : cmp.estimate === null || cmp.nPairs === 0
          ? { status: "notMeasured", thresholds: threshold, comparison: cmp }
          : {
              status: cmp.estimate >= threshold ? "pass" : "fail",
              thresholds: threshold,
              comparison: cmp,
            };
    byClient[client] = {
      s3,
      s1: gate(s1Cmp, METHOD.thresholds.s1MinReduction),
      s2: {
        ...gate(s2Cmp, METHOD.thresholds.s2MinReduction),
        bytesSensitivity: s2BytesCmp,
      },
      nNative: nativeRecs.length,
      nCodemode: codemodeRecs.length,
    };
  }

  // Latency/error report (S4) exists even when S1/S2 miss.
  const s4 = {};
  for (const [key, summary] of Object.entries(groups)) {
    s4[key] = {
      wallMsP50: summary.wallMs.p50,
      wallMsP95: summary.wallMs.p95,
      wallMsN: summary.wallMs.n,
      errorRate: summary.errorRate,
      rerunRate: summary.rerunRate,
    };
  }

  const observedModels = [...new Set(records.flatMap((r) => r.models ?? []))].sort();
  const coldWarm = {};
  // Cold/warm container stats intentionally include warmup records: the
  // single cold (first-after-gateway-start) execute is a warmup rep by
  // construction, and excluding warmups would hide it entirely.
  const byGroupAll = new Map();
  for (const r of records) {
    if (r.counted === false && !r.warmup) continue;
    const key = groupKey(r);
    if (!byGroupAll.has(key)) byGroupAll.set(key, []);
    byGroupAll.get(key).push(r);
  }
  for (const [key, recs] of byGroupAll) {
    const cold = recs.filter((r) => r.container?.coldExecute);
    const warm = recs.filter((r) => r.container && !r.container.coldExecute);
    coldWarm[key] = {
      coldExecuteWallMs: summarize(cold.map((r) => r.container?.executeWallMs)),
      warmExecuteWallMs: summarize(warm.map((r) => r.container?.executeWallMs)),
      coldOverheadMs: summarize(cold.map((r) => r.container?.overheadMs)),
      warmOverheadMs: summarize(warm.map((r) => r.container?.overheadMs)),
      gatewayRssBytes: summarize(recs.map((r) => r.memory?.gatewayRssBytes)),
      nCold: cold.length,
      nWarm: warm.length,
    };
  }

  return {
    schemaVersion: 1,
    generatedAt,
    method: { ...METHOD, ...methodExtra },
    env,
    observedModels,
    inputs: {
      files: inputs.map((i) => i.source ?? "inline"),
      totalRecords: records.length,
      countedRecords: counted.length,
      warmupRecords: warmupRecords.length,
      excludedRecords: records
        .filter((r) => r.counted === false && !r.warmup)
        .map((r) => ({
          repId: r.repId, client: r.client, arm: r.arm, reason: r.excludeReason ?? r.error?.kind ?? "excluded",
        })),
    },
    groups,
    coldWarm,
    byClient,
    s4,
    records: counted, // raw redacted observations retained for audit
  };
}

export function renderMarkdown(report) {
  const lines = [];
  lines.push("# T09 benchmark report (generated)");
  lines.push("");
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Counted records: ${report.inputs.countedRecords} (warmup excluded: ${report.inputs.warmupRecords})`);
  if (report.observedModels.length) lines.push(`Observed models: ${report.observedModels.join(", ")}`);
  lines.push("");
  lines.push("## Groups");
  lines.push("");
  lines.push("| group | n | wall p50/p95 ms | round trips mean | intermediate proxy tok mean | pass rate | error rate | rerun rate |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const [key, g] of Object.entries(report.groups)) {
    const fmt = (x) => (x === null || x === undefined ? "-" : Number(x).toFixed(2));
    lines.push(
      `| ${key} | ${g.n} | ${fmt(g.wallMs.p50)}/${fmt(g.wallMs.p95)} | ${fmt(g.roundTrips.mean)} | ${fmt(g.intermediateProxyTokens.mean)} | ${fmt(g.correctness.passRate)} | ${fmt(g.errorRate)} | ${fmt(g.rerunRate)} |`,
    );
  }
  lines.push("");
  lines.push("## Gates by client");
  lines.push("");
  for (const [client, gates] of Object.entries(report.byClient)) {
    lines.push(`### ${client}`);
    lines.push(`- S3 correctness: ${gates.s3.status}` +
      (gates.s3.codemodePassRate !== undefined
        ? ` (native ${gates.s3.nativePassRate}, codemode ${gates.s3.codemodePassRate}, gapPp ${gates.s3.gapPp?.toFixed?.(1)})`
        : ` (${gates.s3.reason ?? ""})`));
    if (gates.s1.comparison) {
      lines.push(`- S1 round-trip reduction: ${gates.s1.status} estimate=${gates.s1.comparison.estimate} ci95=${JSON.stringify(gates.s1.comparison.ci95)} pairs=${gates.s1.comparison.nPairs}`);
    } else lines.push(`- S1 round-trip reduction: ${gates.s1.status}`);
    if (gates.s2.comparison) {
      lines.push(`- S2 intermediate-token reduction: ${gates.s2.status} estimate=${gates.s2.comparison.estimate} ci95=${JSON.stringify(gates.s2.comparison.ci95)} pairs=${gates.s2.comparison.nPairs} bytesSensitivity=${gates.s2.bytesSensitivity?.estimate}`);
    } else lines.push(`- S2 intermediate-token reduction: ${gates.s2.status}`);
  }
  lines.push("");
  lines.push("## S4 latency / errors");
  lines.push("");
  lines.push("| group | wall p50 ms | wall p95 ms | n | error rate | rerun rate |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const [key, s] of Object.entries(report.s4)) {
    lines.push(`| ${key} | ${s.wallMsP50} | ${s.wallMsP95} | ${s.wallMsN} | ${s.errorRate} | ${s.rerunRate} |`);
  }
  lines.push("");
  lines.push("Method and counting rules: see bench/README.md. Raw redacted records are in the companion JSON report.");
  lines.push("");
  return lines.join("\n");
}

async function main() {
  const argv = process.argv.slice(2);
  const files = argv.filter((a) => !a.startsWith("--") && argv[argv.indexOf(a) - 1] !== "--out");
  const outIdx = argv.indexOf("--out");
  const outPrefix = outIdx >= 0 ? argv[outIdx + 1] : null;
  if (!files.length) {
    console.error("usage: node bench/report.mjs <records.json> [...] [--out <prefix>]");
    process.exit(2);
  }
  const inputs = [];
  for (const file of files) {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    inputs.push({ source: file, records: parsed.records ?? parsed });
  }
  const report = buildReport({ inputs });
  const stamp = report.generatedAt.replace(/[:.]/g, "-");
  const here = dirname(fileURLToPath(import.meta.url));
  const prefix = outPrefix ?? join(here, "results", `report-${stamp}`);
  await writeFile(`${prefix}.json`, JSON.stringify(report, null, 2));
  await writeFile(`${prefix}.md`, renderMarkdown(report));
  console.log(JSON.stringify({ reportJson: `${prefix}.json`, reportMd: `${prefix}.md`, counted: report.inputs.countedRecords }));
}

// Re-export for runners/tests that grade standalone records files.
export { gradeRep };

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((err) => {
    console.error(`report failed: ${err.message}`);
    process.exitCode = 1;
  });
}
