// Independently gradeable correctness rubric (S3 gate) for T09.
//
// Grading compares three independent artefacts and never the runner's own
// claims: (1) the model's final parsed bundle, (2) the frozen golden
// bundle from bench/data.mjs, (3) upstream counter deltas (ground truth
// for dispatch). A rep passes only when every category passes AND the
// required calls were actually dispatched with the correct arguments —
// a lucky final answer without dispatch (or vice versa) still fails.
import { goldenBundle, requiredCalls } from "./data.mjs";

const eqArray = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

function sameCall(row, req) {
  if (row.server !== req.server || row.tool !== req.tool) return false;
  return Object.entries(req.args).every(([k, v]) => row.args?.[k] === v);
}

export function gradeRep({ task, finalParsed, countersDelta = [] }) {
  const golden = goldenBundle(task);
  const required = requiredCalls(task);
  const categories = {};
  const scores = {};

  const formatOk = Boolean(finalParsed) && typeof finalParsed === "object" && !Array.isArray(finalParsed);
  categories.format = formatOk;
  scores.format = formatOk ? 1 : 0;

  if (!formatOk) {
    for (const k of ["task", "docs", "code", "tests", "dispatch"]) {
      categories[k] = false;
      scores[k] = 0;
    }
    return { pass: false, categories, scores, goldenTaskId: task.taskId };
  }

  // task: id + title exact (id alone earns partial credit).
  const idOk = finalParsed.taskId === golden.taskId;
  const titleOk = finalParsed.title === golden.title;
  categories.task = idOk && titleOk;
  scores.task = idOk && titleOk ? 1 : idOk ? 0.5 : 0;

  // docs: primary doc id + title + exact body (marker-only earns partial).
  const docIdOk = finalParsed.docId === golden.docId;
  const docTitleOk = finalParsed.docTitle === golden.docTitle;
  const bodyExact = finalParsed.body === golden.body;
  const bodyMarker =
    typeof finalParsed.body === "string" &&
    finalParsed.body.includes(`SYNTHETIC-BODY-${golden.docId}`);
  categories.docs = docIdOk && docTitleOk && bodyExact;
  scores.docs =
    (docIdOk ? 0.3 : 0) + (docTitleOk ? 0.2 : 0) + (bodyExact ? 0.5 : bodyMarker ? 0.25 : 0);

  // code: component list exact + impacted list exact for the primary.
  const compsOk = eqArray(finalParsed.components, golden.components);
  const impactedOk = eqArray(finalParsed.impacted, golden.impacted);
  categories.code = compsOk && impactedOk;
  scores.code = (compsOk ? 0.5 : 0) + (impactedOk ? 0.5 : 0);

  // tests: exact list for the primary component.
  categories.tests = eqArray(finalParsed.tests, golden.tests);
  scores.tests = categories.tests ? 1 : 0;

  // dispatch: every required call present with correct args, and no
  // workflow-tool call carrying wrong arguments (wrong-arg dispatch is a
  // correctness failure even if a correct call also happened).
  const workflowTools = new Set(required.map((r) => `${r.server}.${r.tool}`));
  const missing = required.filter((req) => !countersDelta.some((row) => sameCall(row, req)));
  const wrongArg = countersDelta.filter(
    (row) =>
      workflowTools.has(`${row.server}.${row.tool}`) &&
      !required.some((req) => sameCall(row, req)),
  );
  categories.dispatch = missing.length === 0 && wrongArg.length === 0;
  scores.dispatch = required.length
    ? (required.length - missing.length) / required.length
    : 0;

  // Overall: every category must pass; complete:true must be honest.
  const completeHonest =
    finalParsed.complete !== true ||
    (categories.task && categories.docs && categories.code && categories.tests && categories.dispatch);
  categories.completeFlag = completeHonest;

  const pass =
    categories.task &&
    categories.docs &&
    categories.code &&
    categories.tests &&
    categories.dispatch &&
    completeHonest;

  return {
    pass,
    categories,
    scores,
    missingCalls: missing.map((r) => `${r.server}.${r.tool}`),
    wrongArgCalls: wrongArg.map((r) => `${r.server}.${r.tool}`),
    goldenTaskId: task.taskId,
  };
}

// Pre-registered S3 rule (declared before any billed data exists):
// per client, Code Mode pass rate must be >= 60% and no more than 20
// percentage points below the native pass rate on the same reps, so
// equivalence cannot be claimed from two failing arms.
export const S3_RULE = Object.freeze({
  codemodeMinPassRate: 0.6,
  maxPassRateGapPp: 20,
});

export function evaluateS3(nativeRecords, codemodeRecords) {
  const passRate = (recs) =>
    recs.length ? recs.filter((r) => r.correctness?.pass).length / recs.length : null;
  const nativeRate = passRate(nativeRecords);
  const codemodeRate = passRate(codemodeRecords);
  if (nativeRate === null || codemodeRate === null) {
    return { status: "notMeasured", nativePassRate: nativeRate, codemodePassRate: codemodeRate };
  }
  const gapPp = (nativeRate - codemodeRate) * 100;
  const pass = codemodeRate >= S3_RULE.codemodeMinPassRate && gapPp <= S3_RULE.maxPassRateGapPp;
  return {
    status: pass ? "pass" : "fail",
    nativePassRate: nativeRate,
    codemodePassRate: codemodeRate,
    gapPp,
    rule: S3_RULE,
    nNative: nativeRecords.length,
    nCodemode: codemodeRecords.length,
  };
}
