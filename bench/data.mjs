// Frozen synthetic benchmark dataset (T09, bench-v1).
//
// Three representative tasks exercising the canonical workflow from the
// product contract: get_task -> (search_docs + find_components in parallel)
// -> (read_doc + get_impact + get_tests in parallel). Everything is
// synthetic and deterministic; the same builders serve the fixture
// upstreams AND the billed-run payload reconstruction, so the envelope
// sizes counted in bench are exactly the envelopes the gateway returns.
//
// The golden bundles below are the independent grading ground truth
// (bench/rubric.mjs). Prompts given to either arm contain only the taskId
// and the final bundle schema — never these answers.

export const DATASET_VERSION = "bench-v1";

const FILLER_SENTENCES = [
  "Confirm the owning service and its on-call rotation before changing any behavior.",
  "Record the change window, the rollback trigger, and the dashboard that proves recovery.",
  "Prefer a small reversible step over a broad change when the blast radius is unclear.",
  "Check downstream consumers for cached copies of the affected configuration.",
  "Verify idempotency for retried operations and keep the audit trail complete.",
  "Escalate to the service owner when the observed metric differs from the baseline.",
  "Keep synthetic markers in this fixture body so graders can detect exact copies.",
];

function bodyFor(seedText, docId, targetChars) {
  const marker = `SYNTHETIC-BODY-${docId}`;
  const paragraphs = [
    `${seedText} (${docId})`,
    `Marker: ${marker}.`,
  ];
  let body = paragraphs.join("\n\n");
  let i = 0;
  while (body.length < targetChars) {
    body += `\n\n${FILLER_SENTENCES[i % FILLER_SENTENCES.length]}`;
    i += 1;
  }
  return body;
}

function doc(docId, title, snippet, primary = false) {
  return {
    docId,
    title,
    snippet,
    body: bodyFor(title, docId, primary ? 1400 : 420),
  };
}

export const TASKS = [
  {
    taskId: "TASK-101",
    title: "Synthetic cutover migration",
    docQuery: "cutover",
    docs: [
      doc("DOC-N1", "Cutover runbook", "Primary synthetic runbook for the cutover migration.", true),
      doc("DOC-N2", "Cutover checklist", "Pre-cutover checks and sign-offs."),
      doc("DOC-N3", "Cutover rollback notes", "Rollback triggers for the synthetic cutover."),
      doc("DOC-N4", "Deployment windows", "Allowed synthetic deployment windows."),
      doc("DOC-N5", "Feature flags procedure", "Synthetic flag hygiene for migrations."),
      doc("DOC-N6", "Incident escalation", "Who to page in the synthetic fixture."),
    ],
    components: ["COMP-NORTH", "COMP-EAST"],
    impacted: {
      "COMP-NORTH": [
        "svc-north-api", "svc-north-worker", "svc-billing", "svc-auth",
        "svc-search", "svc-reports", "svc-cache", "svc-notify",
        "svc-audit", "svc-metrics",
      ],
      "COMP-EAST": [
        "svc-east-api", "svc-east-worker", "svc-auth", "svc-reports",
        "svc-cache", "svc-notify", "svc-audit", "svc-metrics",
      ],
    },
    tests: {
      "COMP-NORTH": [
        "test_comp_north_cutover", "test_comp_north_rollback", "test_comp_north_flags",
      ],
      "COMP-EAST": ["test_comp_east_cutover", "test_comp_east_rollback"],
    },
  },
  {
    taskId: "TASK-102",
    title: "Synthetic billing retry cleanup",
    docQuery: "billing retry",
    docs: [
      doc("DOC-B1", "Billing retry runbook", "Primary synthetic runbook for billing retries.", true),
      doc("DOC-B2", "Billing retry checklist", "Checks before enabling synthetic retries."),
      doc("DOC-B3", "Ledger reconciliation notes", "Synthetic ledger invariants."),
      doc("DOC-B4", "Invoice generation windows", "Invoice batch timing in the fixture."),
      doc("DOC-B5", "Dunning policy overview", "Synthetic dunning rules."),
      doc("DOC-B6", "Refund handling notes", "Refund edge cases in the fixture."),
    ],
    components: ["COMP-BILL", "COMP-CORE"],
    impacted: {
      "COMP-BILL": [
        "svc-billing-api", "svc-ledger", "svc-invoice", "svc-payments",
        "svc-auth", "svc-notify", "svc-reports", "svc-audit",
        "svc-metrics", "svc-search",
      ],
      "COMP-CORE": [
        "svc-core-api", "svc-ledger", "svc-auth", "svc-audit",
        "svc-metrics", "svc-cache",
      ],
    },
    tests: {
      "COMP-BILL": [
        "test_comp_bill_retry", "test_comp_bill_ledger", "test_comp_bill_dunning",
      ],
      "COMP-CORE": ["test_comp_core_retry", "test_comp_core_ledger"],
    },
  },
  {
    taskId: "TASK-103",
    title: "Synthetic search ranking refresh",
    docQuery: "search ranking",
    docs: [
      doc("DOC-S1", "Search ranking guide", "Primary synthetic guide for ranking refresh.", true),
      doc("DOC-S2", "Ranking signals checklist", "Signals to verify after a refresh."),
      doc("DOC-S3", "Index compaction notes", "Compaction in the synthetic index."),
      doc("DOC-S4", "Query logging overview", "Synthetic query log schema."),
      doc("DOC-S5", "Relevance evaluation notes", "Offline relevance checks."),
      doc("DOC-S6", "Fallback ranking behavior", "Fallbacks when signals are missing."),
    ],
    components: ["COMP-RANK", "COMP-INDEX"],
    impacted: {
      "COMP-RANK": [
        "svc-search-api", "svc-indexer", "svc-ranker", "svc-cache",
        "svc-auth", "svc-reports", "svc-audit", "svc-metrics",
        "svc-notify", "svc-billing",
      ],
      "COMP-INDEX": [
        "svc-indexer", "svc-search-api", "svc-ranker", "svc-cache",
        "svc-metrics", "svc-audit",
      ],
    },
    tests: {
      "COMP-RANK": [
        "test_comp_rank_refresh", "test_comp_rank_signals", "test_comp_rank_fallbacks",
      ],
      "COMP-INDEX": ["test_comp_index_refresh", "test_comp_index_signals"],
    },
  },
];

export const taskById = (taskId) => TASKS.find((t) => t.taskId === taskId);
export const taskByDocQuery = (query) => TASKS.find((t) => t.docQuery === query);
export const docById = (docId) => {
  for (const t of TASKS) {
    const found = t.docs.find((d) => d.docId === docId);
    if (found) return found;
  }
  return undefined;
};
export const primaryDoc = (task) => task.docs[0];
export const primaryComponent = (task) => task.components[0];

// --- MCP result envelope builders (single source of truth) -----------------
// These mirror integration/client-compat/fixture-upstream.mjs conventions:
// text JSON content plus a partial structuredContent and _meta. The
// duplication is deliberate: it is part of what a native model receives.
const text = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const errorText = (value) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
  isError: true,
});

export function getTaskResult(task) {
  return {
    ...text({
      taskId: task.taskId,
      title: task.title,
      docQuery: task.docQuery,
    }),
    structuredContent: { taskId: task.taskId },
    _meta: { fixture: "bench" },
  };
}
export function searchDocsResult(task) {
  return text({
    results: task.docs.map(({ docId, title, snippet }) => ({ docId, title, snippet })),
  });
}
export function readDocResult(docEntry) {
  return {
    ...text({ docId: docEntry.docId, title: docEntry.title, body: docEntry.body }),
    structuredContent: { docId: docEntry.docId, ok: true },
    _meta: { fixture: "bench" },
  };
}
export function findComponentsResult(task) {
  return {
    ...text({ components: task.components }),
    structuredContent: { components: task.components },
    _meta: { fixture: "bench" },
  };
}
export function getImpactResult(task, component) {
  const impacted = task.impacted[component] ?? [];
  return {
    ...text({ component, impacted }),
    structuredContent: { component, impacted },
    _meta: { fixture: "bench" },
  };
}
export function getTestsResult(task, component) {
  const tests = task.tests[component] ?? [];
  return {
    ...text({ component, tests }),
    // Deliberately mirrors the T08 fixture: tests live only in text content.
    structuredContent: { component, ok: true },
    _meta: { fixture: "bench" },
  };
}
export function missingDocResult() {
  return errorText("synthetic missing doc");
}
export function unknownResult() {
  return errorText("unknown synthetic benchmark tool");
}

// Deterministic envelope reconstruction for a dispatched upstream call.
// Used by billed reps when the client transcript does not expose tool
// result payloads (payloadSource="reconstructed"); the fixture returns
// byte-identical envelopes for the same arguments.
export function envelopeForCall(server, tool, args = {}) {
  if (server === "tasks" && tool === "get_task") {
    const task = taskById(args.id);
    return task ? getTaskResult(task) : errorText("unknown synthetic task");
  }
  if (server === "docs" && tool === "search_docs") {
    const task = taskByDocQuery(args.query);
    return task ? searchDocsResult(task) : text({ results: [] });
  }
  if (server === "docs" && tool === "read_doc") {
    if (args.docId === "DOC-MISSING") return missingDocResult();
    const entry = docById(args.docId);
    return entry ? readDocResult(entry) : errorText("unknown synthetic doc");
  }
  if (server === "graph" && tool === "find_components") {
    const task = taskById(args.taskId);
    return task ? findComponentsResult(task) : text({ components: [] });
  }
  if (server === "graph" && tool === "get_impact") {
    const task = TASKS.find((t) => t.components.includes(args.component));
    return task ? getImpactResult(task, args.component) : errorText("unknown synthetic component");
  }
  if (server === "graph" && tool === "get_tests") {
    const task = TASKS.find((t) => t.components.includes(args.component));
    return task ? getTestsResult(task, args.component) : errorText("unknown synthetic component");
  }
  return unknownResult();
}

// --- Golden bundles + required dispatch ------------------------------------
export function goldenBundle(task) {
  const docEntry = primaryDoc(task);
  const component = primaryComponent(task);
  return {
    taskId: task.taskId,
    title: task.title,
    docId: docEntry.docId,
    docTitle: docEntry.title,
    body: docEntry.body,
    components: [...task.components],
    impacted: [...task.impacted[component]],
    tests: [...task.tests[component]],
    complete: true,
  };
}

export function requiredCalls(task) {
  const docEntry = primaryDoc(task);
  const component = primaryComponent(task);
  return [
    { server: "tasks", tool: "get_task", args: { id: task.taskId } },
    { server: "docs", tool: "search_docs", args: { query: task.docQuery } },
    { server: "graph", tool: "find_components", args: { taskId: task.taskId } },
    { server: "docs", tool: "read_doc", args: { docId: docEntry.docId } },
    { server: "graph", tool: "get_impact", args: { component } },
    { server: "graph", tool: "get_tests", args: { component } },
  ];
}

// Logical server/tool identities -> upstream description strings. The
// native prompt lists these descriptions (exactly what tools/list shows)
// so a native model can find hash-named tools without answer leakage.
export const TOOL_DESCRIPTIONS = {
  "tasks.get_task": "Get a synthetic benchmark task by id",
  "docs.search_docs": "Search synthetic benchmark documents by query",
  "docs.read_doc": "Read one synthetic benchmark document by id",
  "graph.find_components": "Find synthetic benchmark code components for a task",
  "graph.get_impact": "Get synthetic benchmark impact for a component",
  "graph.get_tests": "Get synthetic benchmark tests for a component",
};

export const BENCH_POLICY_ALLOW = [
  ["tasks", "get_task"],
  ["docs", "search_docs"],
  ["docs", "read_doc"],
  ["graph", "find_components"],
  ["graph", "get_impact"],
  ["graph", "get_tests"],
];
