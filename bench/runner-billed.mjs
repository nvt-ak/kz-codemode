// T09 billed real-client benchmark runner (MODEL CALLS — GUARDED).
//
// Runs pinned Claude Code and/or Codex against the shipped gateway with
// the frozen bench fixture. Refuses to run unless BOTH --confirm-billed
// and KZ_BENCH_BILLED_OK=1 are present, mirroring the T08 guard: billed
// runs require explicit approval/budget at execution time (task Risks).
//
// Design (pre-registered in bench/README.md):
// - One fresh episode per rep (Claude single-shot process; Codex fresh
//   `exec`, no resume accumulation) so client usage is per-episode clean.
// - Native arm allows valid parallel tool use; both arms get the same
//   task goal, the same final bundle schema and the same rubric. Prompts
//   contain only the taskId — never golden answers.
// - Failed reps stay counted (round trips/tokens up to failure included);
//   only pre-episode harness failures are excluded, with reasons logged.
// - Deny scenario: policy revokes read_doc+get_tests, model attempts,
//   operator grants via SIGHUP, same session/thread reruns from scratch;
//   attempt+rerun costs are summed into one record (rerunCount=1).
// - Transcripts are parsed in memory and discarded. Persisted records
//   hold counts, tool names, payload sizes/hashes, counters, grades and
//   client-reported usage — never prompt text, generated code or bodies.
//
// Usage:
//   KZ_BENCH_BILLED_OK=1 node bench/runner-billed.mjs --confirm-billed \
//     --client both --arm both --reps 3 [--tasks TASK-101] [--scenario happy|deny|both]
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { copyFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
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
  TASKS,
  TOOL_DESCRIPTIONS,
  envelopeForCall,
} from "./data.mjs";
import { gradeRep } from "./rubric.mjs";
import { payloadStats, sumPayloadStats } from "./tokenize.mjs";
import { analyzeClaude, analyzeCodex, extractJsonObject, sha256Prefix } from "./transcript.mjs";
import { buildReport, renderMarkdown } from "./report.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(HERE, "results");

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
};
if (!flag("--confirm-billed") || process.env.KZ_BENCH_BILLED_OK !== "1") {
  console.error(
    "REFUSING to run: bench billed runs are model-billed and send prompts to the provider. " +
      "Re-run with --confirm-billed and KZ_BENCH_BILLED_OK=1 only with explicit approval/budget.",
  );
  process.exit(2);
}
const onlyClient = opt("--client", "both");
const onlyArm = opt("--arm", "both");
const scenarioOpt = opt("--scenario", "happy");
const REPS = Number(opt("--reps", "3"));
const DENY_REPS = Number(opt("--deny-reps", String(REPS)));
const WARMUP = Number(opt("--warmup", "0"));
const taskFilter = opt("--tasks", "");
const DENY_TASK = TASKS.find((t) => t.taskId === opt("--deny-task", "TASK-101")) ?? TASKS[0];
const TASKS_SEL = taskFilter ? TASKS.filter((t) => taskFilter.split(",").includes(t.taskId)) : TASKS;

const publicName = (server, tool) =>
  `t_${createHash("sha256").update(JSON.stringify([server, tool])).digest("hex")}`;

// ---------------------------------------------------------------- prompts
const BUNDLE_SCHEMA =
  '{"taskId":..., "title":..., "docId":..., "docTitle":..., "body":..., "components":[...], "impacted":[...], "tests":[...], "complete": true}';

function promptCodemodeHappy(taskId) {
  return [
    "You are in a benchmark. Use ONLY the kz MCP server tools; do not use shell or file tools.",
    `Goal: collect the context bundle for task ${taskId}. Derive every identifier from tool results; do not guess doc or component ids.`,
    "First use search (and describe if needed) to locate the tools tasks.get_task, docs.search_docs, docs.read_doc, graph.find_components, graph.get_impact and graph.get_tests.",
    `Then use execute JavaScript that: calls tasks get_task with id ${taskId}; then in parallel calls docs search_docs with the docQuery from the task and graph find_components with the taskId from the task; then takes the first search result docId and the first component and in parallel calls docs read_doc, graph get_impact and graph get_tests; then returns exactly the bundle fields taskId, title, docId, docTitle, body, components, impacted, tests extracted from those raw results (body is the read_doc body text). One execute call is enough if it succeeds; additional execute calls are allowed if needed.`,
    `Afterwards reply with ONLY a JSON object matching this schema: ${BUNDLE_SCHEMA} where complete is true only if the workflow fully succeeded with no warnings or missing pieces, otherwise false.`,
  ].join("\n");
}

function promptNativeHappy(taskId) {
  const mapping = Object.entries(TOOL_DESCRIPTIONS)
    .map(([key, desc]) => `"${desc}" (${key})`)
    .join("; ");
  return [
    "You are in a benchmark. Use ONLY the kz MCP server native tools; do not use shell or file tools.",
    `Goal: collect the context bundle for task ${taskId}. Derive every identifier from tool results; do not guess doc or component ids.`,
    `The available native tools, by their listed descriptions, are: ${mapping}. Tool names are the hashed names shown to you; match them by description.`,
    `Steps: call the get_task tool with id ${taskId}. Then, in parallel in the same turn, call search_docs with the docQuery from the task and find_components with the taskId from the task. Then, in parallel in the same turn, call read_doc with the first search result docId, get_impact with the first component, and get_tests with the first component.`,
    `Finally reply with ONLY a JSON object matching this schema: ${BUNDLE_SCHEMA} where complete is true only if every step succeeded above, otherwise false.`,
  ].join("\n");
}

const P_RERUN = "The operator has updated the gateway policy and reloaded it. Re-run the original workflow from the beginning. Then reply with ONLY the same JSON bundle shape as instructed before, with complete true only if this rerun fully succeeded with no warnings.";

// ------------------------------------------------------------- Claude
async function claudeSingleShot({ prompt, mcpUrl, serverName, allowedTools, cwd, timeoutMs = 300000 }) {
  const mcpConfigPath = join(cwd, `claude-bench-${serverName}-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  await writeFile(mcpConfigPath, JSON.stringify({
    mcpServers: { [serverName]: { type: "http", url: mcpUrl } },
  }));
  const args = [
    "-p", prompt,
    "--verbose",
    "--output-format", "stream-json",
    "--no-session-persistence",
    "--mcp-config", mcpConfigPath,
    "--strict-mcp-config",
    "--tools", "",
    "--allowedTools", allowedTools.join(","),
  ];
  return runProcessCapture("claude", args, { cwd, timeoutMs });
}

function runProcessCapture(cmd, args, { cwd, timeoutMs = 240000, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + String(err), timeout: false });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timeout: code === null });
    });
  });
}

function parseJsonLines(text) {
  const events = [];
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* keep mirrored finalText fallback */ }
  }
  return events;
}

// Interactive Claude session (stream-json input) for the deny scenario:
// one process across attempt+rerun so SIGHUP happens mid-session.
async function claudeInteractiveTurns({ turns, mcpUrl, serverName, allowedTools, cwd, hooks }) {
  const mcpConfigPath = join(cwd, `claude-bench-int-${Math.random().toString(36).slice(2)}.json`);
  await writeFile(mcpConfigPath, JSON.stringify({
    mcpServers: { [serverName]: { type: "http", url: mcpUrl } },
  }));
  const child = spawn("claude", [
    "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
    "--no-session-persistence", "--mcp-config", mcpConfigPath, "--strict-mcp-config",
    "--tools", "", "--allowedTools", allowedTools.join(","),
  ], { cwd, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  const queue = [];
  const waiters = [];
  const { createInterface } = await import("node:readline");
  createInterface({ input: child.stdout }).on("line", (line) => {
    let ev = null;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === "control_request" && ev.request?.subtype === "can_use_tool") {
      const allowed = String(ev.request.tool_name ?? "").startsWith("mcp__kz__");
      child.stdin.write(JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: ev.request_id,
          response: allowed
            ? { behavior: "allow", updatedInput: ev.request.input ?? {} }
            : { behavior: "deny", message: "Only kz MCP tools are allowed in this benchmark" },
        },
      }) + "\n");
      return;
    }
    if (waiters.length) waiters.shift()(ev);
    else queue.push(ev);
  });
  const nextEvent = (ms) => new Promise((resolve, reject) => {
    if (queue.length) return resolve(queue.shift());
    const t = setTimeout(() => reject(new Error(`claude interactive turn timeout; stderr tail: ${stderr.slice(-400)}`)), ms);
    waiters.push((ev) => { clearTimeout(t); resolve(ev); });
  });
  const results = [];
  try {
    for (let i = 0; i < turns.length; i += 1) {
      if (hooks?.beforeTurn) await hooks.beforeTurn(i);
      child.stdin.write(JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: turns[i] }] },
      }) + "\n");
      const turnEvents = [];
      const deadline = Date.now() + 300000;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("claude interactive turn exceeded 300s deadline");
        const ev = await nextEvent(remaining);
        turnEvents.push(ev);
        if (ev.type === "result") break;
      }
      results.push(turnEvents);
    }
  } finally {
    try { child.stdin.end(); } catch { /* closed */ }
    const t = setTimeout(() => child.kill("SIGKILL"), 3000);
    child.once("exit", () => clearTimeout(t));
    if (child.exitCode !== null) clearTimeout(t);
  }
  return results;
}

// ----------------------------------------------------------------- Codex
let CODEX_MODEL = null;

async function makeTempCodexHome(wsDir) {
  try {
    const TOML = (await import("@iarna/toml")).default;
    const { readFile: rf, symlink } = await import("node:fs/promises");
    const userHome = process.env.CODEX_HOME ?? join(process.env.HOME, ".codex");
    const parsed = TOML.parse(await rf(join(userHome, "config.toml"), "utf8"));
    const keep = {};
    for (const k of ["model", "model_provider", "model_reasoning_effort"])
      if (typeof parsed[k] === "string") keep[k] = parsed[k];
    if (typeof keep.model === "string") CODEX_MODEL = keep.model;
    const providerName = keep.model_provider;
    const providers = parsed.model_providers ?? {};
    if (providerName && providers[providerName]) {
      const src = providers[providerName];
      const fields = {};
      for (const k of ["name", "base_url", "wire_api", "env_key"])
        if (typeof src[k] === "string") fields[k] = src[k];
      if (typeof src.requires_openai_auth === "boolean") fields.requires_openai_auth = src.requires_openai_auth;
      keep.model_providers = { [providerName]: fields };
    }
    if (!keep.model_provider || !keep.model_providers) return null;
    const home = join(wsDir, "codex-home");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "config.toml"), TOML.stringify(keep), { mode: 0o600 });
    try { await copyFile(join(userHome, "auth.json"), join(home, "auth.json")); } catch { /* auth may live elsewhere */ }
    // Prefer symlink semantics of T08 without copying bearer material
    // into a second regular file; fall back to the copy above only if
    // symlink creation is impossible on this host.
    try {
      const { unlink, symlink: sl } = await import("node:fs/promises");
      await unlink(join(home, "auth.json")).catch(() => {});
      await sl(join(userHome, "auth.json"), join(home, "auth.json"));
    } catch { /* keep copied auth */ }
    return home;
  } catch {
    return null;
  }
}

function codexConfigArgs(url) {
  return [
    "--ignore-rules",
    "-c", `mcp_servers.kz.url="${url}"`,
    "-c", `mcp_servers.kz.default_tools_approval_mode="approve"`,
    "-s", "read-only",
    "--skip-git-repo-check",
  ];
}

async function codexExecOnce(prompt, { cwd, url, threadId = null, resume = false, codexHome }) {
  const freshArgs = codexConfigArgs(url);
  const resumeArgs = freshArgs.filter((a, i) => !(a === "-s" && freshArgs[i + 1] === "read-only") && freshArgs[i - 1] !== "-s");
  const argv2 = resume
    ? ["exec", "--json", "resume", threadId, ...resumeArgs, prompt]
    : ["exec", "--json", ...freshArgs, prompt];
  const { code, stdout, stderr, timeout } = await runProcessCapture("codex", argv2, {
    cwd, timeoutMs: 300000, env: codexHome ? { CODEX_HOME: codexHome } : {},
  });
  const events = parseJsonLines(stdout);
  const analysis = analyzeCodex(events);
  if (!analysis.models.length && CODEX_MODEL) analysis.models = [CODEX_MODEL];
  return { code, stderrTail: stderr.slice(-500), timeout, events, analysis };
}

// ------------------------------------------------------- token accounting
const DISCOVERY_NAMES = new Set(["search", "describe"]);

function classifyClaudePayloads(analysis, arm) {
  const idToName = new Map();
  for (const turn of analysis.turns ?? []) {
    for (const tu of turn.toolUses ?? []) if (tu.id) idToName.set(tu.id, tu.name);
  }
  const discovery = [];
  const intermediate = [];
  let namesKnown = 0;
  for (const r of analysis.toolResults ?? []) {
    const name = r.toolUseId ? idToName.get(r.toolUseId) : r.name;
    const short = String(name ?? "").replace(/^mcp__kz__/, "");
    if (name) namesKnown += 1;
    if (isCodemodeArm(arm) && DISCOVERY_NAMES.has(short)) discovery.push(r.stats);
    else if (isCodemodeArm(arm) && short === "execute") intermediate.push(analysis.toolResults.length && r.stats ? r.stats : payloadStats(""));
    else if (!isCodemodeArm(arm)) intermediate.push(r.stats);
    else discovery.push(r.stats);
  }
  return { discovery, intermediate, namesKnown };
}

function classifyCodexPayloads(analysis, arm) {
  const discovery = [];
  const intermediate = [];
  for (const r of analysis.toolResults ?? []) {
    const short = String(r.name ?? "").replace(/^mcp__.*?__/, "");
    if (isCodemodeArm(arm) && DISCOVERY_NAMES.has(short)) discovery.push(r.stats);
    else intermediate.push(r.stats);
  }
  return { discovery, intermediate };
}

function reconstructionNative(counterRows) {
  return sumPayloadStats(counterRows.map((row) => envelopeForCall(row.server, row.tool, row.args ?? {})));
}

function skeletonTraceStats(counterRows) {
  const records = counterRows.map((row, i) => ({
    callId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    server: row.server,
    tool: row.tool,
    startTime: 0,
    durationMs: 10,
    status: "success",
    outputBytes: Buffer.byteLength(JSON.stringify(envelopeForCall(row.server, row.tool, row.args ?? {})), "utf8"),
  }));
  const trace = {
    executionId: "00000000-0000-4000-8000-000000000000",
    startTime: 0,
    endTime: 1,
    status: "succeeded",
    records,
    totalBytes: records.reduce((a, r) => a + r.outputBytes, 0),
    truncations: [],
  };
  return payloadStats({ trace });
}

function reconstructionCodemodeExecute({ finalParsed, errorStatus, counterRows }) {
  const skeleton = {
    status: errorStatus ?? "succeeded",
    result: finalParsed ?? undefined,
    truncations: [],
    totalBytes: counterRows.reduce(
      (a, row) => a + Buffer.byteLength(JSON.stringify(envelopeForCall(row.server, row.tool, row.args ?? {})), "utf8"),
      0,
    ),
  };
  const traceStats = skeletonTraceStats(counterRows);
  const core = payloadStats(skeleton);
  return {
    proxyTokens: core.proxyTokens + traceStats.proxyTokens,
    bytes: core.bytes + traceStats.bytes,
    chars: core.chars + traceStats.chars,
  };
}

function snapshotToolsListStats(tools) {
  return payloadStats(tools ?? []);
}

async function snapshotDiscovery(urls) {
  const out = {};
  for (const [mode, url] of Object.entries(urls)) {
    const client = new Client({ name: `kz-t09-bench-snapshot-${mode}`, version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(url)));
      const listed = (await client.listTools()).tools;
      out[mode] = { stats: snapshotToolsListStats(listed), toolCount: listed.length, names: listed.map((t) => t.name) };
    } finally {
      await client.close().catch(() => {});
    }
  }
  return out;
}

function isCodemodeArm(arm) {
  return String(arm).startsWith("codemode");
}

function detailFromTurns(analysis, arm) {
  let discoveryTurns = 0;
  let toolTurns = 0;
  let finalTurns = 0;
  for (const turn of analysis.turns ?? []) {
    const names = (turn.tools ?? []).map((n) => String(n).replace(/^mcp__.*?__/, "").replace(/^mcp__kz__/, ""));
    if (!names.length) finalTurns += 1;
    else if (isCodemodeArm(arm) && names.every((n) => DISCOVERY_NAMES.has(n))) discoveryTurns += 1;
    else toolTurns += 1;
  }
  return {
    countMethod: analysis.roundTripDetail?.countMethod ?? "unknown",
    discoveryTurns,
    toolTurns,
    finalTurns,
  };
}

// ------------------------------------------------------------------- main
async function claudeEpisode(ctx, { arm, prompt, scenarioTurns = null, hooks = null }) {
  const allowedTools = isCodemodeArm(arm)
    ? ["mcp__kz__search", "mcp__kz__describe", "mcp__kz__execute"]
    : ctx.nativeToolNames;
  const url = isCodemodeArm(arm) ? ctx.gateway.url : `${ctx.gateway.url}?codemode=false`;
  if (scenarioTurns) {
    const perTurnEvents = await claudeInteractiveTurns({
      turns: scenarioTurns, mcpUrl: url, serverName: "kz", allowedTools, cwd: ctx.ws.dir, hooks,
    });
    return perTurnEvents.map((events) => analyzeClaude(events));
  }
  const started = Date.now();
  const { stdout, stderr, timeout, code } = await claudeSingleShot({
    prompt, mcpUrl: url, serverName: "kz", allowedTools, cwd: ctx.ws.dir,
  });
  const events = parseJsonLines(stdout);
  const analysis = analyzeClaude(events);
  return [{ analysis, wallMs: Date.now() - started, timeout, code, stderrTail: stderr.slice(-400) }];
}

async function codexEpisode(ctx, { arm, prompt, threadId = null, resume = false }) {
  const url = isCodemodeArm(arm) ? ctx.gateway.url : `${ctx.gateway.url}?codemode=false`;
  const started = Date.now();
  const r = await codexExecOnce(prompt, { cwd: ctx.ws.dir, url, threadId, resume, codexHome: ctx.codexHome });
  return { ...r, wallMs: Date.now() - started };
}

function tokenBlockFor({ client, arm, analysis, counterRows, finalParsed, snapshotStats }) {
  let classified = { discovery: [], intermediate: [] };
  if (client === "claude") classified = classifyClaudePayloads(analysis, arm);
  else classified = classifyCodexPayloads(analysis, arm);

  const discoveryFromTranscript = sumPayloadStats(classified.discovery);
  const intermediateFromTranscript = sumPayloadStats(classified.intermediate);

  let discovery = discoveryFromTranscript;
  let discoverySource = classified.discovery.length ? "transcript" : "toolsListSnapshot";
  if (!classified.discovery.length) discovery = snapshotStats;

  // Client transcripts can carry a truncated projection of tool results
  // (observed in Claude stream-json smoke: execute payload 17 proxy
  // tokens vs ~1130 in the real envelope). Fixture envelopes are
  // deterministic, so when the transcript captures less than half the
  // reconstructed envelope bytes we fall back to reconstruction and say
  // so, instead of silently undercounting one arm.
  const reconstructed = isCodemodeArm(arm)
    ? reconstructionCodemodeExecute({ finalParsed, counterRows })
    : reconstructionNative(counterRows);
  let intermediate = intermediateFromTranscript;
  let intermediateSource = "transcript";
  if (!classified.intermediate.length) {
    intermediate = reconstructed;
    intermediateSource = "reconstructed";
  } else if (reconstructed.bytes > 0 && intermediateFromTranscript.bytes < 0.5 * reconstructed.bytes) {
    intermediate = reconstructed;
    intermediateSource = "reconstructed-transcript-projection-incomplete";
  }

  return {
    discovery,
    intermediate,
    finalAnswer: payloadStats(analysis.finalText ?? ""),
    toolChannel: {
      proxyTokens: discovery.proxyTokens + intermediate.proxyTokens,
      bytes: discovery.bytes + intermediate.bytes,
      chars: discovery.chars + intermediate.chars,
    },
    payloadSource: intermediateSource,
    sources: { discovery: discoverySource, intermediate: intermediateSource },
  };
}

function byToolOf(rows) {
  const out = {};
  for (const r of rows) {
    const k = `${r.server}.${r.tool}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

async function main() {
  const ws = await makeWorkspace();
  const gateway = await startGatewayProcessBench(ws);
  const records = [];
  // Incremental checkpoint: a long billed run must never lose all records
  // to a kill/crash (learned 2026-12-14: a 76-minute run was SIGTERMed
  // with results only in memory). Each finished rep is flushed to disk.
  const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
  const checkpointPath = join(RESULTS_DIR, `billed-${runStamp}-partial.json`);
  let checkpointChain = Promise.resolve();
  const checkpoint = () => {
    checkpointChain = checkpointChain.then(async () => {
      await mkdir(RESULTS_DIR, { recursive: true });
      await writeFile(checkpointPath, JSON.stringify({
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        tier: "billed",
        partial: true,
        records,
      }, null, 2));
    });
    return checkpointChain;
  };
  const pushRecord = async (record) => {
    records.push(record);
    await checkpoint();
  };
  let codexHome = null;
  const ctx = {
    ws,
    gateway,
    nativeToolNames: [],
    codexHome: null,
  };
  try {
    ctx.nativeToolNames = Object.entries(TOOL_DESCRIPTIONS).map(([key]) => {
      const [server, tool] = key.split(".");
      return `mcp__kz__${publicName(server, tool)}`;
    });
    if (onlyClient === "codex" || onlyClient === "both") {
      codexHome = await makeTempCodexHome(ws.dir);
      ctx.codexHome = codexHome;
    }
    const snapshots = await snapshotDiscovery({
      codemode: gateway.url,
      native: `${gateway.url}?codemode=false`,
    });

    const arms = onlyArm === "both" ? ["native", "codemode"] : [onlyArm];
    const clients = onlyClient === "both" ? ["claude", "codex"] : [onlyClient];
    const scenarios = scenarioOpt === "both" ? ["happy", "deny"] : [scenarioOpt];

    let seq = 0;
    const runHappyOnce = async ({ client, arm, task, repIndex, warmup }) => {
      const prompt = isCodemodeArm(arm) ? promptCodemodeHappy(task.taskId) : promptNativeHappy(task.taskId);
      const before = (await readCounters(ws.countersPath)).length;
      let analysis;
      let wallMs;
      let harnessError = null;
      if (client === "claude") {
        const [r] = await claudeEpisode(ctx, { arm, prompt });
        analysis = r.analysis;
        wallMs = r.wallMs;
        if (r.timeout || !analysis.finalText) harnessError = { kind: r.timeout ? "claude-timeout" : "claude-no-result" };
      } else {
        const r = await codexEpisode(ctx, { arm, prompt });
        analysis = r.analysis;
        wallMs = r.wallMs;
        if (analysis.failure) harnessError = { kind: "codex-turn-failed" };
        if (!analysis.finalText) harnessError = harnessError ?? { kind: "codex-no-final" };
        if (analysis.models.length === 0 && ctx.codexModel) analysis.models = [ctx.codexModel];
      }
      const delta = countersSince(await readCounters(ws.countersPath), before);
      const finalParsed = extractJsonObject(analysis.finalText);
      const grade = gradeRep({ task, finalParsed, countersDelta: delta });
      const snapshotStats = isCodemodeArm(arm) ? snapshots.codemode.stats : snapshots.native.stats;
      const tokens = tokenBlockFor({ client, arm, analysis, counterRows: delta, finalParsed, snapshotStats });
      const rss = await gatewayRssBytes(gateway.pid);
      const record = {
        schemaVersion: 1,
        repId: `${client}-${arm}-${task.taskId}-r${repIndex}${warmup ? "-warmup" : ""}`,
        client,
        arm,
        tier: "billed",
        scenario: "happy",
        taskId: task.taskId,
        repIndex,
        warmup,
        counted: !warmup,
        startedAt: new Date().toISOString(),
        promptHash: sha256Prefix(prompt),
        wallMs,
        roundTrips: analysis.roundTrips,
        roundTripDetail: detailFromTurns(analysis, arm),
        upstreamCalls: { total: delta.length, byTool: byToolOf(delta) },
        tokens,
        clientUsage: analysis.clientUsage ?? null,
        models: analysis.models ?? [],
        costUsd: analysis.costUsd ?? null,
        correctness: grade,
        error: harnessError,
        rerunCount: 0,
        attempts: analysis.turns.reduce(
          (a, t) => a + (t.tools ?? []).filter((n) => String(n).endsWith("__execute") || n === "execute").length,
          0,
        ),
        container: null,
        memory: { gatewayRssBytes: rss },
        finalHash: analysis.finalHash,
        sessionHash: analysis.sessionHash ?? analysis.threadHash ?? null,
      };
      seq += 1;
      console.log(`ok [${client}] ${arm} ${task.taskId} rep=${repIndex}${warmup ? " warmup" : ""} pass=${grade.pass} rt=${analysis.roundTrips} wall=${wallMs}ms up=${delta.length}`);
      return record;
    };

    const runDenyOnce = async ({ client, arm, task, repIndex }) => {
      await gateway.setPolicy(POLICIES.denyReadAndTests);
      const before = (await readCounters(ws.countersPath)).length;
      let attempt = null;
      let rerun = null;
      let threadId = null;
      let denyHarnessError = null;
      const wallStart = Date.now();
      try {
        if (client === "claude") {
          const prompt = isCodemodeArm(arm) ? promptCodemodeHappy(task.taskId) : promptNativeHappy(task.taskId);
          const analyses = await claudeEpisode(ctx, {
            arm,
            prompt: "",
            scenarioTurns: [prompt, P_RERUN],
            hooks: {
              beforeTurn: async (i) => {
                if (i === 1) await gateway.setPolicy(POLICIES.full);
              },
            },
          });
          attempt = analyses[0];
          rerun = analyses[1];
        } else {
          const prompt = isCodemodeArm(arm) ? promptCodemodeHappy(task.taskId) : promptNativeHappy(task.taskId);
          const r1 = await codexEpisode(ctx, { arm, prompt });
          attempt = r1.analysis;
          threadId = r1.analysis.threadHash ? null : null;
          // analyzeCodex retains threadHash only; recover raw thread id
          // from events is not persisted by design — resume needs it in
          // memory during this episode. Re-parse events kept in r1.
          const threadEv = (r1.events ?? []).find((e) => e.type === "thread.started");
          threadId = threadEv?.thread_id ?? null;
          await gateway.setPolicy(POLICIES.full);
          const r2 = await codexEpisode(ctx, { arm, prompt: P_RERUN, threadId, resume: Boolean(threadId) });
          rerun = r2.analysis;
          if (r2.analysis.failure) denyHarnessError = { kind: "codex-turn-failed" };
        }
      } catch (err) {
        denyHarnessError = { kind: "harness-error", message: String(err.message).slice(0, 300) };
        await gateway.setPolicy(POLICIES.full).catch(() => {});
      }
      const wallMs = Date.now() - wallStart;
      const delta = countersSince(await readCounters(ws.countersPath), before);
      const finalParsed = extractJsonObject(rerun?.finalText ?? "");
      const grade = gradeRep({ task, finalParsed, countersDelta: delta });
      // Deny-attempt dispatch check beads on delta during attempt: total
      // delta includes rerun, so the attempt sub-count is reported from
      // the attempt analysis tool turns instead of counters.
      const snapshotStats = isCodemodeArm(arm) ? snapshots.codemode.stats : snapshots.native.stats;
      const attemptTokens = attempt
        ? tokenBlockFor({ client, arm, analysis: attempt, counterRows: [], finalParsed: extractJsonObject(attempt.finalText), snapshotStats })
        : null;
      const rerunTokens = rerun
        ? tokenBlockFor({ client, arm, analysis: rerun, counterRows: delta, finalParsed, snapshotStats })
        : null;
      const tokens = rerunTokens && attemptTokens
        ? {
            discovery: { proxyTokens: attemptTokens.discovery.proxyTokens + rerunTokens.discovery.proxyTokens, bytes: attemptTokens.discovery.bytes + rerunTokens.discovery.bytes, chars: attemptTokens.discovery.chars + rerunTokens.discovery.chars },
            intermediate: { proxyTokens: attemptTokens.intermediate.proxyTokens + rerunTokens.intermediate.proxyTokens, bytes: attemptTokens.intermediate.bytes + rerunTokens.intermediate.bytes, chars: attemptTokens.intermediate.chars + rerunTokens.intermediate.chars },
            finalAnswer: rerunTokens.finalAnswer,
            toolChannel: { proxyTokens: attemptTokens.toolChannel.proxyTokens + rerunTokens.toolChannel.proxyTokens, bytes: attemptTokens.toolChannel.bytes + rerunTokens.toolChannel.bytes, chars: attemptTokens.toolChannel.chars + rerunTokens.toolChannel.chars },
            payloadSource: rerunTokens.payloadSource,
            sources: rerunTokens.sources,
          }
        : rerunTokens;
      const record = {
        schemaVersion: 1,
        repId: `${client}-${arm}-${task.taskId}-deny-r${repIndex}`,
        client,
        arm,
        tier: "billed",
        scenario: "deny-rerun",
        taskId: task.taskId,
        repIndex,
        warmup: false,
        counted: true,
        startedAt: new Date().toISOString(),
        promptHash: sha256Prefix(isCodemodeArm(arm) ? promptCodemodeHappy(task.taskId) : promptNativeHappy(task.taskId)),
        wallMs,
        roundTrips: (attempt?.roundTrips ?? 0) + (rerun?.roundTrips ?? 0),
        roundTripDetail: {
          countMethod: rerun?.roundTripDetail?.countMethod ?? attempt?.roundTripDetail?.countMethod ?? "unknown",
          discoveryTurns: (attempt ? detailFromTurns(attempt, arm).discoveryTurns : 0) + (rerun ? detailFromTurns(rerun, arm).discoveryTurns : 0),
          toolTurns: (attempt ? detailFromTurns(attempt, arm).toolTurns : 0) + (rerun ? detailFromTurns(rerun, arm).toolTurns : 0),
          finalTurns: (attempt ? detailFromTurns(attempt, arm).finalTurns : 0) + (rerun ? detailFromTurns(rerun, arm).finalTurns : 0),
        },
        upstreamCalls: { total: delta.length, byTool: byToolOf(delta) },
        tokens,
        clientUsage: rerun?.clientUsage ?? attempt?.clientUsage ?? null,
        models: rerun?.models ?? attempt?.models ?? [],
        costUsd: (attempt?.costUsd ?? 0) + (rerun?.costUsd ?? 0) || null,
        correctness: grade,
        error: denyHarnessError,
        rerunCount: 1,
        attempts: 2,
        denyAttempt: {
          roundTrips: attempt?.roundTrips ?? null,
          finalHash: attempt?.finalHash ?? null,
          turns: attempt?.turns?.map((t) => ({ kind: t.kind, tools: t.tools })) ?? [],
        },
        container: null,
        memory: { gatewayRssBytes: await gatewayRssBytes(gateway.pid) },
        finalHash: rerun?.finalHash ?? null,
        sessionHash: rerun?.sessionHash ?? rerun?.threadHash ?? attempt?.sessionHash ?? attempt?.threadHash ?? null,
      };
      console.log(`ok [${client}] ${arm} ${task.taskId} deny-r${repIndex} pass=${grade.pass} rt=${record.roundTrips} wall=${wallMs}ms up=${delta.length}`);
      return record;
    };

    for (const scenario of scenarios) {
      if (scenario === "happy") {
        for (const task of TASKS_SEL) {
          for (let w = 0; w < WARMUP; w += 1) {
            for (const client of clients) for (const arm of arms) {
              await pushRecord(await runHappyOnce({ client, arm, task, repIndex: w, warmup: true }));
            }
          }
          for (let i = 0; i < REPS; i += 1) {
            for (const client of clients) {
              for (const arm of arms) {
                await pushRecord(await runHappyOnce({ client, arm, task, repIndex: i, warmup: false }));
              }
            }
          }
        }
      } else if (scenario === "deny") {
        for (let w = 0; w < WARMUP; w += 1) { /* deny warmup shares happy warmup policy; skipped */ }
        for (let i = 0; i < DENY_REPS; i += 1) {
          for (const client of clients) {
            for (const arm of arms) {
              await pushRecord(await runDenyOnce({ client, arm, task: DENY_TASK, repIndex: i }));
            }
          }
        }
      }
    }
    void seq;
  } catch (err) {
    console.error(`billed bench failed: ${err.stack ?? err.message}`);
    records.push({
      schemaVersion: 1,
      repId: "harness-crash",
      client: "harness",
      arm: "harness",
      tier: "billed",
      scenario: "happy",
      taskId: TASKS_SEL[0]?.taskId ?? "none",
      repIndex: -1,
      warmup: false,
      counted: false,
      excludeReason: `harness-crash: ${String(err.message).slice(0, 300)}`,
      error: { kind: "harness-crash", message: String(err.message).slice(0, 300) },
      wallMs: null,
      roundTrips: null,
      tokens: {},
      correctness: { pass: false },
      upstreamCalls: { total: 0 },
      rerunCount: 0,
    });
    await checkpoint().catch(() => {});
    process.exitCode = 1;
  } finally {
    await gateway.close().catch(() => {});
    await ws.cleanup().catch(() => {});
  }

  const env = await extendedVersions({ includeClients: true });
  await checkpointChain;
  const generatedAt = new Date().toISOString();
  const stamp = runStamp;
  await mkdir(RESULTS_DIR, { recursive: true });
  const recordsPath = join(RESULTS_DIR, `billed-${stamp}.json`);
  await writeFile(recordsPath, JSON.stringify({
    schemaVersion: 1,
    generatedAt,
    tier: "billed",
    env,
    method: {
      repsPerTask: REPS,
      denyReps: DENY_REPS,
      warmupPerTask: WARMUP,
      clients: onlyClient,
      arms: onlyArm,
      scenarios: scenarioOpt,
      tasks: TASKS_SEL.map((t) => t.taskId),
      denyTask: DENY_TASK.taskId,
      codexHome: codexHome ? "temp-whitelist" : "user-default",
      gatewayStartupMs: gateway.startupMs,
    },
    records,
  }, null, 2));
  const report = buildReport({
    generatedAt,
    env,
    inputs: [{ source: recordsPath, records }],
    methodExtra: { tier: "billed", repsPerTask: REPS, warmupPerTask: WARMUP },
  });
  const reportPrefix = join(RESULTS_DIR, `report-billed-${stamp}`);
  await writeFile(`${reportPrefix}.json`, JSON.stringify(report, null, 2));
  await writeFile(`${reportPrefix}.md`, renderMarkdown(report));
  console.log(JSON.stringify({
    records: recordsPath.replace(process.env.HOME ?? "", "~"),
    reportMd: `${reportPrefix}.md`,
    counted: report.inputs.countedRecords,
  }, null, 2));
}

main().catch((err) => {
  console.error(`runner-billed failed: ${err.message}`);
  process.exitCode = 1;
});
