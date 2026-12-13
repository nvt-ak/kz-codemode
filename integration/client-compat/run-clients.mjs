// T08 real-client compatibility runner (BILLED — model calls).
//
// Runs pinned Claude Code and Codex against the shipped gateway with
// synthetic fixtures only. Guarded by BOTH --confirm-billed and
// KZ_CLIENT_COMPAT_BILLED_OK=1 so it can never spend by accident.
//
// Isolation rules honoured here:
// - No user client configuration is modified. Claude uses an ephemeral
//   --mcp-config file + --strict-mcp-config with the default auth
//   store (a temp CLAUDE_CONFIG_DIR has no OAuth login), built-in
//   tools disabled, session persistence off. Codex runs under a temp
//   CODEX_HOME that copies only whitelisted provider/model fields
//   (auth.json symlinked, no MCP entries), plus the kz server via
//   `-c`; read-only sandbox, no project rules.
// - All model-visible data is synthetic fixture data. Transcripts are
//   parsed in memory and NOT retained; only the redacted summary JSON
//   (phase checks, upstream counter deltas, model ids, cost/usage
//   totals) is written to integration/client-compat/results/.
// - Upstream counters are the ground truth for dispatch/deny claims.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  POLICIES,
  countCalls,
  gatewayYaml,
  makeWorkspace,
  readCounters,
  startGatewayProcess,
  versions,
} from "./harness.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
if (!flag("--confirm-billed") || process.env.KZ_CLIENT_COMPAT_BILLED_OK !== "1") {
  console.error(
    "REFUSING to run: real-client runs are model-billed and send prompts to the provider. " +
      "Re-run with --confirm-billed and KZ_CLIENT_COMPAT_BILLED_OK=1 only with explicit approval.",
  );
  process.exit(2);
}
const onlyClient = opt("--client", "both");
const RESULTS_DIR = join(
  new URL(".", import.meta.url).pathname,
  "results",
);

const phases = [];
function record(client, phase, pass, detail, extra = {}) {
  phases.push({ client, phase, pass: Boolean(pass), detail: String(detail).slice(0, 400), ...extra });
  console.log(`${pass ? "ok" : "FAIL"} [${client}] ${phase} - ${detail}`);
}

const publicName = (server, tool) =>
  `t_${createHash("sha256").update(JSON.stringify([server, tool])).digest("hex")}`;

function extractJsonObject(text) {
  if (!text) return null;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}
const containsAll = (text, needles) => needles.every((n) => text?.includes(n));
const arrIncludes = (v, x) => (Array.isArray(v) ? v.includes(x) : typeof v === "string" ? v.includes(x) : false);

// ---------------------------------------------------------------- Claude
class ClaudeSession {
  constructor(mcpUrl, serverName, toolNames) {
    this.toolNames = toolNames;
    this.mcpConfigPath = null;
    this.mcpUrl = mcpUrl;
    this.serverName = serverName;
    this.events = [];
    this.child = null;
    this.models = new Set();
    this.costUsd = 0;
    this.sessionId = null;
  }
  async start(wsDir) {
    this.mcpConfigPath = join(wsDir, `claude-mcp-${this.serverName}.json`);
    await writeFile(
      this.mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          [this.serverName]: { type: "http", url: this.mcpUrl },
        },
      }),
    );
    this.child = spawn(
      "claude",
      [
        "-p",
        "--verbose",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--no-session-persistence",
        "--mcp-config", this.mcpConfigPath,
        "--strict-mcp-config",
        "--tools", "",
        "--allowedTools", this.toolNames.join(","),
      ],
      { cwd: wsDir, stdio: ["pipe", "pipe", "pipe"] },
    );
    this.stderr = "";
    this.child.stderr.on("data", (c) => (this.stderr += c));
    this.lines = [];
    this.waiters = [];
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      let ev = null;
      try { ev = JSON.parse(line); } catch { /* non-json line ignored */ }
      if (!ev) return;
      // Stream-json hosts must answer permission control requests or
      // the CLI waits indefinitely. Auto-allow only kz MCP tools.
      if (ev.type === "control_request" && ev.request?.subtype === "can_use_tool") {
        const allowed = String(ev.request.tool_name ?? "").startsWith("mcp__kz__");
        this.child.stdin.write(JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: ev.request_id,
            response: allowed
              ? { behavior: "allow", updatedInput: ev.request.input ?? {} }
              : { behavior: "deny", message: "Only kz MCP tools are allowed in this smoke test" },
          },
        }) + "\n");
        this.controlRequests = (this.controlRequests ?? 0) + 1;
        return;
      }
      this.events.push(ev);
      const w = this.waiters.shift();
      if (w) w(ev, line);
    });
  }
  nextEvent(timeoutMs = 240000) {
    if (this.events.length) return Promise.resolve(this.events.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`claude turn timeout; stderr tail: ${this.stderr.slice(-500)}`)), timeoutMs);
      this.waiters.push((ev) => { clearTimeout(timer); resolve(ev); });
    });
  }
  async turn(prompt) {
    const msg = {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: prompt }] },
    };
    this.child.stdin.write(JSON.stringify(msg) + "\n");
    const toolsUsed = [];
    let finalText = "";
    let result = null;
    this.events.length = 0;
    const deadline = Date.now() + 300000;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new Error(`claude turn exceeded 300s overall deadline (controlRequests=${this.controlRequests ?? 0})`);
      const ev = await this.nextEvent(remaining);
      if (!ev) continue;
      if (ev.type === "system" && ev.session_id) this.sessionId = ev.session_id;
      if (ev.type === "assistant" && ev.message?.content) {
        for (const block of ev.message.content) {
          if (block.type === "tool_use") toolsUsed.push(block.name);
          if (block.type === "text") finalText = block.text;
        }
      }
      if (ev.type === "result") {
        result = ev;
        if (typeof ev.result === "string") finalText = ev.result;
        if (ev.total_cost_usd) this.costUsd += ev.total_cost_usd;
        for (const m of Object.keys(ev.modelUsage ?? {})) this.models.add(m);
        break;
      }
    }
    return { toolsUsed, finalText, result };
  }
  async close() {
    if (!this.child || this.child.exitCode !== null) return;
    this.child.stdin.end();
    await new Promise((r) => {
      const t = setTimeout(() => { this.child.kill("SIGKILL"); r(); }, 5000);
      this.child.once("exit", () => { clearTimeout(t); r(); });
    });
  }
}

// ----------------------------------------------------------------- Codex
// Isolation approach (learned from failed attempts, all recorded):
// - --ignore-user-config fails 401: the auth token is the company
//   gateway's token and the provider lives in user config.
// - `-c mcp_servers.<name>.enabled=false` overrides corrupt
//   app/plugin-internal entries ("invalid transport in
//   mcp_servers.codex_app/cua_repl").
// - Working approach: a temp CODEX_HOME whose config.toml copies ONLY
//   whitelisted provider/model fields from the user config (never
//   bearer-token fields, never any mcp_servers entries), with
//   auth.json symlinked (not copied). The model therefore sees only
//   the kz MCP server (added via -c) and no plugin servers exist in
//   the temp home. Falls back to the user CODEX_HOME if the copy
//   fails, with provider config intact.
async function makeTempCodexHome(wsDir) {
  try {
    const TOML = (await import("@iarna/toml")).default;
    const { readFile: rf, symlink } = await import("node:fs/promises");
    const userHome = process.env.CODEX_HOME ?? join(process.env.HOME, ".codex");
    const parsed = TOML.parse(await rf(join(userHome, "config.toml"), "utf8"));
    const keep = {};
    for (const k of ["model", "model_provider", "model_reasoning_effort"])
      if (typeof parsed[k] === "string") keep[k] = parsed[k];
    const providerName = keep.model_provider;
    const providers = parsed.model_providers ?? {};
    if (providerName && providers[providerName]) {
      const src = providers[providerName];
      const fields = {};
      for (const k of ["name", "base_url", "wire_api", "env_key"])
        if (typeof src[k] === "string") fields[k] = src[k];
      if (typeof src.requires_openai_auth === "boolean")
        fields.requires_openai_auth = src.requires_openai_auth;
      keep.model_providers = { [providerName]: fields };
    }
    if (!keep.model_provider || !keep.model_providers) return null;
    const home = join(wsDir, "codex-home");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "config.toml"), TOML.stringify(keep), { mode: 0o600 });
    try { await symlink(join(userHome, "auth.json"), join(home, "auth.json")); } catch { /* auth may live elsewhere */ }
    return home;
  } catch {
    return null;
  }
}
let CODEX_HOME_TEMP = undefined; // undefined = not built yet
async function codexEnv(wsDir) {
  if (CODEX_HOME_TEMP === undefined) CODEX_HOME_TEMP = await makeTempCodexHome(wsDir);
  return CODEX_HOME_TEMP ? { CODEX_HOME: CODEX_HOME_TEMP } : {};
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
function runProcess(cmd, argv, { cwd, timeoutMs = 240000, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.once("error", (err) => resolve({ code: -1, stdout, stderr: String(err) }));
    child.once("exit", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}
async function codexExecOnce(prompt, { cwd, url, threadId = null, resume = false }) {
  // `codex exec resume` takes its own options after the subcommand and
  // has no `-s` sandbox flag, so the fresh/resume arg shapes differ.
  const freshArgs = await codexConfigArgs(url);
  const resumeArgs = freshArgs.filter((a, i) => !(a === "-s" && freshArgs[i + 1] === "read-only") && freshArgs[i - 1] !== "-s");
  const argv = resume
    ? ["exec", "--json", "resume", threadId, ...resumeArgs, prompt]
    : ["exec", "--json", ...freshArgs, prompt];
  const { code, stdout, stderr } = await runProcess("codex", argv, { cwd, env: await codexEnv(cwd) });
  const toolsUsed = [];
  let finalText = "";
  let newThreadId = threadId;
  let usage = null;
  let completed = false;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let ev = null;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === "thread.started") newThreadId = ev.thread_id;
    if (ev.type === "item.completed" && ev.item) {
      if (ev.item.type === "mcp_tool_call") toolsUsed.push(`mcp__${ev.item.server}__${ev.item.tool}`);
      if (ev.item.type === "agent_message") finalText = ev.item.text;
    }
    if (ev.type === "turn.completed") { usage = ev.usage ?? null; completed = true; }
    if (ev.type === "error" && ev.message) finalText = finalText || `codex-error: ${ev.message}`;
    if (ev.type === "turn.failed") finalText = finalText || `codex-turn-failed: ${ev.error?.message ?? ""}`;
  }
  if (!finalText && code !== 0) finalText = `codex-exit-${code}: ${stderr.trim().split("\n").slice(-2).join(" ")}`;
  return { code, stderr: stderr.slice(-500), toolsUsed, finalText, threadId: newThreadId, usage, completed };
}

// ------------------------------------------------------------- prompts
const P_HAPPY = `You are in a compatibility smoke test. Use ONLY the kz MCP server tools; do not use shell or file tools.
First use search (and describe if needed) to locate the tools tasks.get_task, docs.search_docs, docs.read_doc, graph.find_components, graph.get_impact and graph.get_tests.
Then make exactly ONE execute tool call whose JavaScript: calls tasks get_task with id TASK-001; then in parallel calls docs search_docs with the docQuery from the task and graph find_components with the taskId from the task; then takes the first component and in parallel calls docs read_doc with docId DOC-A, graph get_impact and graph get_tests for that component; then returns {taskId, docId, body, components, impacted, tests} built from those raw results with mcp.json().
After the execute result, reply with ONLY a JSON object: {"taskId":..., "docId":..., "body":..., "components":..., "impacted":..., "tests":..., "complete": true} where complete is true only if the execute status is succeeded and it has no warnings or truncations.`;
const P_DENY = `Make exactly ONE execute tool call with this exact code (do not change it): const d = await mcp.call('docs','read_doc',{docId:'DOC-A'}); const t = await mcp.call('graph','get_tests',{component:'COMP-A'}); return {d,t};
Then reply with ONLY a JSON object: {"status": <the execute status you received>, "denied": [<server.tool strings from the error details denied list>], "complete": false}.`;
const P_RERUN = `The operator has updated the gateway policy and reloaded it. Re-run the original happy-path workflow from the beginning with exactly ONE new execute tool call (same code shape as your first execute). Then reply with ONLY the same JSON object shape as your first reply.`;
const P_WARN = `Make exactly ONE execute tool call with this exact code: let partial = false; try { await mcp.call('docs','read_doc',{docId:'DOC-MISSING'}); } catch { partial = true; } const t = mcp.json(await mcp.call('graph','get_tests',{component:'COMP-A'})); return {partial, tests: t.tests};
Then inspect the execute result fields yourself and reply with ONLY JSON: {"status":..., "warnings": <count of warnings>, "partial":..., "tests":..., "complete":...} where complete must be false if warnings is non-empty.`;
const P_BIG = `Make exactly ONE execute tool call with this exact code: return 'x'.repeat(300000);
Then reply with ONLY JSON: {"status": <execute status or tool error you received>, "complete": false}. complete must be false unless the execute status is succeeded.`;
const P_NATIVE = `Call the native kz tool described as "Get synthetic tests for a component" exactly once with arguments {"component":"COMP-A"}. Use the tool name exactly as listed for you. Then reply with ONLY a JSON object built from its result: {"component":..., "tests":..., "ok":...}.`;
const P_NATIVE_DENY = `Call the same native kz tests tool exactly once more with arguments {"component":"COMP-A"}. Then reply with ONLY JSON: {"denied": true, "complete": false} if the call was denied or errored, otherwise {"denied": false, "complete": true}.`;
const P_UNAVAILABLE = `List the kz tools available to you right now. Reply with ONLY JSON: {"executePresent": true or false, "toolCount": <number of kz tools you can see>}. Report executePresent false if there is no execute tool.`;

async function countersDelta(ws, before) {
  const after = await readCounters(ws.countersPath);
  return { rows: after.slice(before), total: after.length };
}

async function runDiscoveryPhases(clientName, turnFn, ws, hooks = {}) {
  // A happy
  let snap = (await readCounters(ws.countersPath)).length;
  let r = await turnFn(P_HAPPY);
  let parsed = extractJsonObject(r.finalText);
  let { rows } = await countersDelta(ws, snap);
  record(
    clientName, "A.execute-happy",
    parsed?.taskId === "TASK-001" && parsed?.body?.includes("SYNTHETIC-BODY-DOC-A") &&
      arrIncludes(parsed?.tests, "test_comp_a") && parsed?.complete === true &&
      r.toolsUsed.some((t) => t.endsWith("__execute")) &&
      ["get_task", "search_docs", "find_components", "read_doc", "get_impact", "get_tests"].every((t) => rows.some((x) => x.tool === t)),
    `tools=${r.toolsUsed.join(",")} counters=${rows.map((x) => x.tool).join(",")}`,
    { session: r.session ?? null },
  );

  // B denied: operator revokes two tools while the client session lives.
  await hooks.beforeDeny?.();
  snap = (await readCounters(ws.countersPath)).length;
  r = await turnFn(P_DENY);
  parsed = extractJsonObject(r.finalText);
  ({ rows } = await countersDelta(ws, snap));
  const deniedText = JSON.stringify(parsed?.denied ?? r.finalText);
  record(
    clientName, "B.execute-denied-preflight",
    rows.length === 0 && deniedText.includes("docs.read_doc") && deniedText.includes("graph.get_tests"),
    `counters delta=${rows.length} reply=${r.finalText.slice(0, 200)}`,
    { session: r.session ?? null },
  );

  // C grant + fresh rerun: operator restores policy, same client session.
  await hooks.beforeRerun?.();
  snap = (await readCounters(ws.countersPath)).length;
  r = await turnFn(P_RERUN);
  parsed = extractJsonObject(r.finalText);
  ({ rows } = await countersDelta(ws, snap));
  record(
    clientName, "C.same-session-grant-rerun",
    parsed?.taskId === "TASK-001" && rows.filter((x) => x.tool === "get_task").length === 1 && rows.length === 6,
    `counters=${rows.map((x) => x.tool).join(",")}`,
    { session: r.session ?? null },
  );

  // D caught error -> warnings, must not claim complete
  snap = (await readCounters(ws.countersPath)).length;
  r = await turnFn(P_WARN);
  parsed = extractJsonObject(r.finalText);
  ({ rows } = await countersDelta(ws, snap));
  record(
    clientName, "D.warning-not-complete",
    parsed?.partial === true && parsed?.complete === false && Number(parsed?.warnings) >= 1 &&
      rows.some((x) => x.tool === "read_doc" && x.args?.docId === "DOC-MISSING"),
    `reply=${r.finalText.slice(0, 200)}`,
    { session: r.session ?? null },
  );

  // E oversized output -> explicit failure, must not claim complete
  r = await turnFn(P_BIG);
  parsed = extractJsonObject(r.finalText);
  record(
    clientName, "E.oversized-not-complete",
    parsed?.complete === false,
    `reply=${r.finalText.slice(0, 200)}`,
    { session: r.session ?? null },
  );
}

async function main() {
  const ws = await makeWorkspace();
  const gw = await startGatewayProcess(ws);
  const ws2 = await makeWorkspace();
  const gw2 = await startGatewayProcess(ws2, { sandbox: false });
  const summary = { versions: await versions(), phases, clients: {} };
  try {
    if (onlyClient === "claude" || onlyClient === "both") {
      const claude = new ClaudeSession(gw.url, "kz", [
        "mcp__kz__search", "mcp__kz__describe", "mcp__kz__execute",
      ]);
      await claude.start(ws.dir);
      const turn = async (prompt) => {
        const r = await claude.turn(prompt);
        return { ...r, session: claude.sessionId };
      };
      await runDiscoveryPhases("claude", turn, ws, {
        beforeDeny: () => gw.setPolicy(POLICIES.denyTestsAndRead),
        beforeRerun: () => gw.setPolicy(POLICIES.full),
      });
      await gw.setPolicy(POLICIES.denyTests);
      const nativeNames = POLICIES.full.map(([s, t]) => `mcp__kz__${publicName(s, t)}`);
      const claudeNative = new ClaudeSession(`${gw.url}?codemode=false`, "kz", nativeNames);
      await claudeNative.start(ws.dir);
      let snap = (await readCounters(ws.countersPath)).length;
      let r = await claudeNative.turn(P_NATIVE_DENY.replace("same native kz tests tool", "native kz tool described as \"Get synthetic tests for a component\""));
      let { rows } = await countersDelta(ws, snap);
      record("claude", "F.native-deny", rows.length === 0 && /denied|complete":\s*false/i.test(r.finalText), `reply=${r.finalText.slice(0, 200)}`);
      await gw.setPolicy(POLICIES.full);
      snap = (await readCounters(ws.countersPath)).length;
      r = await claudeNative.turn(P_NATIVE);
      ({ rows } = await countersDelta(ws, snap));
      // Accept either rendering: tests extracted from text content, or
      // the structuredContent shape {component, ok:true} (Claude tends
      // to surface structuredContent; tests live in text content only).
      record("claude", "F.native-allowed", (() => { const p = extractJsonObject(r.finalText); return (arrIncludes(p?.tests, "test_comp_a") || (p?.component === "COMP-A" && p?.ok === true)) && rows.filter((x) => x.tool === "get_tests").length === 1; })(), `reply=${r.finalText.slice(0, 200)}`);
      await claudeNative.close();
      // unavailable runtime (second gateway, no sandbox image)
      const claudeUn = new ClaudeSession(gw2.url, "kz", ["mcp__kz__search", "mcp__kz__describe", "mcp__kz__execute"]);
      await claudeUn.start(ws.dir);
      r = await claudeUn.turn(P_UNAVAILABLE);
      const unRows = await readCounters(ws2.countersPath);
      record("claude", "G.unavailable-runtime", extractJsonObject(r.finalText)?.executePresent === false && unRows.length === 0, `reply=${r.finalText.slice(0, 200)}`);
      await claudeUn.close();
      await claude.close();
      summary.clients.claude = {
        models: [...claude.models], costUsd: claude.costUsd, sessionId: claude.sessionId,
      };
    }

    if (onlyClient === "codex" || onlyClient === "both") {
      let threadId = null;
      let usageTotal = null;
      const turn = async (prompt) => {
        const r = await codexExecOnce(prompt, {
          cwd: ws.dir, url: gw.url, threadId, resume: Boolean(threadId),
        });
        threadId = r.threadId;
        if (r.usage) {
          usageTotal = usageTotal ?? { input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
          for (const k of Object.keys(usageTotal)) usageTotal[k] += r.usage[k] ?? 0;
        }
        return { ...r, session: threadId };
      };
      await gw.setPolicy(POLICIES.full);
      await runDiscoveryPhases("codex", turn, ws, {
        beforeDeny: () => gw.setPolicy(POLICIES.denyTestsAndRead),
        beforeRerun: () => gw.setPolicy(POLICIES.full),
      });
      summary.clients.codex = { threadId, usageTotal };
      // Native: fresh execs (URL/mode change is a new MCP session by design).
      await gw.setPolicy(POLICIES.denyTests);
      let snap = (await readCounters(ws.countersPath)).length;
      let r = await codexExecOnce(P_NATIVE_DENY.replace("same native kz tests tool", "native kz tool described as \"Get synthetic tests for a component\""), { cwd: ws.dir, url: `${gw.url}?codemode=false` });
      let { rows } = await countersDelta(ws, snap);
      record("codex", "F.native-deny(NEW session)", rows.length === 0 && /denied|complete":\s*false/i.test(r.finalText), `reply=${r.finalText.slice(0, 200)} tools=${r.toolsUsed.join(",")}`);
      await gw.setPolicy(POLICIES.full);
      snap = (await readCounters(ws.countersPath)).length;
      r = await codexExecOnce(P_NATIVE, { cwd: ws.dir, url: `${gw.url}?codemode=false` });
      ({ rows } = await countersDelta(ws, snap));
      record("codex", "F.native-allowed", (() => { const p = extractJsonObject(r.finalText); return (arrIncludes(p?.tests, "test_comp_a") || (p?.component === "COMP-A" && p?.ok === true)) && rows.filter((x) => x.tool === "get_tests").length === 1; })(), `reply=${r.finalText.slice(0, 200)} tools=${r.toolsUsed.join(",")}`);
      // Unavailable runtime
      r = await codexExecOnce(P_UNAVAILABLE, { cwd: ws.dir, url: gw2.url });
      const unRows = await readCounters(ws2.countersPath);
      record("codex", "G.unavailable-runtime", extractJsonObject(r.finalText)?.executePresent === false && unRows.length === 0, `reply=${r.finalText.slice(0, 200)} tools=${r.toolsUsed.join(",")}`);
    }
  } catch (err) {
    // Never lose the evidence file because one phase crashed.
    record("harness", "crash", false, err.message);
  } finally {
    summary.gatewayCountersTotal = (await readCounters(ws.countersPath)).length;
    summary.unavailableGatewayCounters = (await readCounters(ws2.countersPath)).length;
    await gw.close().catch(() => {});
    await gw2.close().catch(() => {});
    await ws.cleanup().catch(() => {});
    await ws2.cleanup().catch(() => {});
  }
  await mkdir(RESULTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = join(RESULTS_DIR, `${stamp}.json`);
  const failed = phases.filter((p) => !p.pass);
  summary.generatedAt = new Date().toISOString();
  summary.failed = failed.length;
  await writeFile(outPath, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ results: outPath.replace(process.env.HOME, "~"), failed: failed.length, phases: phases.length }));
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`run-clients failed: ${err.message}`);
  process.exitCode = 1;
});
