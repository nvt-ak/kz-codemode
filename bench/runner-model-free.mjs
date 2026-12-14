// T09 model-free benchmark driver (no model calls, no billing).
//
// Drives the shipped CLI gateway through the MCP SDK with a scripted
// "perfect model" implementing the optimal legal schedule for each arm:
// - native: parallel batches where dependencies allow (batch 2 and 3 use
//   Promise.all), 3 tool batches + 1 final synthesis turn = 4 round trips.
// - codemode: 1 search batch + 1 describe batch + 1 execute + 1 final
//   synthesis = 4 round trips (describe counted even though some real
//   clients skip it; the record keeps both counts for sensitivity).
// This tier measures gateway/container latency (cold vs warm), upstream
// calls (counters), model-visible payload sizes (pinned proxy tokens) and
// validates the rubric against golden bundles. It is NOT billed-model
// evidence for S1/S2 — see runner-billed.mjs.
//
// Usage: node bench/runner-model-free.mjs [--reps N] [--warmup N] [--tasks TASK-101,...] [--out path]
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  POLICIES,
  countersSince,
  extendedVersions,
  gatewayRssBytes,
  makeWorkspace,
  readCounters,
  startGatewayProcessBench,
} from "./harness.mjs";
import {
  TOOL_DESCRIPTIONS,
  TASKS,
  goldenBundle,
  primaryComponent,
  primaryDoc,
} from "./data.mjs";
import { gradeRep } from "./rubric.mjs";
import { payloadStats, sumPayloadStats } from "./tokenize.mjs";
import { sha256Prefix } from "./transcript.mjs";
import { buildReport, renderMarkdown } from "./report.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(HERE, "results");

function opt(name, def) {
  const args = process.argv.slice(2);
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
}
const REPS = Number(opt("--reps", "10"));
const WARMUP = Number(opt("--warmup", "2"));
const taskFilter = opt("--tasks", "");
const TASKS_SEL = taskFilter
  ? TASKS.filter((t) => taskFilter.split(",").includes(t.taskId))
  : TASKS;
if (!TASKS_SEL.length) {
  console.error(`no tasks match --tasks=${taskFilter}`);
  process.exit(2);
}

const textOf = (res) => (res.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
const jsonText = (res) => JSON.parse(textOf(res));
const publicName = (server, tool) =>
  `t_${createHash("sha256").update(JSON.stringify([server, tool])).digest("hex")}`;

// Canonical codemode program: derives every value from tool results,
// with only the taskId literal supplied (exactly what a prompt may give).
function codemodeProgram(taskId) {
  return `
const task = mcp.json(await mcp.call("tasks", "get_task", { id: ${JSON.stringify(taskId)} }));
const [sr, cr] = await Promise.all([
  mcp.call("docs", "search_docs", { query: task.docQuery }),
  mcp.call("graph", "find_components", { taskId: task.taskId }),
]);
const components = mcp.json(cr).components;
const docId = mcp.json(sr).results[0].docId;
const comp = components[0];
const [dr, ir, tr] = await Promise.all([
  mcp.call("docs", "read_doc", { docId }),
  mcp.call("graph", "get_impact", { component: comp }),
  mcp.call("graph", "get_tests", { component: comp }),
]);
const d = mcp.json(dr);
return {
  taskId: task.taskId,
  title: task.title,
  docId: d.docId,
  docTitle: d.title,
  body: d.body,
  components,
  impacted: mcp.json(ir).impacted,
  tests: mcp.json(tr).tests,
  complete: true,
};`;
}

async function runCodemodeRep({ discovery, task, warmup, repIndex, repId, gateway }) {
  const started = Date.now();
  // Discovery batch 1: one search per needed logical tool (logical batch).
  const t0 = Date.now();
  const searches = [];
  for (const key of Object.keys(TOOL_DESCRIPTIONS)) {
    const [server, tool] = key.split(".");
    const res = await discovery.callTool({ name: "search", arguments: { query: tool } });
    searches.push({ server, res });
  }
  const found = new Map(searches.map(({ server, res }) => {
    const list = jsonText(res);
    const hit = list.find((r) => r.permission?.allowed === true) ?? list[0];
    return [server, hit];
  }));
  // Discovery batch 2: describe each found tool.
  const describes = [];
  for (const hit of found.values()) {
    if (!hit) continue;
    const res = await discovery.callTool({ name: "describe", arguments: { name: hit.name } });
    describes.push(res);
  }
  const discoveryMs = Date.now() - t0;

  const execStart = Date.now();
  const execRes = await discovery.callTool({
    name: "execute",
    arguments: { code: codemodeProgram(task.taskId) },
  });
  const execWallMs = Date.now() - execStart;
  const execEnvelope = { content: execRes.content ?? [], isError: execRes.isError === true, structuredContent: execRes.structuredContent };
  const execParsed = jsonText(execRes);
  const finalParsed = execParsed.result ?? null;
  const finalText = finalParsed ? JSON.stringify(finalParsed) : "";
  const wallMs = Date.now() - started;

  const innerMs = (execParsed.trace?.records ?? []).reduce((a, r) => a + (r.durationMs ?? 0), 0);
  return {
    execRes,
    execEnvelope,
    execParsed,
    finalParsed,
    finalText,
    wallMs,
    execWallMs,
    innerMs,
    overheadMs: Math.max(0, execWallMs - innerMs),
    discoveryMs,
    discoveryPayloads: [...searches.map((s) => s.res), ...describes.map((r) => r)],
    roundTrips: 4,
    roundTripDetail: { countMethod: "model-free-scripted-batches", discoveryTurns: 2, toolTurns: 1, finalTurns: 1, discoveryTurnsExclDescribe: 1 },
  };
}

async function runNativeRep({ native, nativeToolsByKey, task }) {
  const started = Date.now();
  const tool = (server, name) => nativeToolsByKey.get(`${server}.${name}`);
  // Batch 1: get_task.
  const t1 = await native.callTool({ name: tool("tasks", "get_task"), arguments: { id: task.taskId } });
  const taskJson = jsonText(t1);
  // Batch 2: search + find in parallel.
  const [sr, cr] = await Promise.all([
    native.callTool({ name: tool("docs", "search_docs"), arguments: { query: taskJson.docQuery } }),
    native.callTool({ name: tool("graph", "find_components"), arguments: { taskId: taskJson.taskId } }),
  ]);
  const docId = jsonText(sr).results[0].docId;
  const components = jsonText(cr).components;
  const comp = components[0];
  // Batch 3: read + impact + tests in parallel.
  const [dr, ir, tr] = await Promise.all([
    native.callTool({ name: tool("docs", "read_doc"), arguments: { docId } }),
    native.callTool({ name: tool("graph", "get_impact"), arguments: { component: comp } }),
    native.callTool({ name: tool("graph", "get_tests"), arguments: { component: comp } }),
  ]);
  const d = jsonText(dr);
  const finalParsed = {
    taskId: taskJson.taskId,
    title: taskJson.title,
    docId: d.docId,
    docTitle: d.title,
    body: d.body,
    components,
    impacted: jsonText(ir).impacted,
    tests: jsonText(tr).tests,
    complete: true,
  };
  return {
    envelopes: [t1, sr, cr, dr, ir, tr],
    finalParsed,
    finalText: JSON.stringify(finalParsed),
    wallMs: Date.now() - started,
  };
}

function envelopePayload(res) {
  return {
    content: res.content ?? [],
    ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
    ...(res._meta !== undefined ? { _meta: res._meta } : {}),
    ...(res.isError ? { isError: true } : {}),
  };
}

async function main() {
  const ws = await makeWorkspace();
  const gateway = await startGatewayProcessBench(ws);
  const discovery = new Client({ name: "kz-t09-bench-codemode", version: "1" });
  const native = new Client({ name: "kz-t09-bench-native", version: "1" });
  const records = [];
  let firstExecuteDone = false;
  try {
    await discovery.connect(new StreamableHTTPClientTransport(new URL(gateway.url)));
    await native.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}?codemode=false`)));

    // Native tool lookup by description (what a native model sees).
    const nativeListed = (await native.listTools()).tools;
    const nativeByDesc = new Map(nativeListed.map((t) => [t.description, t.name]));
    const nativeToolsByKey = new Map();
    for (const [key, desc] of Object.entries(TOOL_DESCRIPTIONS)) {
      const [server, tool] = key.split(".");
      const actual = nativeByDesc.get(desc) ?? publicName(server, tool);
      nativeToolsByKey.set(key, actual);
    }
    const nativeToolsListPayload = envelopePayload({ content: [{ type: "text", text: JSON.stringify(nativeListed) }] });
    const codemodeToolsList = (await discovery.listTools()).tools;

    const makeRecordBase = (task, arm, repIndex, warmup) => ({
      schemaVersion: 1,
      repId: `${arm}-${task.taskId}-r${repIndex}${warmup ? "-warmup" : ""}`,
      client: "model-free",
      arm,
      tier: "model-free",
      scenario: "happy",
      taskId: task.taskId,
      repIndex,
      warmup,
      counted: !warmup,
      startedAt: new Date().toISOString(),
      models: [],
    });

    const plan = [];
    for (let w = 0; w < WARMUP; w += 1) plan.push({ repIndex: w, warmup: true });
    for (let i = 0; i < REPS; i += 1) plan.push({ repIndex: i, warmup: false });

    for (const task of TASKS_SEL) {
      for (const step of plan) {
        // --- codemode arm ---
        {
          const beforeRows = await readCounters(ws.countersPath);
          const cold = !firstExecuteDone;
          const r = await runCodemodeRep({ discovery, task, warmup: step.warmup, repIndex: step.repIndex, repId: "", gateway });
          firstExecuteDone = true;
          const delta = countersSince(await readCounters(ws.countersPath), beforeRows.length);
          const grade = gradeRep({ task, finalParsed: r.finalParsed, countersDelta: delta });
          const disc = sumPayloadStats(r.discoveryPayloads.map(envelopePayload));
          const inter = payloadStats(r.execEnvelope);
          const rss = await gatewayRssBytes(gateway.pid);
          records.push({
            ...makeRecordBase(task, "codemode-model-free", step.repIndex, step.warmup),
            wallMs: r.wallMs,
            roundTrips: r.roundTrips,
            roundTripDetail: r.roundTripDetail,
            upstreamCalls: { total: delta.length, byTool: Object.fromEntries(Object.entries(delta.reduce((a, row) => { const k = `${row.server}.${row.tool}`; a[k] = (a[k] ?? 0) + 1; return a; }, {}))) },
            tokens: {
              discovery: disc,
              intermediate: inter,
              intermediateBreakdown: {
                result: payloadStats(r.execParsed.result ?? null),
                trace: payloadStats(r.execParsed.trace ?? null),
                warnings: payloadStats(r.execParsed.warnings ?? []),
                envelopeOverheadApprox: {
                  proxyTokens: Math.max(0, inter.proxyTokens - payloadStats(r.execParsed.result ?? null).proxyTokens - payloadStats(r.execParsed.trace ?? null).proxyTokens),
                  bytes: Math.max(0, inter.bytes - payloadStats(r.execParsed.result ?? null).bytes - payloadStats(r.execParsed.trace ?? null).bytes),
                  chars: Math.max(0, inter.chars - payloadStats(r.execParsed.result ?? null).chars - payloadStats(r.execParsed.trace ?? null).chars),
                },
              },
              finalAnswer: payloadStats(r.finalText),
              toolChannel: { proxyTokens: disc.proxyTokens + inter.proxyTokens, bytes: disc.bytes + inter.bytes, chars: disc.chars + inter.chars },
              payloadSource: "transcript",
            },
            correctness: grade,
            error: r.execParsed.status === "succeeded" ? null : { kind: `execute-${r.execParsed.status}` },
            rerunCount: 0,
            container: { coldExecute: cold, executeWallMs: r.execWallMs, innerMs: r.innerMs, overheadMs: r.overheadMs },
            memory: { gatewayRssBytes: rss },
            gatewayStartupMs: gateway.startupMs,
            finalHash: sha256Prefix(r.finalText),
          });
        }
        // --- native arm ---
        {
          const beforeRows = await readCounters(ws.countersPath);
          const r = await runNativeRep({ native, nativeToolsByKey, task });
          const delta = countersSince(await readCounters(ws.countersPath), beforeRows.length);
          const grade = gradeRep({ task, finalParsed: r.finalParsed, countersDelta: delta });
          const inter = sumPayloadStats(r.envelopes.map(envelopePayload));
          const rss = await gatewayRssBytes(gateway.pid);
          records.push({
            ...makeRecordBase(task, "native", step.repIndex, step.warmup),
            wallMs: r.wallMs,
            roundTrips: 4,
            roundTripDetail: { countMethod: "model-free-scripted-batches", discoveryTurns: 0, toolTurns: 3, finalTurns: 1, discoveryTurnsExclDescribe: 0, toolsListInPrompt: true },
            upstreamCalls: { total: delta.length, byTool: Object.fromEntries(Object.entries(delta.reduce((a, row) => { const k = `${row.server}.${row.tool}`; a[k] = (a[k] ?? 0) + 1; return a; }, {}))) },
            tokens: {
              discovery: payloadStats(nativeToolsListPayload),
              intermediate: inter,
              finalAnswer: payloadStats(r.finalText),
              toolChannel: { proxyTokens: payloadStats(nativeToolsListPayload).proxyTokens + inter.proxyTokens, bytes: payloadStats(nativeToolsListPayload).bytes + inter.bytes, chars: payloadStats(nativeToolsListPayload).chars + inter.chars },
              payloadSource: "transcript",
            },
            correctness: grade,
            error: null,
            rerunCount: 0,
            container: null,
            memory: { gatewayRssBytes: rss },
            gatewayStartupMs: gateway.startupMs,
            finalHash: sha256Prefix(r.finalText),
            codemodeToolsListCount: codemodeToolsList.length,
            goldenSanity: goldenBundle(task).complete,
            primaryDocSanity: primaryDoc(task).docId,
            primaryComponentSanity: primaryComponent(task),
          });
        }
        console.log(`ok ${task.taskId} rep=${step.repIndex}${step.warmup ? " warmup" : ""}`);
      }
    }
  } catch (err) {
    console.error(`model-free bench failed: ${err.stack ?? err.message}`);
    records.push({
      schemaVersion: 1,
      repId: "harness-crash",
      client: "model-free",
      arm: "harness",
      scenario: "happy",
      taskId: TASKS_SEL[0]?.taskId ?? "none",
      repIndex: -1,
      warmup: false,
      counted: false,
      excludeReason: `harness-crash: ${String(err.message).slice(0, 300)}`,
      error: { kind: "harness-crash" },
      wallMs: null,
      roundTrips: null,
      tokens: {},
      correctness: { pass: false },
      upstreamCalls: { total: 0 },
      rerunCount: 0,
    });
    process.exitCode = 1;
  } finally {
    await discovery.close().catch(() => {});
    await native.close().catch(() => {});
    await gateway.close().catch(() => {});
  }

  const env = await extendedVersions({ includeClients: false });
  const generatedAt = new Date().toISOString();
  const stamp = generatedAt.replace(/[:.]/g, "-");
  await mkdir(RESULTS_DIR, { recursive: true });
  const recordsPath = join(RESULTS_DIR, `model-free-${stamp}.json`);
  const file = {
    schemaVersion: 1,
    generatedAt,
    tier: "model-free",
    env,
    method: {
      repsPerTask: REPS,
      warmupPerTask: WARMUP,
      tasks: TASKS_SEL.map((t) => t.taskId),
      gatewayStartupMs: gateway.startupMs,
      note: "Scripted perfect-model schedule; measures gateway/container/payloads, not billed model behaviour.",
    },
    records,
  };
  await writeFile(recordsPath, JSON.stringify(file, null, 2));

  const report = buildReport({
    generatedAt,
    env,
    inputs: [{ source: recordsPath, records }],
    methodExtra: { tier: "model-free", repsPerTask: REPS, warmupPerTask: WARMUP },
  });
  const reportPrefix = join(RESULTS_DIR, `report-model-free-${stamp}`);
  await writeFile(`${reportPrefix}.json`, JSON.stringify(report, null, 2));
  await writeFile(`${reportPrefix}.md`, renderMarkdown(report));
  await ws.cleanup().catch(() => {});
  console.log(JSON.stringify({
    records: recordsPath.replace(process.env.HOME ?? "", "~"),
    reportMd: `${reportPrefix}.md`,
    counted: report.inputs.countedRecords,
    groups: Object.keys(report.groups),
  }, null, 2));
  const anyFail = records.some((r) => r.counted && !r.correctness?.pass);
  if (anyFail) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`runner-model-free failed: ${err.message}`);
  process.exitCode = 1;
});
